require("dotenv").config({ path: require("path").resolve(__dirname, "../.env") });
const crypto = require("crypto");
const { Bot, InlineKeyboardBuilder, InputFile } = require("node-telegram-bot-api");
const { run } = require("node-telegram-bot-api/node");
const { warmUpPool, getPoolStats, terminateWorker } = require("./ocrService");
const {
  extractPassportFromImage,
  formatPassportResponse,
  generateEthiopianPhone,
  evaluateExpiryWarning,
} = require("./passportParser");
const {
  hashImageBuffer,
  findCachedByHash,
  wasPassportScannedRecently,
  saveBotScan,
  getRecentChatScans,
  exportBatchToExcelBuffer,
  closeDb,
} = require("./storage");
const { isAiRescueEnabled } = require("./aiRescue");
const PassportQueue = require("./queue");

/**
 * Render an ASCII/Unicode progress bar for Telegram messages
 */
function renderProgressBar(completed, total, width = 10) {
  const safeTotal = Math.max(1, total);
  const ratio = Math.min(1, Math.max(0, completed / safeTotal));
  const filled = Math.round(ratio * width);
  const empty = Math.max(0, width - filled);
  const percent = Math.round(ratio * 100);
  return `[${"█".repeat(filled)}${"░".repeat(empty)}] ${percent}% (${completed}/${total})`;
}

/**
 * Format live progress status text with optional batch warnings
 */
function formatProgressText(completed, total, stats = null) {
  const bar = renderProgressBar(completed, total);
  const noun = total === 1 ? "passport" : "passports";

  if (stats && completed >= total) {
    let header =
      stats.failedCount > 0
        ? `✅ Finished ${total} ${noun}! (${stats.successCount} ok, ${stats.failedCount} failed)`
        : `✅ Finished ${total} ${noun}!`;

    const lines = [header, "", bar];
    if (Array.isArray(stats.alerts) && stats.alerts.length > 0) {
      lines.push("", ...stats.alerts.slice(0, 8));
    }
    return lines.join("\n");
  }

  return `⏳ Processing ${total} ${noun}...\n\n${bar}`;
}

const WELCOME_MESSAGE =
`👋 Welcome to Pro Passport OCR Bot!

Send me 1 passport photo or multiple photos at once (e.g. 10 passports).

✨ Features:
• Offline OCR-B + Computer Vision MRZ/VIZ engine
• Live progress bar during batch processing
• Delivers all results in order (1, 2, 3...) once every photo finishes
• Export batches to Excel (.xlsx) via button or /excel

MESKELE ANTE ALBSO
E00698815
F
19/03/1987
0939770498

📸 Send or forward passport photos to begin!`;

