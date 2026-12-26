
require("dotenv").config();

const BASE_URL = "https://ai-interview.azzurrohotels.com/api/hotel/v1";

async function post(endpoint, body) {
  const response = await fetch(BASE_URL + endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.HOTEL_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(body)
  });

  const data = await response.json();

  console.log(endpoint, response.status, data);

  if (!response.ok) {
    throw new Error(`Failed ${endpoint}: ${JSON.stringify(data)}`);
  }

  return data;
}

async function main() {
  // Move both guests out of inspection rooms
  await post("/assign", {
    booking_id: "B5287",
    room: 405
  });

  await post("/assign", {
    booking_id: "B5293",
    room: 302
  });

  // Clean the inspection rooms
  await post("/clean", { room: 105 });
  await post("/clean", { room: 202 });

  // Repair the air conditioning in Noah's original room
  await post("/repair", { room: 202 });

  // Respond to Noah's air-conditioning complaint
  await post("/reply", {
    message_id: "M105",
    text: "I'm sorry about the air conditioning. We have arranged another room for you and requested urgent maintenance for the air conditioning. Please contact reception immediately if you feel unwell.",
    topics: ["room_problem", "safety"],
    escalate: true
  });

  console.log("Hotel actions completed.");
}

main().catch(console.error);
