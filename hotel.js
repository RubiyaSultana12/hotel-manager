require("dotenv").config();
const fs = require("fs");

const BASE_URL = process.env.HOTEL_BASE || "https://ai-interview.azzurrohotels.com/api/hotel/v1";

const DRY_RUN = process.env.DRY_RUN === "true"; // live unless you ask for a dry run
const POLL_INTERVAL = 1500;
const REQUEST_DELAY = 250;
const ASSIGN_AHEAD = 90; // hotel minutes before arrival
const AI_KEY = process.env.ANTHROPIC_API_KEY || "";
const AI_MODEL = process.env.AI_MODEL || "claude-haiku-5-5";

let lastRequestAt = 0;
let eventCursor = 0;
let running = true;
let now = 360; // hotel time in minutes
let maxCleaners = 2;
let lastBookingHour = null;
let lastOverride = "";
let repairBusyUntil = 0;
let lastPostError = "";
let lastRooms = [];              // latest room list that arrived
let releaseAt = null;             // when notice rooms can be used again

const roomIds = new Map();        // room number -> value exactly as /rooms gives it
const seenEvents = new Set();
const seenMessages = new Set();

const bookings = new Map();       // booking_id -> booking
const cancelledBookings = new Set();
const checkedOut = new Set();
const arrivedAt = new Map();      // booking_id -> hotel minute
const bookingRooms = new Map();   // booking_id -> room we assigned
const commentNeeds = new Map();   // comment text -> requirements

const cleaningInProgress = new Map(); // room -> started at
const dirtySince = new Map();

const messageQueue = [];
const repairQueue = [];           // { room, urgent }
const repairInProgress = new Map();

const closedRooms = new Set();    // from the notice
const priorityRooms = new Set();  // must be ready for the notice
const movesDone = new Set();

// ---------------- COMMON HELPERS ----------------

