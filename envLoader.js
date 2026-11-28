const fs = require("fs");
const path = require("path");
const dotenv = require("dotenv");

/**
 * Load environment variables from ./.env (standalone repo) or ../.env (monorepo)
 * when present, without failing when deployed with platform-injected env vars.
 */
function loadEnv() {
  const candidates = [
    path.resolve(__dirname, ".env"),
    path.resolve(__dirname, "../.env"),
  ];
  for (const envPath of candidates) {
    if (fs.existsSync(envPath)) {
      dotenv.config({ path: envPath });
      return envPath;
    }
  }
  return null;
}

module.exports = { loadEnv };
