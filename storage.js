const crypto = require("crypto");
const { DatabaseSync } = require("node:sqlite");
const ExcelJS = require("exceljs");
const { resolveDbPath } = require("./dbPath");

let dbInstance = null;

function getDb() {
  if (dbInstance) return dbInstance;
  const db = new DatabaseSync(resolveDbPath());
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");

  // Ensure existing server.js tables + bot_scans table exist safely
  db.exec(`
    CREATE TABLE IF NOT EXISTS scans (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      passport_number TEXT,
      full_name TEXT,
      count INTEGER DEFAULT 1,
      charged_by TEXT DEFAULT 'plan',
      created_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS bot_scans (
      id TEXT PRIMARY KEY,
      chat_id TEXT,
      image_hash TEXT,
      passport_number TEXT,
      full_name TEXT,
      gender TEXT,
      date_of_birth TEXT,
      phone TEXT,
      expiry_date TEXT,
      mrz_verified INTEGER DEFAULT 0,
      source TEXT DEFAULT 'local_ocr',
      created_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_bot_scans_hash ON bot_scans(image_hash);
    CREATE INDEX IF NOT EXISTS idx_bot_scans_chat ON bot_scans(chat_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_bot_scans_pass ON bot_scans(passport_number, created_at);
  `);

  dbInstance = db;
  return db;
}

function hashImageBuffer(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

/**
 * Look up an already-verified scan for an exact identical image buffer
 */
function findCachedByHash(imageHash) {
  if (!imageHash) return null;
  try {
    const db = getDb();
    const row = db
      .prepare(
        `SELECT full_name, passport_number, gender, date_of_birth, expiry_date, mrz_verified, source
         FROM bot_scans
         WHERE image_hash = ? AND mrz_verified = 1
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(imageHash);
    return row || null;
  } catch (err) {
    console.warn("[Storage] Cache lookup note:", err.message);
    return null;
  }
}

/**
 * Check if the same passport number was already scanned in the last 24 hours
 */
function wasPassportScannedRecently(passportNumber, windowMs = 24 * 60 * 60 * 1000) {
  if (!passportNumber) return false;
  try {
    const db = getDb();
    const cutoff = Date.now() - windowMs;
    const row = db
      .prepare(
        `SELECT id FROM bot_scans WHERE passport_number = ? AND created_at >= ? LIMIT 1`
      )
      .get(passportNumber, cutoff);
    return Boolean(row);
  } catch (_err) {
    return false;
  }
}

/**
 * Persist a completed bot scan to both bot_scans and the shared server.js scans table
 */
function saveBotScan({ chatId, imageHash, parsed, source = "local_ocr" }) {
  if (!parsed || !parsed.isComplete) return null;
  try {
    const db = getDb();
    const now = Date.now();
    const id = `tg_${crypto.randomUUID().slice(0, 12)}`;

    db.prepare(
      `INSERT INTO bot_scans (id, chat_id, image_hash, passport_number, full_name, gender, date_of_birth, phone, expiry_date, mrz_verified, source, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      String(chatId),
      imageHash || "",
      parsed.passport_number,
      parsed.full_name,
      parsed.gender,
      parsed.date_of_birth,
      parsed.phone,
      parsed.expiry_date || "",
      parsed.mrz_verified ? 1 : 0,
      source,
      now
    );

    // Also sync to shared scans table so http://localhost:4000 dashboard shows Telegram scans
    db.prepare(
      `INSERT INTO scans (id, user_id, passport_number, full_name, count, charged_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      `telegram_${chatId}`,
      parsed.passport_number,
      parsed.full_name,
      1,
      "telegram_bot",
      now
    );

    return id;
  } catch (err) {
    console.warn("[Storage] Failed saving scan:", err.message);
    return null;
  }
}

/**
 * Retrieve recent completed scans for a chat (used for /excel export)
 */
function getRecentChatScans(chatId, limit = 50) {
  try {
    const db = getDb();
    return db
      .prepare(
        `SELECT full_name, passport_number, gender, date_of_birth, phone, expiry_date, mrz_verified, source, created_at
         FROM bot_scans
         WHERE chat_id = ?
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(String(chatId), limit)
      .reverse();
  } catch (err) {
    console.warn("[Storage] Failed reading recent scans:", err.message);
    return [];
  }
}

/**
 * Build a styled .xlsx Excel Buffer from parsed passport records
 */
async function exportBatchToExcelBuffer(records) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Passport OCR Bot";
  workbook.created = new Date();

  const sheet = workbook.addWorksheet("Passports");
  sheet.columns = [
    { header: "#", key: "no", width: 6 },
    { header: "Full Name", key: "full_name", width: 32 },
    { header: "Passport No", key: "passport_number", width: 16 },
    { header: "Gender", key: "gender", width: 10 },
    { header: "Date of Birth", key: "date_of_birth", width: 15 },
    { header: "Phone", key: "phone", width: 15 },
    { header: "Expiry Date", key: "expiry_date", width: 15 },
    { header: "Verified", key: "verified", width: 12 },
  ];

  // Style header row
  const headerRow = sheet.getRow(1);
  headerRow.font = { bold: true, color: { argb: "FFFFFFFF" } };
  headerRow.fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: "FF0284C7" },
  };
  headerRow.alignment = { vertical: "middle", horizontal: "center" };

  records.forEach((rec, idx) => {
    sheet.addRow({
      no: idx + 1,
      full_name: rec.full_name || "",
      passport_number: rec.passport_number || "",
      gender: rec.gender || "",
      date_of_birth: rec.date_of_birth || "",
      phone: rec.phone || "",
      expiry_date: rec.expiry_date || "",
      verified: rec.mrz_verified ? "YES" : "CHECK",
    });
  });

  const arrayBuffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}

function closeDb() {
  if (dbInstance) {
    try {
      dbInstance.close();
    } catch (_err) {}
    dbInstance = null;
  }
}

module.exports = {
  getDb,
  hashImageBuffer,
  findCachedByHash,
  wasPassportScannedRecently,
  saveBotScan,
  getRecentChatScans,
  exportBatchToExcelBuffer,
  closeDb,
};