function log(title, data) {
  const line = data === undefined ? title : `${title} ${JSON.stringify(data)}`;
  console.log(line);
  fs.appendFileSync("hotel.log", line + "\n");
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function toMinutes(value) {
  const text = String(value ?? "");
  if (/\bnoon\b|midday/i.test(text)) return 720;
  const m = /(\d{1,2})(?:[:.h](\d{2}))?\s*([ap])\.?m\b/i.exec(text) || /(\d{1,2})[:h](\d{2})/i.exec(text);
  if (!m) return null;
  let hour = Number(m[1]);
  if (m[3]) hour = (hour % 12) + (m[3].toLowerCase() === "p" ? 12 : 0);
  return hour * 60 + Number(m[2] || 0);
}

// ---------------- API ----------------

async function api(endpoint, options = {}) {
  const method = options.method || "GET";

  for (let attempt = 1; attempt <= 4; attempt++) {
    await wait(Math.max(0, REQUEST_DELAY - (Date.now() - lastRequestAt)));
    lastRequestAt = Date.now();

    let response, raw;
    try {
      response = await fetch(BASE_URL + endpoint, {
        method,
        headers: {
          Authorization: `Bearer ${process.env.HOTEL_API_KEY}`,
          "Content-Type": "application/json"
        },
        signal: AbortSignal.timeout(6000),
        ...(options.body ? { body: JSON.stringify(options.body) } : {})
      });
      raw = await response.text();
    } catch (error) {
      if (attempt === 4) throw error;
      await wait(500 * attempt);
      continue;
    }

    if ((response.status === 429 || response.status >= 500) && attempt < 4) {
      await wait(500 * attempt);
      continue;
    }

    let data = {};
    try { data = raw ? JSON.parse(raw) : {}; } catch { data = { message: raw }; }

    if (!response.ok) {
      throw new Error(`${method} ${endpoint} failed (${response.status}): ${raw.slice(0, 200)}`);
    }

    now = toMinutes(data.hotel_time) ?? now;
    return data;
  }
}

// Never throws: one refused action must not stop the rest of the loop.
async function post(endpoint, body) {
  if (DRY_RUN) {
    log("DRY RUN - NOT SENT", { endpoint, body });
    return false;
  }
  if (body.room !== undefined) body = { ...body, room: roomIds.get(Number(body.room)) ?? Number(body.room) };
  lastPostError = "";
  try {
    const result = await api(endpoint, { method: "POST", body });
    if (result.ok === false) {
      log("ACTION REFUSED", { endpoint, body, result });
      return false;
    }
    log(`SENT ${endpoint}`, body);
    return true;
  } catch (error) {
    lastPostError = error.message;
    log("ACTION FAILED", { error: error.message, body });
    const busy = /repair person is busy until (\d{1,2}:\d{2})/.exec(error.message);
    if (busy) repairBusyUntil = toMinutes(busy[1]);
    return false;
  }
}

// Returns JSON from the model, or null (keyword rules are used instead).
async function askAI(prompt) {
  if (!AI_KEY) return null;
  try {
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": AI_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: AI_MODEL, max_tokens: 600, messages: [{ role: "user", content: prompt }] }),
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const text = (await response.json()).content.map(part => part.text || "").join("");
    return JSON.parse(text.match(/\{[\s\S]*\}/)[0]);
  } catch (error) {
    log("AI FAILED, using rules", error.message);
    return null;
  }
}

// ---------------- BOOKINGS ----------------

function mergeBooking(data) {
  const flat = { ...data, ...(data.booking || {}), ...(data.changes || {}) };
  if (!flat.booking_id) return;
  bookings.set(flat.booking_id, { ...(bookings.get(flat.booking_id) || {}), ...flat });
}

async function refreshBookings() {
  const firstPage = await api("/bookings");
  const list = [...(firstPage.bookings || [])];

  for (let page = 2; page <= Number(firstPage.pages || 1); page++) {
    const result = await api(`/bookings?page=${page}`);
    list.push(...(result.bookings || []));
  }

  for (const booking of list) {
    // The report can be out of date, so event data wins over it.
    const old = { ...(bookings.get(booking.booking_id) || {}) };
    delete old.status;
    delete old.room;
    bookings.set(booking.booking_id, { ...booking, ...old });
  }
}

const capacity = { single: 1, double: 2, family: 3 };

const getRoomType = room =>
  ({ 1: "single", 2: "single", 3: "double", 4: "double", 5: "family" })[Number(room) % 10];

const getRoomFloor = room => Math.floor(Number(room) / 100);

// Floors the comment allows; empty means any floor.
function floorsWanted(c) {
  const text = c.replace(/first|second|third|fourth/g, w => ({ first: "1", second: "2", third: "3", fourth: "4" })[w])
    .replace(/(\d)(st|nd|rd|th)\b/g, "$1");
  const from = n => [1, 2, 3, 4].filter(f => f >= n);
  const upTo = n => [1, 2, 3, 4].filter(f => f <= n);
  let m;
  if ((m = /(?:not|nothing|no) (?:higher than|above) (?:the )?(?:floor )?(\d)/.exec(text))) return upTo(Number(m[1]));
  if ((m = /floor (\d) (?:or|and) (?:lower|below)|(\d) floor (?:or|and) (?:lower|below)/.exec(text))) return upTo(Number(m[1] || m[2]));
  if ((m = /floor (\d) ?(?:\+|(?:or|and) (?:higher|above|up))|(\d) floor (?:or|and) (?:higher|above)/.exec(text))) return from(Number(m[1] || m[2]));
  if (/top floor/.test(text)) return [4];
  if ((m = /(?:on )?(?:the )?floor (\d)|(\d) floor/.exec(text))) return [Number(m[1] || m[2])];
  if (/heights|low(er)? floor/.test(text)) return [1, 2];
  if (/higher floor|high floor|high up|quiet|noise|light sleeper/.test(text)) return [3, 4];
  return [];
}

// What the booking comment asks for.
async function getNeeds(booking) {
  const comment = booking.comment || "";
  if (commentNeeds.has(comment)) return commentNeeds.get(comment);

  const c = comment.toLowerCase();
  let needs = { step_free: false, floors: [], min_type: null, bigger: false, rooms: [], avoid_rooms: [] };

  if (comment) {
    const ai = await askAI(
      "Hotel rooms 101-405, floors 1-4, last digit 1,2=single 3,4=double 5=family. Only floor 1 is step-free. " +
      "Booking comment: " + JSON.stringify(comment) +
      '\nReply JSON only: {"step_free":bool,"floors":[acceptable floors, empty if any],"min_type":"single|double|family" or null,' +
      '"bigger":bool,"rooms":[wanted room numbers],"avoid_rooms":[room numbers]}. Only real requirements.');

    if (ai) {
      needs = { ...needs, ...ai };
    } else {
      needs.step_free = /silla de ruedas|escaleras|fauteuil roulant|rollstuhl|treppen|cadeira de rodas|sedia a rotelle|wheel ?chair|step.?free|mobility|stairs|crutch|knee|ground floor|can.?t climb/.test(c);
      needs.floors = floorsWanted(c);
      needs.bigger = /bigger|larger|sister joining|extra person/.test(c);
      if (/cot\b|extra bed|family of/.test(c)) needs.min_type = "family";
    }
    log("COMMENT", { comment, needs });
  }

  commentNeeds.set(comment, needs);
  return needs;
}

// Hard rules: size, step-free, not closed. Call getNeeds() first.
function fits(booking, number) {
  const needs = commentNeeds.get(booking.comment || "");
  const booked = capacity[String(booking.room_type).toLowerCase()] || 1;
  const wanted = Math.max(booked, capacity[needs.min_type] || 0, needs.bigger ? Math.min(booked + 1, 3) : 0);

  if (capacity[getRoomType(number)] < wanted) return false;
  if ((booking.step_free || needs.step_free) && getRoomFloor(number) !== 1) return false;
  return !closedRooms.has(Number(number)) && !priorityRooms.has(Number(number));
}

// Lower is better.
function roomScore(booking, number) {
  const needs = commentNeeds.get(booking.comment || "");
  const size = capacity[getRoomType(number)];
  const floor = getRoomFloor(number);
  let score = 0;

  if (needs.rooms?.length && !needs.rooms.map(Number).includes(number)) score += 500;
  if (needs.avoid_rooms?.map(Number).includes(number)) score += 1000;
  if (needs.floors?.length && !needs.floors.includes(floor)) score += 300;
  if (repairQueue.some(job => job.room === number)) score += 800;
  score += 50 * size;
  if (floor === 1 && !(booking.step_free || needs.step_free)) score += 40; // save floor 1
  return score + floor;
}

const isReady = room =>
  room.clean && !room.occupied_by && !room.cleaner_inside &&
  !cleaningInProgress.has(Number(room.room)) && !closedRooms.has(Number(room.room));

function roomOf(id, rooms) {
  const guest = bookings.get(id)?.guest;
  const found = rooms.find(room => {
    const who = room.occupied_by;
    return who && (who === id || who === guest || who.booking_id === id);
  });
  return found ? Number(found.room) : null;
}

const isActive = id => !cancelledBookings.has(id) && !checkedOut.has(id);

// Guests who have arrived but have no room, longest wait first.
const waitingGuests = rooms => [...arrivedAt.keys()]
  .filter(id => bookings.has(id) && isActive(id) && !roomOf(id, rooms))
  .sort((a, b) => arrivedAt.get(a) - arrivedAt.get(b));

function upcomingGuests(rooms, within) {
  return [...bookings.values()]
    .filter(b => b.status === "expected" && isActive(b.booking_id) && !arrivedAt.has(b.booking_id) &&
      !roomOf(b.booking_id, rooms) && (toMinutes(b.arrival_time) ?? 0) - now <= within)
    .sort((a, b) =>
      (b.step_free === true) - (a.step_free === true) ||
      (toMinutes(a.arrival_time) ?? 0) - (toMinutes(b.arrival_time) ?? 0))
    .map(b => b.booking_id);
}

async function assignRooms(rooms) {
  const taken = new Set();

  for (const id of [...waitingGuests(rooms), ...upcomingGuests(rooms, ASSIGN_AHEAD)]) {
    const booking = bookings.get(id);
    await getNeeds(booking);

    // Keep the earlier assignment while it is still good.
    const current = bookingRooms.get(id);
    const currentRoom = rooms.find(r => Number(r.room) === current);
    if (currentRoom && !taken.has(current) && isReady(currentRoom) && fits(booking, current)) {
      taken.add(current);
      continue;
    }

    const held = new Set([...bookings.values()]
      .filter(b => b.booking_id !== id && isActive(b.booking_id) && !arrivedAt.has(b.booking_id) && !roomOf(b.booking_id, rooms))
      .map(b => Number(bookingRooms.get(b.booking_id) ?? (b.status === "expected" ? b.room : 0))));
    let usable = rooms.filter(r => isReady(r) && !taken.has(Number(r.room)) && fits(booking, Number(r.room)));
    // a guest already waiting may take a held room if nothing else is left
    if (usable.some(r => !held.has(Number(r.room)))) usable = usable.filter(r => !held.has(Number(r.room)));
    else if (!arrivedAt.has(id)) usable = [];

    const options = usable
      .map(r => Number(r.room))
      .sort((a, b) => roomScore(booking, a) - roomScore(booking, b));

    if (!options.length) continue;

    const room = options[0];
    // Not urgent yet: wait for a room that matches the comment.
    const early = !arrivedAt.has(id) && (toMinutes(booking.arrival_time) ?? 0) - now > 30;
    if (early && roomScore(booking, room) >= 300) continue;
    if (arrivedAt.has(id) && roomScore(booking, room) >= 300 && now - arrivedAt.get(id) < 15) continue;

    if (await post("/assign", { booking_id: id, room: String(room) })) {
      bookingRooms.set(id, room);
      taken.add(room);
    }
  }
}

// Moving a staying guest is only justified when their room is closed.
async function moveOutOfClosed(rooms) {
  // closed rooms, and rooms the notice wants empty
  for (const number of [...closedRooms, ...priorityRooms]) {
    const room = rooms.find(r => Number(r.room) === number);
    if (!room?.occupied_by) continue;

    const booking = [...bookings.values()].find(b => roomOf(b.booking_id, rooms) === number);
    if (!booking) continue;
    await getNeeds(booking);

    const target = rooms
      .filter(r => isReady(r) && fits(booking, Number(r.room)))
      .sort((a, b) => roomScore(booking, Number(a.room)) - roomScore(booking, Number(b.room)))[0];

    if (target && await post("/assign", { booking_id: booking.booking_id, room: String(target.room) })) {
      bookingRooms.set(booking.booking_id, Number(target.room));
      target.occupied_by = booking.booking_id;
      room.occupied_by = null;
    }
  }
}

// ---------------- CLEANING ----------------

async function processCleaning(rooms) {
  for (const [room, started] of cleaningInProgress) {
    if (now - started > 40) cleaningInProgress.delete(room);
  }

  const busy = new Set(cleaningInProgress.keys());
  rooms.filter(r => r.cleaner_inside).forEach(r => busy.add(Number(r.room)));

  const dirty = rooms
    .filter(r => !r.occupied_by && !r.clean && !busy.has(Number(r.room)))
    .map(r => Number(r.room));
  for (const n of dirty) if (!dirtySince.has(n)) dirtySince.set(n, now);

  // Clean first what the notice or the next guests need, then the oldest.
  const movers = [...bookings.values()]
    .filter(b => { const n = roomOf(b.booking_id, rooms); return n && (closedRooms.has(n) || priorityRooms.has(n)); })
    .map(b => b.booking_id);
  const needed = [...movers, ...waitingGuests(rooms), ...upcomingGuests(rooms, 180)].map(id => bookings.get(id));
  for (const booking of needed) await getNeeds(booking);
  const rank = n => {
    if (priorityRooms.has(n)) return -1;
    const i = needed.findIndex(b => fits(b, n) && roomScore(b, n) < 300);
    if (i >= 0) return i;
    const j = needed.findIndex(b => fits(b, n));
    return j < 0 ? 999 : 100 + j;
  };
  dirty.sort((a, b) => rank(a) - rank(b) || dirtySince.get(a) - dirtySince.get(b));

  for (const room of dirty) {
    if (busy.size >= maxCleaners) break;
    if (await post("/clean", { room: String(room) })) {
      cleaningInProgress.set(room, now);
      busy.add(room);
    }
  }
}

// ---------------- GUEST MESSAGES ----------------

function classifyByRules(text) {
  const m = String(text || "").toLowerCase();

  const found = {
    safety: /burning|smoke|\bfire\b|gas\b|electric|shock|spark|danger|unsafe|flood|broken glass|hurt|injur|fell|slip|scald|intruder|(door|lock).*(broken|won.?t|not)|socket/.test(m),
    refund: /refund|money back|charge ?back|compensat|discount|charged/.test(m),
    noise: /noise|noisy|loud|music|party|shout|banging/.test(m),
    lost_property: /\blost\b|missing|left behind|forgot|left (my|the|a)\b/.test(m),
    early_checkin: /early.{0,15}(check|arriv)|check.?in.{0,20}early|before check.?in/.test(m),
    late_arrival: /(arriv|check.?in|get(ting)? in).*(late|midnight|tonight)|running late|delayed/.test(m),
    room_problem: /air.?con|\bac\b|hot water|shower|heating|broken|not working|doesn.?t work|won.?t|leak|drip|toilet|stuck|blocked|no power|cracked|spark|burning/.test(m)
  };

  // Spanish, French, German, Portuguese, Italian (accents removed).
  const plain = m.normalize("NFD").replace(/\p{M}/gu, "");
  const foreign = {
    safety: /\bhumo\b|fuego|incendio|chispa|huele a (gas|quemado)|quemad|peligro|fumee|etincelle|brule|danger|rauch|feuer|funken|brandgeruch|gefahr|fumaca|faisca|queimad|perigo|fumo|scintill|bruciat|pericolo/,
    refund: /reembols|devolucion|devuelv\w* (el )?dinero|rembours|erstattung|geld zuruck|rimbors/,
    noise: /ruido|ruidos|bruit|\blarm\b|\blaut\b|barulho|rumore|rumoros/,
    lost_property: /olvide|perdi|he dejado|oublie|perdu|vergessen|verloren|esqueci|dimenticat|ho perso/,
    early_checkin: /llegar (antes|temprano|pronto)|arriver (plus )?tot|fruher (ankommen|einchecken)|chegar cedo|arrivare presto/,
    late_arrival: /llegar\w* tarde|arriver\w* tard|spat (an|ankommen)|chegar\w* tarde|arriver\w* tardi|in ritardo|retraso|retard|verspat/,
    room_problem: /no funciona|averiad|estropead|\broto\b|\brota\b|gotea|fuga|sin agua|poca agua|arreglar|ne (fonctionne|marche) pas|en panne|casse|fuit|reparer|funktioniert nicht|kaputt|defekt|tropft|reparieren|nao funciona|quebrad|avariad|vazamento|consertar|non funziona|\brotto\b|guasto|perde acqua|riparare/
  };
  for (const topic of Object.keys(foreign)) if (foreign[topic].test(plain)) found[topic] = true;

  const topics = Object.keys(found).filter(topic => found[topic]);
  if (!topics.length || (m.includes("?") && /what time|when|where|how (do|can|much)|breakfast|wi-?fi|parking/.test(m) && !found.question)) topics.push("question");

  return { topics, hurt: found.safety, money: found.refund, repair: found.room_problem };
}

const replies = {
  safety: "Thank you for reporting this. Please stay away from the affected area. I am escalating this to the manager immediately.",
  refund: "I have forwarded your refund request to the manager for review. The manager will confirm the decision.",
  room_problem: "I'm sorry about the problem in your room. We are sending our repair person.",
  noise: "I'm sorry about the disturbance. Reception will look into it and follow up with you.",
  lost_property: "Thank you for informing us. Our team will check for your item and update you.",
  early_checkin: "Early check-in depends on a room being ready. Reception will check and update you.",
  late_arrival: "Thank you for the update. We have noted your late arrival.",
  question: "Thank you for your message. Reception will check your question and give you the correct information."
};

async function classifyMessage(text) {
  const rules = classifyByRules(text);
  const ai = await askAI(
    "Hotel guest message: " + JSON.stringify(text) +
    `\nReply JSON only: {"topics":[from ${Object.keys(replies).join(",")}],"could_get_hurt":bool,"wants_money_back":bool,` +
    '"needs_repair":bool,"reply":"short polite answer in the same language as the guest, never promising money or compensation"}');

  let result = rules;
  if (ai) {
    const topics = (ai.topics || []).filter(t => replies[t]);
    result = {
      topics: topics.length ? topics : rules.topics,
      hurt: !!ai.could_get_hurt || rules.hurt,
      money: !!ai.wants_money_back,
      repair: !!ai.needs_repair,
      reply: ai.reply
    };
  }
  // Fixed wording whenever money is involved, so nothing is ever promised.
  if (!result.reply || result.money || /refund|compensat|discount|reimburse|money back|waive/i.test(result.reply)) {
    result.reply = replies[result.money ? "refund" : result.topics[0]];
  }
  return result;
}

async function processMessageQueue(rooms) {
  for (const message of [...messageQueue]) {
    const info = await classifyMessage(message.text);

    // The event has no room number, so find the guest's room.
    if (info.repair) {
      const room = Number(/room\s*([1-4]0[1-5])/i.exec(message.text)?.[1]) ||
        roomOf(message.booking_id, rooms) || bookingRooms.get(message.booking_id) ||
        Number(bookings.get(message.booking_id)?.room);
      if (room) queueRepair(room, info.hurt);
    }

    const sent = await post("/reply", {
      message_id: message.message_id,
      text: info.reply,
      topics: info.topics,
      escalate: info.hurt || info.money
    });

    // Keep it through timeouts and outages; drop it only if the hotel rejects it.
    const rejected = /failed \((?!429)4\d\d\)/.test(lastPostError);
    if (sent || DRY_RUN || rejected) messageQueue.splice(messageQueue.indexOf(message), 1);
  }
}

// ---------------- REPAIRS ----------------

function queueRepair(room, urgent) {
  if (repairInProgress.has(room) || repairQueue.some(job => job.room === room)) return;
  repairQueue.push({ room, urgent });
}

async function processRepairQueue() {
  for (const [room, started] of repairInProgress) {
    if (now - started > 60) repairInProgress.delete(room);
  }
  if (repairInProgress.size > 0 || !repairQueue.length || now < repairBusyUntil) return; // one repair person

  repairQueue.sort((a, b) => b.urgent - a.urgent);
  const { room } = repairQueue[0];

  if (await post("/repair", { room: String(room) })) {
    repairQueue.shift();
    repairInProgress.set(room, now);
  }
}

// ---------------- NOTICE ----------------

function applyPlan(plan) {
  for (const n of plan.closed_rooms || []) closedRooms.add(Number(n));
  for (const n of plan.priority_rooms || []) priorityRooms.add(Number(n));
  if (plan.ready_by && toMinutes(plan.ready_by) !== null) releaseAt = toMinutes(plan.ready_by) + (Number(plan.keep_minutes) || 60);
  for (const n of plan.repair_rooms || []) queueRepair(Number(n), true);
  if (Number.isInteger(plan.cleaners)) maxCleaners = plan.cleaners;
  log("NOTICE PLAN", {
    closed: [...closedRooms], empty_and_clean: [...priorityRooms], held_until_minute: releaseAt, cleaners: maxCleaners
  });
}

async function handleNotice(text) {
  log(`\n!!!!!!!!!! NOTICE !!!!!!!!!!\n${text}\nCheck the plan; correct it in overrides.json`);

  let plan = await askAI(
    "You run a 20-room hotel (rooms 101-405). Bookings: " + JSON.stringify([...bookings.values()]) +
    "\nNotice: " + JSON.stringify(text) +
    '\nReply JSON only: {"closed_rooms":[unusable rooms],"priority_rooms":[rooms to have empty and clean by the deadline, guests will be moved out],"ready_by":"HH:MM deadline or null","keep_minutes":how long they must stay empty,' +
    '"repair_rooms":[rooms needing repair],"cleaners":number available}. Pick rooms if only a type or count is given.');

  if (!plan) {
    let found = text.match(/\b[1-4]0[1-5]\b/g) || [];
    const floor = /floor (\d)/i.exec(text)?.[1];
    if (!found.length && floor) found = [1, 2, 3, 4, 5].map(i => `${floor}0${i}`);
    plan = {};
    if (/flood|leak|out of (order|use|service)|cannot be used|no (water|power|heat)|damage|broke|clos/i.test(text)) {
      plan.closed_rooms = found;
      plan.repair_rooms = found;
    } else if (/ready|inspect|vip|prepared|empty|vacant/i.test(text)) {
      plan.priority_rooms = found;
      plan.ready_by = /\d{1,2}[:.]\d{2}\s*(?:[ap]\.?m)?|\d{1,2}\s*[ap]\.?m/i.exec(text)?.[0].replace(".", ":");
      const hours = /for (one|an|two|three|\d+) hours?/i.exec(text)?.[1]?.toLowerCase();
      if (hours) plan.keep_minutes = 60 * ({ one: 1, an: 1, two: 2, three: 3 }[hours] || Number(hours));
    }
    if (/cleaner.*(sick|ill|home|unavailable)|only (one|1) cleaner/i.test(text)) plan.cleaners = 1;
  }
  applyPlan(plan);
}

// Live correction while the day runs, e.g.
// {"closed_rooms":["203"],"priority_rooms":["405"],"cleaners":1,"moves":{"BOOKING_ID":"301"}}
async function applyOverrides() {
  if (!fs.existsSync("overrides.json")) return;
  let plan;
  try { plan = JSON.parse(fs.readFileSync("overrides.json", "utf8")); }
  catch (error) { log("BAD overrides.json", error.message); return; }

  if (JSON.stringify(plan) !== lastOverride) {
    lastOverride = JSON.stringify(plan);
    if (plan.closed_rooms) closedRooms.clear();
    if (plan.priority_rooms) priorityRooms.clear();
    applyPlan(plan);
  }
  for (const [id, room] of Object.entries(plan.moves || {})) {
    if (!movesDone.has(`${id}:${room}`) && await post("/assign", { booking_id: id, room: String(room) })) {
      movesDone.add(`${id}:${room}`);
      bookingRooms.set(id, Number(room));
    }
  }
}

// ---------------- EVENTS ----------------

async function handleEvent(event) {
  const data = event.data || {};
  const at = toMinutes(event.occurred_at) ?? now;
  const id = data.booking_id;
  const room = Number(data.room);

  log(`EVENT ${event.type}`, { at: event.occurred_at, ...data });

  switch (event.type) {
    case "booking.created":
      mergeBooking({ status: "expected", ...data });
      break;
    case "booking.changed":
      mergeBooking(data);
      bookingRooms.delete(id); // choose again with the new details
      break;
    case "booking.cancelled":
      cancelledBookings.add(id);
      bookingRooms.delete(id);
      break;
    case "guest.arrived":
      arrivedAt.set(id, at);
      break;
    case "guest.checked_out":
      checkedOut.add(id);
      dirtySince.set(room, at);
      break;
    case "message.received":
      if (!seenMessages.has(data.message_id)) {
        seenMessages.add(data.message_id);
        messageQueue.push(data);
      }
      break;
    case "cleaning.finished":
      cleaningInProgress.delete(room);
      dirtySince.delete(room);
      break;
    case "repair.finished":
      repairInProgress.delete(room);
      // drop any copy still queued, or the same room is repaired twice
      for (let i = repairQueue.length - 1; i >= 0; i--) if (repairQueue[i].room === room) repairQueue.splice(i, 1);
      break;
    case "notice":
      await handleNotice(data.text || JSON.stringify(data));
      break;
  }
}

async function pollEvents() {
  for (let i = 0; i < 10; i++) {
    const result = await api(`/events?after=${eventCursor}`);
    const events = result.events || [];

    for (const event of events) {
      const identity = event.event_id ?? event.seq ??
        `${event.type}:${event.occurred_at}:${JSON.stringify(event.data)}`;
      if (seenEvents.has(identity)) continue;
      seenEvents.add(identity);
      await handleEvent(event);
    }

    if (result.next !== undefined && result.next !== null) eventCursor = result.next;
    if (events.length < 50) break;
  }
}

// ---------------- MAIN ----------------

async function main() {
  if (!process.env.HOTEL_API_KEY) {
    throw new Error("HOTEL_API_KEY is missing from your .env file.");
  }

  log("HOTEL MANAGER STARTED", { mode: DRY_RUN ? "DRY RUN" : "LIVE", ai: AI_KEY ? AI_MODEL : "off" });

  const initialStatus = await api("/status");
  log("STATUS", initialStatus);
  if (initialStatus.finished) return;

  while (running) {
    try {
      // Bookings first, so events can refer to them.
      if (Math.floor(now / 60) !== lastBookingHour) {
        await refreshBookings();
        lastBookingHour = Math.floor(now / 60);
      }
      // Messages and repairs go first, even if the next request hangs.
      try {
        await pollEvents();
      } finally {
        await processMessageQueue(lastRooms);
        await processRepairQueue();
      }
      const rooms = (await api("/rooms")).rooms || [];
      for (const r of rooms) roomIds.set(Number(r.room), r.room);
      lastRooms = rooms;

      if (releaseAt !== null && now >= releaseAt) { priorityRooms.clear(); releaseAt = null; log("NOTICE ROOMS RELEASED"); }
      await applyOverrides();
      await moveOutOfClosed(rooms);
      await assignRooms(rooms);
      await processMessageQueue(rooms);
      await processRepairQueue();
      await processCleaning(rooms);

      const status = await api("/status");
      if (status.finished) {
        log("HOTEL DAY FINISHED", status);
        break;
      }
      await wait(POLL_INTERVAL);
    } catch (error) {
      if (error.message.includes("(410)")) { log("HOTEL DAY FINISHED"); break; }
      log("Manager error", error.message);
      await wait(2000);
    }
  }
}

process.on("SIGINT", () => { running = false; });

main().catch(error => {
  console.error("Fatal error:", error);
  process.exitCode = 1;
});