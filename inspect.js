
require("dotenv").config();

const BASE_URL = "https://ai-interview.azzurrohotels.com/api/hotel/v1";

async function get(endpoint) {
  const response = await fetch(BASE_URL + endpoint, {
    headers: {
      Authorization: `Bearer ${process.env.HOTEL_API_KEY}`
    }
  });

  const data = await response.json();
  console.log(`\n--- ${endpoint} ---`);
  console.log(JSON.stringify(data, null, 2));
}

async function main() {
    
  await get("/status");
  await get("/rooms");
  await get("/bookings");
  await get("/bookings?page=2");
await get("/bookings?page=3");
await get("/bookings?page=4");
await get("/events?after=0");

}

main().catch(console.error);
