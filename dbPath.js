const fs = require("fs");
const path = require("path");

/**
 * Resolve the shared SQLite database path for both server.js and storage.js.
 * Uses DB_PATH when set; preserves the parent monorepo DB when invoked via
 * parent scripts (e.g. test_passport_bot.js), and otherwise stores data in ./data.
 */
function resolveDbPath() {
  if (process.env.DB_PATH && process.env.DB_PATH.trim() !== "") {
    const explicit = path.resolve(process.env.DB_PATH.trim());
    fs.mkdirSync(path.dirname(explicit), { recursive: true });
    return explicit;
  }

  const parentServer = path.resolve(__dirname, "../server.js");
  const parentDb = path.resolve(__dirname, "../passport_local.sqlite");
  const entryFile = require.main && require.main.filename ? path.resolve(require.main.filename) : "";
  const isStandaloneRepoEntry =
    entryFile === path.resolve(__dirname, "server.js") ||
    entryFile === path.resolve(__dirname, "start.js");

  if (!isStandaloneRepoEntry && fs.existsSync(parentServer) && fs.existsSync(parentDb)) {
    return parentDb;
  }

  const localDataDb = path.resolve(__dirname, "data/passport_local.sqlite");
  fs.mkdirSync(path.dirname(localDataDb), { recursive: true });
  return localDataDb;
}

module.exports = { resolveDbPath };
