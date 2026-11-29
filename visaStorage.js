const crypto = require("crypto");
const { DatabaseSync } = require("node:sqlite");
const ExcelJS = require("exceljs");
const { resolveDbPath } = require("./dbPath");

let visaDbInstance = null;

function getVisaDb() {
  if (visaDbInstance) return visaDbInstance;
  const db = new DatabaseSync(resolveDbPath());
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS visa_pending_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id TEXT NOT NULL,
      file_id TEXT NOT NULL,
      file_name TEXT NOT NULL,
      message_id INTEGER,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_visa_queue_chat ON visa_pending_queue(chat_id, created_at, id);

    CREATE TABLE IF NOT EXISTS visa_scans (
      id TEXT PRIMARY KEY,
      chat_id TEXT,
      page_hash TEXT,
      full_name TEXT,
      passport_number TEXT,
      ref_number TEXT,
      source TEXT DEFAULT 'pdf_text',
      created_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_visa_scans_hash ON visa_scans(page_hash);
    CREATE INDEX IF NOT EXISTS idx_visa_scans_chat ON visa_scans(chat_id, created_at);
  `);

  visaDbInstance = db;
  return db;
}

function hashVisaBuffer(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function enqueueVisaPdf({ chatId, fileId, fileName, messageId }) {
  const db = getVisaDb();
  const now = Date.now();
  db.prepare(`
    INSERT INTO visa_pending_queue (chat_id, file_id, file_name, message_id, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(String(chatId), String(fileId), String(fileName || "visa.pdf"), messageId ?? null, now);
  return getPendingVisaPdfs(chatId);
}

function getPendingVisaPdfs(chatId) {
  const db = getVisaDb();
  return db.prepare(`
    SELECT id, chat_id, file_id, file_name, message_id, created_at
    FROM visa_pending_queue
    WHERE chat_id = ?
    ORDER BY created_at ASC, id ASC
  `).all(String(chatId));
}

function removePendingVisaIds(chatId, ids) {
  if (!Array.isArray(ids) || ids.length === 0) return 0;
  const db = getVisaDb();
  const placeholders = ids.map(() => "?").join(", ");
  const info = db
    .prepare(`DELETE FROM visa_pending_queue WHERE chat_id = ? AND id IN (${placeholders})`)
    .run(String(chatId), ...ids);
  return Number(info.changes || 0);
}

function clearPendingVisaPdfs(chatId) {
  const db = getVisaDb();
  const info = db.prepare("DELETE FROM visa_pending_queue WHERE chat_id = ?").run(String(chatId));
  return Number(info.changes || 0);
}

function findCachedVisaByHash(pageHash) {
  if (!pageHash) return null;
  try {
    const db = getVisaDb();
    const row = db.prepare(`
      SELECT full_name, passport_number, ref_number, source
      FROM visa_scans
      WHERE page_hash = ?
        AND COALESCE(full_name, '') <> ''
        AND COALESCE(passport_number, '') <> ''
        AND COALESCE(ref_number, '') <> ''
      ORDER BY created_at DESC LIMIT 1
    `).get(pageHash);
    return row || null;
  } catch (err) {
    console.warn("[VisaStorage] Cache lookup note:", err.message);
    return null;
  }
}

function saveVisaScan({ chatId, pageHash, parsed, source = "pdf_text" }) {
  if (!parsed || !parsed.isComplete) return null;
  try {
    const db = getVisaDb();
    const id = `visa_${crypto.randomUUID().slice(0, 12)}`;
    const now = Date.now();
    db.prepare(`
      INSERT INTO visa_scans (id, chat_id, page_hash, full_name, passport_number, ref_number, source, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      String(chatId),
      pageHash || "",
      parsed.full_name,
      parsed.passport_number,
      parsed.ref_number,
      source,
      now
    );
    return id;
  } catch (err) {
    console.warn("[VisaStorage] Failed saving scan:", err.message);
    return null;
  }
}

function getRecentVisaScans(chatId, limit = 100) {
  try {
    const db = getVisaDb();
    return db.prepare(`
      SELECT full_name, passport_number, ref_number, source, created_at
      FROM visa_scans
      WHERE chat_id = ?
      ORDER BY created_at DESC
      LIMIT ?
    `).all(String(chatId), limit).reverse();
  } catch (err) {
    console.warn("[VisaStorage] Failed reading recent scans:", err.message);
    return [];
  }
}

/**
 * Build a styled .xlsx Excel Buffer containing #, Name, Passport No., and Ref. No.
 */
async function exportVisaBatchToExcelBuffer(records) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Visa OCR Bot";
  workbook.created = new Date();

  const sheet = workbook.addWorksheet("Visas");
  sheet.columns = [
    { header: "#", key: "no", width: 6 },
    { header: "Name", key: "full_name", width: 34 },
    { header: "Passport No.", key: "passport_number", width: 18 },
    { header: "Ref. No.", key: "ref_number", width: 18 },
  ];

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
      ref_number: rec.ref_number || "",
    });
  });

  const arrayBuffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}

function csvEscape(val) {
  const s = String(val ?? "");
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/**
 * Build a UTF-8 BOM CSV Buffer containing #, Name, Passport No., and Ref. No.
 */
function exportVisaBatchToCsvBuffer(records) {
  const lines = ["#,Name,Passport No.,Ref. No."];
  records.forEach((rec, idx) => {
    lines.push([
      idx + 1,
      csvEscape(rec.full_name || ""),
      csvEscape(rec.passport_number || ""),
      csvEscape(rec.ref_number || ""),
    ].join(","));
  });
  return Buffer.from("\uFEFF" + lines.join("\r\n") + "\r\n", "utf8");
}

function closeVisaDb() {
  if (visaDbInstance) {
    try {
      visaDbInstance.close();
    } catch (_err) {}
    visaDbInstance = null;
  }
}

module.exports = {
  getVisaDb,
  hashVisaBuffer,
  enqueueVisaPdf,
  getPendingVisaPdfs,
  removePendingVisaIds,
  clearPendingVisaPdfs,
  findCachedVisaByHash,
  saveVisaScan,
  getRecentVisaScans,
  exportVisaBatchToExcelBuffer,
  exportVisaBatchToCsvBuffer,
  closeVisaDb,
};