function createBotApp(token) {
  const bot = new Bot(token);
  // Keep recent completed batches in memory for instant Excel export buttons (LRU capped at 50)
  const batchRecordsMap = new Map();

  function rememberBatch(batchId, records) {
    batchRecordsMap.set(batchId, records);
    if (batchRecordsMap.size > 50) {
      const oldestKey = batchRecordsMap.keys().next().value;
      batchRecordsMap.delete(oldestKey);
    }
  }

  async function sendExcelToChat(chatId, records, label = "passports") {
    if (!records || records.length === 0) {
      await bot.api.sendMessage({
        chat_id: chatId,
        text: "⚠️ No completed passport records found to export yet.",
      });
      return;
    }
    const xlsxBuffer = await exportBatchToExcelBuffer(records);
    const stamp = new Date().toISOString().slice(0, 10);
    const file = new InputFile(xlsxBuffer, {
      filename: `${label}_${stamp}.xlsx`,
      contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    await bot.api.sendDocument({
      chat_id: chatId,
      document: file,
      caption: `📊 Exported ${records.length} passport(s) to Excel.`,
    });
  }

  /**
   * Process an entire batch in parallel using the dual-model OCR pool + Pro CV + SQLite cache,
   * update a live progress bar, and send all results only after all photos complete.
   */
  async function processPassportBatch(items) {
    if (!items || items.length === 0) return;

    const total = items.length;
    const chatId = items[0].chatId;
    const startTime = Date.now();
    const batchId = crypto.randomUUID().slice(0, 8);

    let progressMsg = null;
    try {
      progressMsg = await bot.api.sendMessage({
        chat_id: chatId,
        text: formatProgressText(0, total),
      });
    } catch (err) {
      console.warn(`[Bot] Could not send progress message to ${chatId}:`, err.message);
    }

    let lastEditAt = Date.now();
    let lastText = progressMsg ? formatProgressText(0, total) : "";
    let pendingTimer = null;
    let latestCompleted = 0;

    async function editProgress(text, replyMarkup = undefined) {
      if (!progressMsg || !progressMsg.message_id) return;
      if (text === lastText && !replyMarkup) return;
      lastText = text;
      lastEditAt = Date.now();
      try {
        await bot.api.editMessageText({
          chat_id: chatId,
          message_id: progressMsg.message_id,
          text,
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        });
      } catch (_err) {}
    }

    function scheduleProgressUpdate(completedCount) {
      latestCompleted = completedCount;
      if (!progressMsg) return;

      const elapsed = Date.now() - lastEditAt;
      if (elapsed >= 650) {
        if (pendingTimer) {
          clearTimeout(pendingTimer);
          pendingTimer = null;
        }
        editProgress(formatProgressText(latestCompleted, total));
      } else if (!pendingTimer) {
        pendingTimer = setTimeout(() => {
          pendingTimer = null;
          if (latestCompleted < total) {
            editProgress(formatProgressText(latestCompleted, total));
          }
        }, 650 - elapsed);
      }
    }

    let completed = 0;
    const results = new Array(total);

    await Promise.all(
      items.map(async (item, idx) => {
        try {
          const fileInfo = await bot.api.getFile({ file_id: item.fileId });
          if (!fileInfo || !fileInfo.file_path) {
            throw new Error("Unable to retrieve file path from Telegram API.");
          }

          const fileUrl = `https://api.telegram.org/file/bot${token}/${fileInfo.file_path}`;
          const response = await fetch(fileUrl);
          if (!response.ok) {
            throw new Error(`Failed to download image from Telegram: ${response.statusText}`);
          }

          const imageBuffer = Buffer.from(await response.arrayBuffer());
          const imageHash = hashImageBuffer(imageBuffer);

          // Check SQLite SHA-256 cache for identical re-uploads
          const cached = findCachedByHash(imageHash);
          let parsed;
          if (cached) {
            const expIso = cached.expiry_date && /^\d{2}\/\d{2}\/\d{4}$/.test(cached.expiry_date)
              ? cached.expiry_date.split("/").reverse().join("-")
              : "";
            const expWarn = evaluateExpiryWarning(expIso);
            parsed = {
              full_name: cached.full_name,
              passport_number: cached.passport_number,
              gender: cached.gender,
              date_of_birth: cached.date_of_birth,
              expiry_date: cached.expiry_date || "",
              isExpired: expWarn.isExpired,
              expiresSoon: expWarn.expiresSoon,
              mrz_verified: Boolean(cached.mrz_verified),
              isComplete: true,
              phone: generateEthiopianPhone(),
              source: "cache",
            };
          } else {
            parsed = await extractPassportFromImage(imageBuffer);
          }

          results[idx] = { ok: true, parsed, imageHash, item };
        } catch (err) {
          console.error(`[Bot] Error processing passport ${idx + 1}/${total} for chat ${chatId}:`, err.message);
          results[idx] = { ok: false, error: err, item };
        } finally {
          completed += 1;
          if (completed < total) {
            scheduleProgressUpdate(completed);
          }
        }
      })
    );

    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }

    // Collect alerts (duplicates & expiry warnings) and persist to SQLite before delivering
    const completedRecords = [];
    const alerts = [];
    const seenInBatch = new Set();

    for (let i = 0; i < total; i++) {
      const entry = results[i];
      if (!entry || !entry.ok || !entry.parsed || !entry.parsed.isComplete) continue;

      const p = entry.parsed;
      const pNo = p.passport_number;
      const isDupInBatch = seenInBatch.has(pNo);
      const isDupInDb = !isDupInBatch && wasPassportScannedRecently(pNo);
      seenInBatch.add(pNo);

      if (isDupInBatch || isDupInDb) {
        alerts.push(`🔁 Duplicate passport: ${pNo}`);
      }
      if (p.isExpired) {
        alerts.push(`⚠️ Expired passport: ${pNo} (${p.expiry_date})`);
      } else if (p.expiresSoon) {
        alerts.push(`⏳ Expires within 6 months: ${pNo} (${p.expiry_date})`);
      }

      saveBotScan({
        chatId,
        imageHash: entry.imageHash,
        parsed: p,
        source: p.source || "local_ocr",
      });
      completedRecords.push(p);
    }

    const successCount = completedRecords.length;
    const failedCount = total - successCount;

    let summaryMarkup;
    if (successCount > 0) {
      rememberBatch(batchId, completedRecords);
      summaryMarkup = new InlineKeyboardBuilder()
        .text("📊 Export Excel (.xlsx)", `export_excel:${batchId}`)
        .build();
    }

    // Update Live Progress Bar to 100% with summary alerts & Export Excel button
    await editProgress(
      formatProgressText(total, total, { successCount, failedCount, alerts }),
      summaryMarkup
    );

    // Send all results strictly in order (1, 2, 3...) AFTER every photo has finished
    for (let i = 0; i < total; i++) {
      const entry = results[i];
      const stepIndex = total > 1 ? i + 1 : null;
      const replyParams = entry?.item?.messageId
        ? { message_id: entry.item.messageId, allow_sending_without_reply: true }
        : undefined;

      try {
        if (entry && entry.ok && entry.parsed && entry.parsed.isComplete) {
          const responseText = formatPassportResponse(entry.parsed, stepIndex);
          await bot.api.sendMessage({ chat_id: chatId, text: responseText });
        } else {
          const incompleteMsg = stepIndex !== null
            ? `${stepIndex}.\nI can't get the data. Please send me a quality image.`
            : `I can't get the data. Please send me a quality image.`;
          await bot.api.sendMessage({
            chat_id: chatId,
            text: incompleteMsg,
            ...(replyParams ? { reply_parameters: replyParams } : {}),
          });
        }
      } catch (sendErr) {
        console.error(`[Bot] Failed sending result ${i + 1}/${total} to chat ${chatId}:`, sendErr.message);
      }
    }

    const durationSec = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(
      `[Bot] Batch complete for chat ${chatId}: ${successCount}/${total} ok, ${failedCount} failed in ${durationSec}s`
    );
  }

  const passportQueue = new PassportQueue(processPassportBatch, { debounceMs: 1000 });

  bot.command("start", async (ctx) => {
    await ctx.reply(WELCOME_MESSAGE).catch(() => {});
  });

  bot.command("help", async (ctx) => {
    await ctx.reply(WELCOME_MESSAGE).catch(() => {});
  });

  bot.command("excel", async (ctx) => {
    const chatId = ctx.chatId || ctx.message?.chat?.id;
    if (!chatId) return;
    try {
      const recent = getRecentChatScans(chatId, 50);
      await sendExcelToChat(chatId, recent, "passport_history");
    } catch (err) {
      console.error("[Bot] /excel error:", err.message);
      await ctx.reply("⚠️ Failed to generate Excel file.").catch(() => {});
    }
  });

  bot.on("callback_query", async (ctx) => {
    const cq = ctx.callbackQuery;
    const data = cq?.data || "";
    const chatId = cq?.message?.chat?.id || ctx.chatId;

    if (data.startsWith("export_excel:")) {
      const batchId = data.slice("export_excel:".length);
      const records = batchRecordsMap.get(batchId) || getRecentChatScans(chatId, 50);
      await ctx.answerCallbackQuery({ text: "Generating Excel..." }).catch(() => {});
      try {
        await sendExcelToChat(chatId, records, "passports_batch");
      } catch (err) {
        console.error("[Bot] Export Excel callback error:", err.message);
      }
      return;
    }

    await ctx.answerCallbackQuery().catch(() => {});
  });

  bot.on("message", async (ctx) => {
    const msg = ctx.message;
    if (!msg) return;

    const chatId = ctx.chatId || msg.chat?.id;
    if (!chatId) return;

    if (Array.isArray(msg.photo) && msg.photo.length > 0) {
      const photo = msg.photo[msg.photo.length - 1];
      passportQueue.collectPhoto({
        chatId,
        fileId: photo.file_id,
        messageId: msg.message_id,
      });
      return;
    }

    if (msg.document) {
      const doc = msg.document;
      const mime = doc.mime_type || "";
      const fileName = doc.file_name || "";
      if (mime.startsWith("image/") || /\.(jpg|jpeg|png|webp|bmp)$/i.test(fileName)) {
        passportQueue.collectPhoto({
          chatId,
          fileId: doc.file_id,
          messageId: msg.message_id,
        });
      }
    }
  });

  return { bot, passportQueue, processPassportBatch };
}

function startBot() {
  const token = process.env.TELEGRAM_BOT_TOKEN;

  if (!token || token === "YOUR_TELEGRAM_BOT_TOKEN_HERE" || token.trim() === "") {
    console.error("==================================================================");
    console.error("ERROR: TELEGRAM_BOT_TOKEN is not configured in server/.env");
    console.error("Please add your Telegram bot token to server/.env and restart.");
    console.error("Example: TELEGRAM_BOT_TOKEN=123456789:ABCdefGhIJKlmNoPQRsTUVwxyZ");
    console.error("==================================================================");
    process.exit(1);
  }

  console.log("[Bot] Initializing Pro Passport OCR Telegram Bot...");
  const { bot } = createBotApp(token);

  warmUpPool()
    .then(() => {
      const stats = getPoolStats();
      console.log(
        `[Bot] Offline Dual-Model Pool ready: ocrb=${stats.ocrbWorkers}, eng=${stats.engWorkers}, aiRescue=${isAiRescueEnabled()}`
      );
    })
    .catch((err) => {
      console.error("[Bot] OCR pool warm-up failed:", err.message);
    });

  console.log("[Bot] Starting polling...");
  run(bot)
    .then(() => {
      console.log("[Bot] Bot polling ended.");
    })
    .catch((err) => {
      console.error("[Bot] Fatal polling error:", err);
    });

  console.log("[Bot] Bot is online and listening for messages!");

  const shutdown = async () => {
    console.log("\n[Bot] Shutting down gracefully...");
    try {
      await bot.stop();
    } catch {}
    await terminateWorker();
    closeDb();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (require.main === module) {
  startBot();
}

module.exports = {
  renderProgressBar,
  formatProgressText,
  createBotApp,
};
