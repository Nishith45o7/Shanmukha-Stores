const { Pool } = require("pg");
const path = require("path");
const fs = require("fs");

// Load .env from multiple potential locations
[
  path.join(__dirname, "../.env"),
  path.join(process.cwd(), ".env"),
  path.join(process.cwd(), "shanmukha-stores/.env"),
].forEach((envPath) => {
  try {
    if (fs.existsSync(envPath)) {
      require("dotenv").config({ path: envPath });
    }
  } catch (e) {}
});
require("dotenv").config();

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error("DATABASE_URL environment variable is required.");
}

const useSsl = process.env.DB_SSL !== "false";
const poolConfig = {
  connectionString,
  ssl: useSsl
    ? { rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED === "true" }
    : false,
  connectionTimeoutMillis: 10000,
  idleTimeoutMillis: 30000,
  max: 10,
};

const pool = new Pool(poolConfig);

pool.on("error", (err) => {
  console.error("PostgreSQL Pool idle client error:", err.message);
});

pool.query("SELECT 1")
  .then(() => console.log("✅ Connected to Supabase PostgreSQL"))
  .catch((err) => console.error("❌ PostgreSQL connection error:", err.message));

module.exports = pool;