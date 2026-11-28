const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");

async function httpRequest(port, reqPath, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method: options.method || "GET",
        headers: options.headers || {},
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => {
          data += chunk;
        });
        res.on("end", () => {
          resolve({ status: res.statusCode, headers: res.headers, body: data });
        });
      }
    );
    req.on("error", reject);
    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}

async function runSmokeTests() {
  console.log("=== Running MY-OCR-Bot Deployment Smoke Tests ===");

  const tempDb = path.join(os.tmpdir(), `my_ocr_bot_smoke_${Date.now()}.sqlite`);
  process.env.DB_PATH = tempDb;
  process.env.PORT = "0";
  process.env.HOST = "127.0.0.1";

  try {
    // 1. Verify bundled MRZ + Parser libraries load from ./lib
    const mrz = require("./lib/mrz.js");
    const parser = require("./lib/parser.js");
    assert.strictEqual(typeof mrz.parse, "function", "Bundled mrz.js must export parse()");
    assert.strictEqual(typeof parser.fromPlainText, "function", "Bundled parser.js must export fromPlainText()");

    const { parsePassportOcrText, formatPassportResponse, generateEthiopianPhone } = require("./passportParser");
    const parsed = parsePassportOcrText(`
Surname / ALBSO
Given Name / MESKELE ANTE
Passport No. E00698815
PPETHALBSO<<MESKELE<ANTE<<<<<<<<<<<<<<<<<<<<
E006988159ETH8703190F3607019<<<<<<<<<<<<<<00
`);
    assert.strictEqual(parsed.isComplete, true, "Sample MRZ must parse completely");
    assert.strictEqual(parsed.passport_number, "E00698815");
    assert.strictEqual(parsed.full_name, "MESKELE ANTE ALBSO");
    assert.strictEqual(parsed.gender, "F");
    assert.strictEqual(parsed.date_of_birth, "19/03/1987");
    assert.ok(formatPassportResponse(parsed).includes("E00698815"));
    assert.ok(/^09\d{8}$/.test(generateEthiopianPhone()));
    console.log("✓ Bundled lib/mrz.js, lib/parser.js, and passportParser OK");

    // 2. Verify webhook config resolution & Express server + /health + shared SQLite + webhook endpoint
    process.env.PUBLIC_URL = "https://example.containers.snapdeploy.app";
    const { createBotApp, resolveWebhookConfig } = require("./index");
    const { registerExpressWebhook } = require("node-telegram-bot-api");
    const { createServerApp } = require("./server");
    const { saveBotScan, getRecentChatScans, closeDb } = require("./storage");

    const dummyToken = "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11";
    const whCfg = resolveWebhookConfig(dummyToken);
    assert.strictEqual(whCfg.mode, "webhook");
    assert.strictEqual(whCfg.webhookPath, "/telegram/webhook");
    assert.strictEqual(whCfg.webhookUrl, "https://example.containers.snapdeploy.app/telegram/webhook");
    assert.ok(/^[A-Za-z0-9_-]{1,256}$/.test(whCfg.secretToken));

    const { bot } = createBotApp(dummyToken);
    bot.init = async () => {};
    const { app, closeServerDb } = createServerApp({
      getBotStatus: () => ({ configured: true, mode: "webhook", running: true }),
    });
    registerExpressWebhook(bot, app, {
      path: whCfg.webhookPath,
      secretToken: whCfg.secretToken,
      fastAck: true,
    });

    const server = await new Promise((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const { port } = server.address();

    try {
      // Check /health
      const healthRes = await httpRequest(port, "/health");
      assert.strictEqual(healthRes.status, 200);
      const healthJson = JSON.parse(healthRes.body);
      assert.strictEqual(healthJson.ok, true);
      assert.strictEqual(healthJson.status, "healthy");
      assert.strictEqual(healthJson.bot.mode, "webhook");

      // Check shared SQLite sync between bot storage and server dashboard
      saveBotScan({ chatId: "smoke_chat", imageHash: "hash_smoke_1", parsed, source: "smoke" });
      assert.strictEqual(getRecentChatScans("smoke_chat", 10).length, 1);

      const dashRes = await httpRequest(port, "/", {
        headers: { Host: "my-app.containers.snapdeploy.app", "X-Forwarded-Proto": "https" },
      });
      assert.strictEqual(dashRes.status, 200);
      assert.ok(dashRes.body.includes("https://example.containers.snapdeploy.app") || dashRes.body.includes("my-app.containers.snapdeploy.app"));
      assert.ok(dashRes.body.includes("E00698815"), "Dashboard must display scan saved by bot storage");

      // Check webhook rejects unauthenticated request (401) and accepts valid secret (200)
      const unauthWh = await httpRequest(port, "/telegram/webhook", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ update_id: 1 }),
      });
      assert.strictEqual(unauthWh.status, 401);

      const validWh = await httpRequest(port, "/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": whCfg.secretToken,
        },
        body: JSON.stringify({ update_id: 999999 }),
      });
      assert.strictEqual(validWh.status, 200);

      console.log("✓ Express /health, dashboard SQLite sync, and Telegram webhook route OK");
    } finally {
      await new Promise((resolve) => server.close(resolve));
      closeDb();
      closeServerDb();
    }

    // 3. Verify unified entrypoint start.js boots cleanly and serves /health + / + /settings + /api/public/ext/plans
    const { spawn } = require("child_process");
    const bootDb = path.join(os.tmpdir(), `my_ocr_bot_boot_${Date.now()}.sqlite`);
    try {
      await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [path.join(__dirname, "start.js")], {
          cwd: __dirname,
          env: {
            ...process.env,
            PORT: "3891",
            HOST: "127.0.0.1",
            DB_PATH: bootDb,
            TELEGRAM_BOT_TOKEN: "YOUR_TELEGRAM_BOT_TOKEN_HERE",
          },
          stdio: ["ignore", "pipe", "pipe"],
        });

        let output = "";
        child.stdout.on("data", (d) => { output += d.toString(); });
        child.stderr.on("data", (d) => { output += d.toString(); });
        child.on("error", reject);

        const deadline = Date.now() + 8000;
        const probe = async () => {
          try {
            const health = await httpRequest(3891, "/health");
            if (health.status !== 200) throw new Error(`Unexpected /health status ${health.status}`);
            const healthJson = JSON.parse(health.body);
            assert.strictEqual(healthJson.ok, true);
            assert.strictEqual(healthJson.bot.configured, false);
            assert.strictEqual(healthJson.bot.mode, "disabled");

            const home = await httpRequest(3891, "/");
            assert.strictEqual(home.status, 200);
            const settings = await httpRequest(3891, "/settings");
            assert.strictEqual(settings.status, 200);
            const plans = await httpRequest(3891, "/api/public/ext/plans");
            assert.strictEqual(plans.status, 200);
            assert.strictEqual(JSON.parse(plans.body).ok, true);

            child.kill();
            resolve();
          } catch (err) {
            if (Date.now() < deadline) {
              setTimeout(probe, 250);
            } else {
              child.kill();
              reject(new Error(`start.js boot probe timed out: ${err.message}\nOutput:\n${output}`));
            }
          }
        };
        setTimeout(probe, 400);
      });
      console.log("✓ Unified entrypoint start.js boot & HTTP endpoints OK");
    } finally {
      for (const suffix of ["", "-wal", "-shm"]) {
        try {
          if (fs.existsSync(bootDb + suffix)) fs.unlinkSync(bootDb + suffix);
        } catch (_err) {}
      }
    }

    console.log("🎉 ALL DEPLOYMENT SMOKE TESTS PASSED!");
  } finally {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        if (fs.existsSync(tempDb + suffix)) fs.unlinkSync(tempDb + suffix);
      } catch (_err) {}
    }
  }
}

runSmokeTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("❌ SMOKE TEST FAILED:", err);
    process.exit(1);
  });
