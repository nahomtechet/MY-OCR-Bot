const { loadEnv } = require("./envLoader");
const { resolveDbPath } = require("./dbPath");
const { createServerApp } = require("./server");
const { startBot } = require("./index");

loadEnv();

// Ensure server.js and bot/storage.js share the exact same SQLite path
process.env.DB_PATH = resolveDbPath();

let botHandle = null;

const { app, PORT, HOST, closeServerDb } = createServerApp({
  getBotStatus: () => (botHandle ? botHandle.getStatus() : { configured: false, mode: "starting" }),
});

// Register bot (and webhook route if PUBLIC_URL / WEBHOOK_URL is set) before binding HTTP port
botHandle = startBot({
  app,
  exitOnMissingToken: false,
  installSignalHandlers: false,
});

const httpServer = app.listen(PORT, HOST, () => {
  console.log(`====================================================`);
  console.log(`Passport Autofill + OCR Bot listening on http://${HOST}:${PORT}`);
  console.log(`Health endpoint: http://${HOST}:${PORT}/health`);
  console.log(`Bot mode: ${botHandle.mode}`);
  console.log(`====================================================`);
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("\n[App] Shutting down gracefully...");

  await new Promise((resolve) => {
    httpServer.close(() => resolve());
    httpServer.closeIdleConnections?.();
    setTimeout(() => {
      httpServer.closeAllConnections?.();
      resolve();
    }, 5000).unref();
  });

  if (botHandle && typeof botHandle.stop === "function") {
    await botHandle.stop();
  }
  closeServerDb();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
