const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const { DatabaseSync } = require("node:sqlite");
const { loadEnv } = require("./envLoader");
const { resolveDbPath } = require("./dbPath");

loadEnv();

function escapeHtml(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getRequestOrigin(req, fallbackPort) {
  const explicit = (process.env.PUBLIC_URL || "").trim().replace(/\/+$/, "");
  if (explicit) return explicit;
  const protoHeader = req.get("x-forwarded-proto");
  const proto = protoHeader ? protoHeader.split(",")[0].trim() : (req.protocol || "http");
  const host = req.get("host") || `localhost:${fallbackPort}`;
  return `${proto}://${host}`;
}

function createServerApp(options = {}) {
  const PORT = Number(process.env.PORT || 3000);
  const HOST = process.env.HOST || "0.0.0.0";
  const JWT_SECRET = process.env.JWT_SECRET || "passport-autofill-local-secret-key-123456789";

  const app = express();
  app.set("trust proxy", 1);

  if (typeof options.getBotStatus === "function") {
    app.locals.getBotStatus = options.getBotStatus;
  }

  // Enable CORS for all origins, headers and methods
  app.use(cors({
    origin: true,
    credentials: true,
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "apikey", "Prefer"],
  }));

  app.use(express.json({ limit: "50mb" }));
  app.use(express.urlencoded({ extended: true, limit: "50mb" }));

  // Initialize SQLite database (shared with Telegram bot storage)
  const dbPath = resolveDbPath();
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE,
      password TEXT,
      full_name TEXT,
      business_name TEXT,
      role TEXT DEFAULT 'admin',
      approval_status TEXT DEFAULT 'approved',
      points INTEGER DEFAULT 100000,
      daily_limit INTEGER DEFAULT 100000,
      is_unlimited INTEGER DEFAULT 1,
      created_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS defaults (
      user_id TEXT PRIMARY KEY,
      data TEXT,
      updated_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS scans (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      passport_number TEXT,
      full_name TEXT,
      count INTEGER DEFAULT 1,
      charged_by TEXT DEFAULT 'plan',
      created_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS payment_links (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      payment_url TEXT,
      candidate_name TEXT,
      created_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS app_settings (
      user_id TEXT PRIMARY KEY,
      data TEXT,
      updated_at INTEGER
    );
  `);

  // Seed default administrator if none exists
  const seedUserStmt = db.prepare("SELECT * FROM users WHERE email = ?");
  const defaultAdmin = seedUserStmt.get("admin@passport.local");
  if (!defaultAdmin) {
    const insertUser = db.prepare(`
      INSERT INTO users (id, email, password, full_name, business_name, role, approval_status, points, daily_limit, is_unlimited, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertUser.run(
      "usr_admin_001",
      "admin@passport.local",
      "admin123",
      "Local Administrator",
      "Passport Autofill Local",
      "admin",
      "approved",
      100000,
      100000,
      1,
      Date.now()
    );
    console.log("Seeded default account: admin@passport.local / admin123");
  }

  function base64UrlEncode(obj) {
    const json = typeof obj === "string" ? obj : JSON.stringify(obj);
    return Buffer.from(json).toString("base64url");
  }

  function createJwt(payload) {
    const header = { alg: "HS256", typ: "JWT" };
    const encodedHeader = base64UrlEncode(header);
    const encodedPayload = base64UrlEncode(payload);
    const signature = crypto
      .createHmac("sha256", JWT_SECRET)
      .update(`${encodedHeader}.${encodedPayload}`)
      .digest("base64url");
    return `${encodedHeader}.${encodedPayload}.${signature}`;
  }

  function verifyJwt(token) {
    if (!token || typeof token !== "string") return null;
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    try {
      const [headerB64, payloadB64, sig] = parts;
      const expectedSig = crypto
        .createHmac("sha256", JWT_SECRET)
        .update(`${headerB64}.${payloadB64}`)
        .digest("base64url");
      if (sig !== expectedSig) return null;
      const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
      if (payload.exp && Date.now() / 1000 > payload.exp) return null;
      return payload;
    } catch {
      return null;
    }
  }

  function getAuthUser(req) {
    const authHeader = req.headers.authorization || "";
    if (!authHeader.startsWith("Bearer ")) return null;
    const token = authHeader.slice(7).trim();
    const payload = verifyJwt(token);
    if (!payload || !payload.sub) return null;
    return db.prepare("SELECT * FROM users WHERE id = ?").get(payload.sub) || null;
  }

  function generateSession(user) {
    const nowSec = Math.floor(Date.now() / 1000);
    const expSec = nowSec + 365 * 24 * 60 * 60;
    const payload = {
      sub: user.id,
      email: user.email,
      role: "authenticated",
      aud: "authenticated",
      exp: expSec,
      iat: nowSec,
      user_metadata: {
        full_name: user.full_name || user.email.split("@")[0],
        business_name: user.business_name || "",
      },
      app_metadata: {
        provider: "email",
        providers: ["email"],
      },
    };
    const token = createJwt(payload);
    return {
      access_token: token,
      token_type: "bearer",
      expires_in: 365 * 24 * 60 * 60,
      expires_at: expSec,
      refresh_token: `rt_${crypto.randomUUID()}`,
      user: {
        id: user.id,
        aud: "authenticated",
        role: "authenticated",
        email: user.email,
        email_confirmed_at: new Date().toISOString(),
        user_metadata: payload.user_metadata,
        app_metadata: payload.app_metadata,
      },
    };
  }

  /* =========================================================
     0. HEALTH CHECK (SnapDeploy / Container Readiness)
     ========================================================= */
  app.get("/health", (_req, res) => {
    const botStatus = typeof app.locals.getBotStatus === "function"
      ? app.locals.getBotStatus()
      : { configured: false, mode: "disabled", running: false };

    res.status(200).json({
      ok: true,
      status: "healthy",
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
      bot: botStatus,
    });
  });

  /* =========================================================
     1. AUTHENTICATION ENDPOINTS (SUPABASE-COMPATIBLE)
     ========================================================= */
  app.post("/auth/v1/signup", (req, res) => {
    const { email, password, data = {} } = req.body || {};
    if (!email) return res.status(400).json({ error: "missing_email", message: "Email is required" });

    const cleanEmail = email.trim().toLowerCase();
    const findUser = db.prepare("SELECT * FROM users WHERE email = ?").get(cleanEmail);
    if (findUser) {
      return res.json(generateSession(findUser));
    }

    const newId = `usr_${crypto.randomUUID().slice(0, 12)}`;
    db.prepare(`
      INSERT INTO users (id, email, password, full_name, business_name, role, approval_status, points, daily_limit, is_unlimited, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      newId,
      cleanEmail,
      password || "localpass",
      data.full_name || cleanEmail.split("@")[0],
      data.business_name || "",
      "admin",
      "approved",
      100000,
      100000,
      1,
      Date.now()
    );

    const newUser = db.prepare("SELECT * FROM users WHERE id = ?").get(newId);
    res.json(generateSession(newUser));
  });

  app.post("/auth/v1/token", (req, res) => {
    const grantType = req.query.grant_type || req.body?.grant_type || "password";

    if (grantType === "refresh_token") {
      const firstUser = db.prepare("SELECT * FROM users ORDER BY created_at ASC LIMIT 1").get();
      if (!firstUser) return res.status(400).json({ error: "no_users" });
      return res.json(generateSession(firstUser));
    }

    const { email, password } = req.body || {};
    if (!email) return res.status(400).json({ error: "missing_credentials", message: "Email is required" });

    const cleanEmail = email.trim().toLowerCase();
    let user = db.prepare("SELECT * FROM users WHERE email = ?").get(cleanEmail);

    if (!user) {
      const newId = `usr_${crypto.randomUUID().slice(0, 12)}`;
      db.prepare(`
        INSERT INTO users (id, email, password, full_name, business_name, role, approval_status, points, daily_limit, is_unlimited, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        newId,
        cleanEmail,
        password || "localpass",
        cleanEmail.split("@")[0],
        "",
        "admin",
        "approved",
        100000,
        100000,
        1,
        Date.now()
      );
      user = db.prepare("SELECT * FROM users WHERE id = ?").get(newId);
    }

    res.json(generateSession(user));
  });

  app.post("/auth/v1/verify", (req, res) => {
    const { email } = req.body || {};
    const user = email
      ? db.prepare("SELECT * FROM users WHERE email = ?").get(email.trim().toLowerCase())
      : db.prepare("SELECT * FROM users LIMIT 1").get();
    if (!user) return res.status(400).json({ error: "User not found" });
    res.json(generateSession(user));
  });

  app.post("/auth/v1/resend", (_req, res) => {
    res.json({ ok: true, message: "Verification resent (auto-approved mode)" });
  });

  /* =========================================================
     2. EXTENSION CORE REST API (/api/public/ext)
     ========================================================= */
  app.all("/api/public/ext/me", (req, res) => {
    const user = getAuthUser(req) || db.prepare("SELECT * FROM users ORDER BY created_at ASC LIMIT 1").get();
    if (!user) {
      return res.status(401).json({ ok: false, error: "unauthorized", message: "Please sign in." });
    }

    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const scanCount = db.prepare("SELECT count(id) as total FROM scans WHERE user_id = ? AND created_at >= ?")
      .get(user.id, startOfDay.getTime())?.total || 0;

    const dailyLim = user.daily_limit || 100000;
    const remainingToday = Math.max(0, dailyLim - scanCount);

    const defRow = db.prepare("SELECT data FROM defaults WHERE user_id = ?").get(user.id);
    const defaults = defRow ? JSON.parse(defRow.data || "{}") : {};
    const setRow = db.prepare("SELECT data FROM app_settings WHERE user_id = ?").get(user.id);
    const savedSettings = setRow ? JSON.parse(setRow.data || "{}") : {};
    const sleepSeconds = Number(savedSettings.sleepSeconds ?? savedSettings.wafid_sleep_seconds ?? 30);
    const sleepQty = Number(savedSettings.sleepQty ?? savedSettings.wafid_sleep_qty ?? 3);

    res.json({
      ok: true,
      userId: user.id,
      email: user.email,
      fullName: user.full_name,
      status: "active",
      overallStatus: "approved",
      approvalStatus: user.approval_status || "approved",
      isAdmin: user.role === "admin",
      points: user.points || 100000,
      access: {
        approvalStatus: user.approval_status || "approved",
        isAdmin: user.role === "admin",
        points: user.points || 100000,
      },
      usage: {
        daily_limit: dailyLim,
        is_unlimited_daily: Boolean(user.is_unlimited),
        unlimited_daily: Boolean(user.is_unlimited),
        remaining_today: remainingToday,
        used_today: scanCount,
        plan_used_today: scanCount,
        used_week: scanCount,
        used_month: scanCount,
        points: user.points || 100000,
        has_plan: true,
        subscription_id: "sub_local_unlimited",
        starts_at: new Date(user.created_at).toISOString(),
      },
      settings: {
        wafid_sleep_seconds: sleepSeconds,
        wafid_sleep_qty: sleepQty,
        ...savedSettings,
      },
      wafid_sleep_seconds: sleepSeconds,
      wafid_sleep_qty: sleepQty,
      defaults,
    });
  });

  app.post("/api/public/ext/charge", (req, res) => {
    const user = getAuthUser(req) || db.prepare("SELECT * FROM users ORDER BY created_at ASC LIMIT 1").get();
    if (!user) {
      return res.status(401).json({ ok: false, error: "unauthorized" });
    }

    const { passport_number, full_name, count = 1 } = req.body || {};
    const scanId = `scn_${crypto.randomUUID().slice(0, 12)}`;

    db.prepare(`
      INSERT INTO scans (id, user_id, passport_number, full_name, count, charged_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      scanId,
      user.id,
      passport_number || "UNKNOWN",
      full_name || "Applicant",
      Number(count) || 1,
      "plan",
      Date.now()
    );

    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const scanCount = db.prepare("SELECT count(id) as total FROM scans WHERE user_id = ? AND created_at >= ?")
      .get(user.id, startOfDay.getTime())?.total || 1;

    const dailyLim = user.daily_limit || 100000;
    const remainingToday = Math.max(0, dailyLim - scanCount);

    res.json({
      ok: true,
      charged_by: "plan",
      daily_limit: dailyLim,
      remaining_today: remainingToday,
      used_today: scanCount,
      plan_used_today: scanCount,
      points: user.points || 100000,
      points_remaining: user.points || 100000,
    });
  });

  app.get("/api/public/ext/plans", (_req, res) => {
    res.json({
      ok: true,
      max_passport_uploads: 100,
    });
  });

  app.post("/api/public/ext/defaults", (req, res) => {
    const user = getAuthUser(req) || db.prepare("SELECT * FROM users ORDER BY created_at ASC LIMIT 1").get();
    if (!user) return res.status(401).json({ ok: false, error: "unauthorized" });

    const data = req.body?.data || {};
    db.prepare(`
      INSERT INTO defaults (user_id, data, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at
    `).run(user.id, JSON.stringify(data), Date.now());

    res.json({ ok: true, data: { ok: true } });
  });

  app.get("/api/public/ext/settings", (req, res) => {
    const user = getAuthUser(req) || db.prepare("SELECT * FROM users ORDER BY created_at ASC LIMIT 1").get();
    if (!user) return res.status(401).json({ ok: false, error: "unauthorized" });
    const row = db.prepare("SELECT data FROM app_settings WHERE user_id = ?").get(user.id);
    const settings = row ? JSON.parse(row.data || "{}") : {};
    res.json({ ok: true, settings });
  });

  app.post("/api/public/ext/settings", (req, res) => {
    const user = getAuthUser(req) || db.prepare("SELECT * FROM users ORDER BY created_at ASC LIMIT 1").get();
    if (!user) return res.status(401).json({ ok: false, error: "unauthorized" });

    const incoming = req.body?.settings || req.body?.data || req.body || {};
    const existingRow = db.prepare("SELECT data FROM app_settings WHERE user_id = ?").get(user.id);
    const prev = existingRow ? JSON.parse(existingRow.data || "{}") : {};
    const merged = { ...prev, ...incoming };

    db.prepare(`
      INSERT INTO app_settings (user_id, data, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at
    `).run(user.id, JSON.stringify(merged), Date.now());

    res.json({ ok: true, settings: merged });
  });

  app.post("/api/public/ext/record-user", (_req, res) => {
    res.json({ ok: true });
  });

  app.post("/api/public/ext/logout", (_req, res) => {
    res.json({ ok: true });
  });

  app.post("/api/public/ext/telegram", (req, res) => {
    const { paymentUrl, paymentUrls } = req.body || {};
    const urls = paymentUrls || (paymentUrl ? [paymentUrl] : []);
    const user = getAuthUser(req);
    const userId = user?.id || "anonymous";

    for (const u of urls) {
      if (u) {
        db.prepare("INSERT INTO payment_links (id, user_id, payment_url, candidate_name, created_at) VALUES (?, ?, ?, ?, ?)")
          .run(`pay_${crypto.randomUUID().slice(0, 8)}`, userId, u, "Applicant", Date.now());
      }
    }
    console.log(`[Notification] Recorded ${urls.length} payment link(s)`);
    res.json({ ok: true });
  });

  /* =========================================================
     3. WEB DASHBOARD / AUTH PORTAL PAGES
     ========================================================= */
  app.get("/settings", (_req, res) => {
    const adminUser = db.prepare("SELECT * FROM users WHERE email = ?").get("admin@passport.local")
      || db.prepare("SELECT * FROM users ORDER BY created_at ASC LIMIT 1").get();
    const row = adminUser
      ? db.prepare("SELECT data FROM app_settings WHERE user_id = ?").get(adminUser.id)
      : null;
    const savedSettings = row ? JSON.parse(row.data || "{}") : {};
    const session = adminUser ? generateSession(adminUser) : null;

    res.send(`
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8">
        <meta name="application-name" content="Passport Autofill">
        <title>Passport Autofill - Settings</title>
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #f8fafc; margin: 0; padding: 24px; }
          .container { max-width: 820px; margin: 0 auto; }
          .header { display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid #334155; padding-bottom: 16px; margin-bottom: 24px; }
          h1 { margin: 0; font-size: 22px; color: #38bdf8; }
          .nav { display: flex; gap: 10px; }
          .nav a { color: #cbd5e1; text-decoration: none; padding: 8px 14px; background: #1e293b; border: 1px solid #334155; border-radius: 8px; font-size: 13px; font-weight: 600; }
          .nav a:hover { background: #334155; color: #fff; }
          .card { background: #1e293b; border-radius: 10px; padding: 22px; margin-bottom: 20px; border: 1px solid #334155; }
          h2 { margin: 0 0 14px; font-size: 16px; color: #94a3b8; border-bottom: 1px solid #334155; padding-bottom: 8px; }
          .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
          label { display: block; font-size: 13px; color: #cbd5e1; margin-bottom: 6px; font-weight: 500; }
          input[type="text"], input[type="number"], textarea { width: 100%; box-sizing: border-box; background: #0f172a; border: 1px solid #334155; color: #f8fafc; border-radius: 6px; padding: 10px 12px; font-size: 14px; }
          input:focus, textarea:focus { outline: none; border-color: #38bdf8; }
          .toggle-row { display: flex; align-items: center; justify-content: space-between; padding: 10px 0; border-bottom: 1px solid #293548; }
          .toggle-row:last-child { border-bottom: none; }
          .btn { background: #0284c7; color: #fff; border: none; padding: 11px 22px; border-radius: 8px; font-size: 14px; font-weight: 600; cursor: pointer; }
          .btn:hover { background: #0369a1; }
          .status { margin-top: 12px; padding: 10px 14px; border-radius: 8px; font-size: 13px; display: none; }
          .status.ok { display: block; background: #064e3b; border: 1px solid #059669; color: #34d399; }
          .status.err { display: block; background: #7f1d1d; border: 1px solid #dc2626; color: #fca5a5; }
          .hint { font-size: 12px; color: #94a3b8; margin-top: 4px; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="header">
            <div>
              <h1>⚙️ Passport Autofill Settings</h1>
              <p style="margin:4px 0 0;color:#94a3b8;font-size:13px;">Synced with Backend Server &amp; Chrome Extension</p>
            </div>
            <div class="nav">
              <a href="/">← Dashboard</a>
              <a href="/guide">📘 Guide</a>
            </div>
          </div>

          <form id="settings-form">
            <div class="card">
              <h2>Extension &amp; Wafid Automation</h2>
              <div class="toggle-row">
                <div>
                  <strong>Floating Widget on Supported Websites</strong>
                  <div class="hint">Show quick autofill floating button on Wafid and custom sites</div>
                </div>
                <input type="checkbox" id="floatingWidgetEnabled" checked>
              </div>
              <div class="grid" style="margin-top:16px;">
                <div>
                  <label for="sleepSeconds">Wafid Sleep Seconds</label>
                  <input type="number" id="sleepSeconds" min="0" max="600" value="${Number(savedSettings.sleepSeconds ?? 30)}">
                </div>
                <div>
                  <label for="sleepQty">Wafid Sleep Quantity</label>
                  <input type="number" id="sleepQty" min="1" max="100" value="${Number(savedSettings.sleepQty ?? 3)}">
                </div>
              </div>
            </div>

            <div class="card">
              <h2>Supported Custom Websites</h2>
              <label for="customSites">Custom Domains (one per line or comma-separated)</label>
              <textarea id="customSites" rows="3" placeholder="example.com&#10;portal.example.org"></textarea>
              <div class="hint">Wafid (wafid.com) is always enabled automatically.</div>
            </div>

            <div class="card">
              <h2>Auto-Pay Settings (Optional)</h2>
              <div class="toggle-row">
                <div>
                  <strong>Enable Auto-Pay Fill</strong>
                  <div class="hint">Automatically fill card details on supported payment pages</div>
                </div>
                <input type="checkbox" id="autopayEnabled">
              </div>
              <div class="toggle-row">
                <div>
                  <strong>Auto-Submit Payment Form</strong>
                  <div class="hint">Submit automatically after filling card fields</div>
                </div>
                <input type="checkbox" id="autoSubmit">
              </div>
              <div class="grid" style="margin-top:14px;">
                <div>
                  <label for="cardHolder">Cardholder Name</label>
                  <input type="text" id="cardHolder" placeholder="NAME ON CARD">
                </div>
                <div>
                  <label for="cardNumber">Card Number</label>
                  <input type="text" id="cardNumber" placeholder="•••• •••• •••• ••••">
                </div>
                <div>
                  <label for="expiryMonth">Expiry Month (MM)</label>
                  <input type="text" id="expiryMonth" placeholder="08">
                </div>
                <div>
                  <label for="expiryYear">Expiry Year (YY or YYYY)</label>
                  <input type="text" id="expiryYear" placeholder="28">
                </div>
              </div>
            </div>

            <div style="display:flex;align-items:center;gap:14px;">
              <button type="submit" class="btn">💾 Save Settings</button>
              <span id="ext-badge" style="font-size:13px;color:#94a3b8;">Checking extension connection...</span>
            </div>
            <div id="status-msg" class="status"></div>
          </form>
        </div>

        <script>
          const initialSaved = ${JSON.stringify(savedSettings)};
          const localSession = ${JSON.stringify(session)};
          let currentExtSettings = {};

          function populateForm(s) {
            if (!s) return;
            if (s.floatingWidgetEnabled !== undefined) document.getElementById("floatingWidgetEnabled").checked = Boolean(s.floatingWidgetEnabled);
            if (s.sleepSeconds !== undefined) document.getElementById("sleepSeconds").value = Number(s.sleepSeconds);
            if (s.sleepQty !== undefined) document.getElementById("sleepQty").value = Number(s.sleepQty);
            if (Array.isArray(s.userAddedCustomSites)) document.getElementById("customSites").value = s.userAddedCustomSites.join("\\n");
            if (s.enabled !== undefined) document.getElementById("autopayEnabled").checked = Boolean(s.enabled);
            if (s.autoSubmit !== undefined) document.getElementById("autoSubmit").checked = Boolean(s.autoSubmit);
            if (s.cardHolder) document.getElementById("cardHolder").value = s.cardHolder;
            if (s.cardNumber) document.getElementById("cardNumber").value = s.cardNumber;
            if (s.expiryMonth) document.getElementById("expiryMonth").value = s.expiryMonth;
            if (s.expiryYear) document.getElementById("expiryYear").value = s.expiryYear;
          }

          populateForm(initialSaved);

          window.addEventListener("message", (e) => {
            if (!e.data) return;
            if (e.data.type === "PF_EXT_PONG") {
              document.getElementById("ext-badge").textContent = "🟢 Connected to Passport Autofill extension";
              document.getElementById("ext-badge").style.color = "#34d399";
              if (e.data.autopaySettings) {
                currentExtSettings = e.data.autopaySettings;
                populateForm({ ...initialSaved, ...currentExtSettings });
              }
            }
          });

          if (localSession) {
            window.postMessage({ type: "PF_AUTH_SESSION_SYNC", session: localSession }, "*");
          }
          window.postMessage({ type: "PF_EXT_PING" }, "*");

          document.getElementById("settings-form").addEventListener("submit", async (ev) => {
            ev.preventDefault();
            const statusEl = document.getElementById("status-msg");
            const customSites = document.getElementById("customSites").value
              .split(/[\\n,]+/)
              .map((s) => s.trim().toLowerCase())
              .filter(Boolean);

            const settingsPayload = {
              ...currentExtSettings,
              floatingWidgetEnabled: document.getElementById("floatingWidgetEnabled").checked,
              sleepSeconds: Math.max(0, Number(document.getElementById("sleepSeconds").value) || 0),
              sleepQty: Math.max(1, Number(document.getElementById("sleepQty").value) || 1),
              userAddedCustomSites: customSites,
              enabled: document.getElementById("autopayEnabled").checked,
              autoSubmit: document.getElementById("autoSubmit").checked,
              cardHolder: document.getElementById("cardHolder").value.trim(),
              cardNumber: document.getElementById("cardNumber").value.trim(),
              expiryMonth: document.getElementById("expiryMonth").value.trim(),
              expiryYear: document.getElementById("expiryYear").value.trim(),
            };

            try {
              window.postMessage({ type: "PF_SET_AUTOPAY_SETTINGS", settings: settingsPayload }, "*");
              const resp = await fetch("/api/public/ext/settings", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ settings: settingsPayload }),
              });
              if (!resp.ok) throw new Error("Server returned " + resp.status);
              statusEl.className = "status ok";
              statusEl.textContent = "✅ Settings saved and synced with extension & database.";
            } catch (err) {
              statusEl.className = "status err";
              statusEl.textContent = "❌ Failed to save settings: " + err.message;
            }
          });
        </script>
      </body>
      </html>
    `);
  });

  app.get(["/guide", "/extension-guide"], (_req, res) => {
    res.send(`
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8">
        <meta name="application-name" content="Passport Autofill">
        <title>Passport Autofill - Guide</title>
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #f8fafc; margin: 0; padding: 24px; }
          .container { max-width: 780px; margin: 0 auto; }
          .card { background: #1e293b; border-radius: 10px; padding: 22px; margin-bottom: 18px; border: 1px solid #334155; }
          h1 { color: #38bdf8; margin-top: 0; }
          h2 { color: #94a3b8; font-size: 16px; margin-top: 0; }
          li { margin-bottom: 8px; line-height: 1.5; color: #cbd5e1; }
          a.btn { display: inline-block; padding: 9px 16px; background: #0284c7; color: #fff; border-radius: 8px; text-decoration: none; font-weight: 600; font-size: 13px; }
          code { background: #09101d; padding: 2px 6px; border-radius: 4px; color: #a5f3fc; }
        </style>
      </head>
      <body>
        <div class="container">
          <h1>📘 Passport Autofill Quick Guide</h1>
          <div class="card">
            <h2>Chrome Extension</h2>
            <ol>
              <li>Open the Passport Autofill sidepanel in Chrome.</li>
              <li>Upload one or more passport images, or click <strong>Scan This Page</strong> on a target form.</li>
              <li>Visit <a href="/settings" style="color:#38bdf8;">/settings</a> to configure Wafid sleep timers and custom domains.</li>
            </ol>
          </div>
          <div class="card">
            <h2>Telegram Pro OCR Bot</h2>
            <ol>
              <li>Run <code>npm start</code> (or deploy to SnapDeploy with <code>TELEGRAM_BOT_TOKEN</code>).</li>
              <li>Send 1 or up to 10+ passport photos at once to the bot.</li>
              <li>Results return cleanly with auto-generated <code>09</code> numbers, plus an <strong>Export Excel (.xlsx)</strong> button (or <code>/excel</code>).</li>
            </ol>
          </div>
          <a href="/" class="btn">← Back to Dashboard</a>
          <a href="/settings" class="btn" style="background:#334155;margin-left:8px;">⚙️ Settings</a>
        </div>
      </body>
      </html>
    `);
  });

  app.get(["/admin", "/pricing", "/success", "/contact", "/privacy", "/terms"], (_req, res) => {
    res.redirect("/");
  });

  app.get(["/auth", "/dashboard", "/login"], (_req, res) => {
    const adminUser = db.prepare("SELECT * FROM users WHERE email = ?").get("admin@passport.local")
      || db.prepare("SELECT * FROM users LIMIT 1").get();
    const session = generateSession(adminUser);
    const sessionJson = JSON.stringify(session);

    res.send(`
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8">
        <title>Passport Autofill Portal - Connected</title>
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #f8fafc; margin: 0; padding: 40px 20px; display: flex; justify-content: center; align-items: center; min-height: 80vh; }
          .card { background: #1e293b; border-radius: 12px; padding: 32px; max-width: 480px; width: 100%; text-align: center; border: 1px solid #334155; box-shadow: 0 10px 25px -5px rgba(0,0,0,0.3); }
          .icon { font-size: 48px; margin-bottom: 16px; }
          h1 { margin: 0 0 8px; font-size: 22px; color: #38bdf8; }
          p { color: #94a3b8; font-size: 14px; line-height: 1.5; margin: 0 0 24px; }
          .btn { background: #0284c7; color: white; border: none; padding: 12px 24px; font-size: 15px; font-weight: 600; border-radius: 8px; cursor: pointer; text-decoration: none; display: inline-block; transition: background 0.2s; }
          .btn:hover { background: #0369a1; }
          .status-box { background: #064e3b; border: 1px solid #059669; color: #34d399; padding: 12px; border-radius: 8px; font-size: 14px; margin-top: 20px; }
        </style>
      </head>
      <body>
        <div class="card">
          <div class="icon">✅</div>
          <h1>Account Connected</h1>
          <p>Your account <strong>${escapeHtml(adminUser.email)}</strong> is authenticated with unlimited scan quota.</p>
          <div class="status-box" id="status-box">
            Syncing session with Passport Autofill extension...
          </div>
          <div style="margin-top:24px;">
            <a href="/" class="btn">Go to Dashboard</a>
          </div>
        </div>

        <script>
          const session = ${sessionJson};
          try {
            localStorage.setItem("sb-local-auth-token", JSON.stringify(session));
            localStorage.setItem("sb-" + session.user.id + "-auth-token", JSON.stringify(session));
          } catch(e) {}

          window.postMessage({ type: "PF_AUTH_SESSION_SYNC", session: session }, "*");

          setTimeout(() => {
            const el = document.getElementById("status-box");
            if (el) el.innerHTML = "✓ Ready! You can now switch back to the extension sidepanel.";
          }, 800);
        </script>
      </body>
      </html>
    `);
  });

  app.get("/", (req, res) => {
    const origin = getRequestOrigin(req, PORT);
    const botStatus = typeof app.locals.getBotStatus === "function"
      ? app.locals.getBotStatus()
      : { configured: false, mode: "disabled", running: false };

    const botBadgeText = botStatus.configured
      ? (botStatus.mode === "webhook" ? "🤖 Bot: Webhook" : "🤖 Bot: Polling")
      : "🤖 Bot: Token Missing";
    const botBadgeStyle = botStatus.configured
      ? "background:#065f46;color:#34d399;"
      : "background:#92400e;color:#fcd34d;";

    const users = db.prepare("SELECT id, email, full_name, approval_status, points, daily_limit, is_unlimited, created_at FROM users").all();
    const recentScans = db.prepare("SELECT * FROM scans ORDER BY created_at DESC LIMIT 15").all();
    const recentLinks = db.prepare("SELECT * FROM payment_links ORDER BY created_at DESC LIMIT 10").all();

    const userRows = users.map((u) => `
      <tr>
        <td>${escapeHtml(u.email)}</td>
        <td>${escapeHtml(u.full_name || "")}</td>
        <td><span class="badge ${u.approval_status === "approved" ? "green" : "orange"}">${escapeHtml(u.approval_status)}</span></td>
        <td>${u.is_unlimited ? "Unlimited (∞)" : escapeHtml(u.daily_limit)}</td>
        <td>${new Date(u.created_at).toLocaleDateString()}</td>
      </tr>
    `).join("");

    const scanRows = recentScans.map((s) => `
      <tr>
        <td>${escapeHtml(s.passport_number)}</td>
        <td>${escapeHtml(s.full_name)}</td>
        <td>${escapeHtml(s.count)}</td>
        <td>${new Date(s.created_at).toLocaleTimeString()}</td>
      </tr>
    `).join("") || '<tr><td colspan="4" style="text-align:center;color:#666;">No scans recorded yet</td></tr>';

    const linkRows = recentLinks.map((l) => `
      <tr>
        <td><a href="${escapeHtml(l.payment_url)}" target="_blank" rel="noopener noreferrer" style="color:#38bdf8;">${escapeHtml(String(l.payment_url).slice(0, 45))}...</a></td>
        <td>${new Date(l.created_at).toLocaleTimeString()}</td>
      </tr>
    `).join("") || '<tr><td colspan="2" style="text-align:center;color:#666;">No payment links captured yet</td></tr>';

    res.send(`
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8">
        <title>Passport Autofill - Backend Dashboard</title>
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #f8fafc; margin: 0; padding: 24px; }
          .container { max-width: 960px; margin: 0 auto; }
          .header { display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid #334155; padding-bottom: 16px; margin-bottom: 24px; gap: 12px; flex-wrap: wrap; }
          h1 { margin: 0; font-size: 24px; color: #38bdf8; }
          .card { background: #1e293b; border-radius: 8px; padding: 20px; margin-bottom: 24px; border: 1px solid #334155; }
          h2 { margin-top: 0; font-size: 18px; color: #94a3b8; border-bottom: 1px solid #334155; padding-bottom: 8px; }
          table { width: 100%; border-collapse: collapse; text-align: left; font-size: 14px; }
          th, td { padding: 10px 12px; border-bottom: 1px solid #334155; }
          th { color: #94a3b8; font-weight: 600; }
          .badge { padding: 4px 8px; border-radius: 4px; font-size: 12px; font-weight: 600; }
          .green { background: #065f46; color: #34d399; }
          .orange { background: #92400e; color: #fcd34d; }
          .info-pill { background: #0369a1; color: #e0f2fe; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; }
          .api-guide { background: #09101d; border-radius: 6px; padding: 12px 16px; font-family: monospace; font-size: 13px; color: #a5f3fc; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="header">
            <div>
              <h1>🛂 Passport Autofill Backend</h1>
              <p style="margin:4px 0 0;color:#94a3b8;">Server running at <strong>${escapeHtml(origin)}</strong></p>
            </div>
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
              <a href="/settings" style="background:#334155;color:#f8fafc;padding:6px 14px;border-radius:999px;font-size:13px;font-weight:600;text-decoration:none;">⚙️ Settings</a>
              <a href="/guide" style="background:#334155;color:#f8fafc;padding:6px 14px;border-radius:999px;font-size:13px;font-weight:600;text-decoration:none;">📘 Guide</a>
              <span class="info-pill" style="${botBadgeStyle}">${escapeHtml(botBadgeText)}</span>
              <span class="info-pill">● System Online</span>
            </div>
          </div>

          <div class="card">
            <h2>Quick Connection Setup</h2>
            <p style="color:#cbd5e1;font-size:14px;line-height:1.6;">
              To connect your Passport Autofill Chrome Extension to this server, open <code>js/config.js</code> in the extension folder and set:
            </p>
            <div class="api-guide">
              var CONFIG = globalThis.CONFIG || {<br>
              &nbsp;&nbsp;API_BASE: "${escapeHtml(origin)}",<br>
              &nbsp;&nbsp;SUPABASE_URL: "${escapeHtml(origin)}",<br>
              &nbsp;&nbsp;SUPABASE_KEY: "local-dev-key"<br>
              };
            </div>
            <p style="color:#94a3b8;font-size:13px;margin-top:12px;">
              Default Login Credentials: <code>admin@passport.local</code> / <code>admin123</code> (or sign in with any email).
            </p>
          </div>

          <div class="card">
            <h2>Active Accounts &amp; Quotas</h2>
            <table>
              <thead>
                <tr>
                  <th>Email</th>
                  <th>Full Name</th>
                  <th>Status</th>
                  <th>Daily Limit</th>
                  <th>Created</th>
                </tr>
              </thead>
              <tbody>
                ${userRows}
              </tbody>
            </table>
          </div>

          <div style="display:grid;grid-template-columns:1fr 1fr;gap:20px;">
            <div class="card">
              <h2>Recent Scans</h2>
              <table>
                <thead>
                  <tr><th>Passport</th><th>Name</th><th>Qty</th><th>Time</th></tr>
                </thead>
                <tbody>${scanRows}</tbody>
              </table>
            </div>

            <div class="card">
              <h2>Captured Payment Links</h2>
              <table>
                <thead>
                  <tr><th>URL</th><th>Time</th></tr>
                </thead>
                <tbody>${linkRows}</tbody>
              </table>
            </div>
          </div>
        </div>
      </body>
      </html>
    `);
  });

  function closeServerDb() {
    try {
      db.close();
    } catch (_err) {}
  }

  return { app, db, PORT, HOST, closeServerDb };
}

function startServer(options = {}) {
  const { app, db, PORT, HOST, closeServerDb } = createServerApp(options);

  if (typeof options.beforeListen === "function") {
    options.beforeListen(app);
  }

  const server = app.listen(PORT, HOST, () => {
    console.log(`====================================================`);
    console.log(`Passport Autofill Backend running on http://${HOST}:${PORT}`);
    console.log(`Health check: http://${HOST}:${PORT}/health`);
    console.log(`====================================================`);
  });

  return { app, db, server, PORT, HOST, closeServerDb };
}

if (require.main === module) {
  const { server, closeServerDb } = startServer();
  const shutdown = () => {
    server.close(() => {
      closeServerDb();
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

module.exports = {
  createServerApp,
  startServer,
};
