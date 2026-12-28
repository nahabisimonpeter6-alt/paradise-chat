# Paradise Chat

## Run it
1. Install Node.js 20 or newer.
2. Copy `.env.example` to `.env`. Add your MongoDB Atlas connection string and a long random JWT_SECRET.
3. `npm install`
4. `npm start`, then open http://localhost:3000

To test, open two tabs and create a different account in each.

## Put it online
Use a host that runs a long-lived Node server (for example Render or Railway). Set the same two variables there.
Run a single instance: online status is kept in server memory.

## Before real users
Add login rate limiting, and note that messages are not end-to-end encrypted.
