const crypto = require("crypto");
const { InlineKeyboardBuilder, InputFile } = require("node-telegram-bot-api");
const { isLowMemoryEnvironment } = require("./runtimeConfig");
const { extractPdfPages, renderPdfPageToPng } = require("./visaPdfService");
const { extractVisaFromPage } = require("./visaParser");
const {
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
} = require("./visaStorage");

function isPdfDocument(doc) {
  if (!doc) return false;
  const mime = (doc.mime_type || "").toLowerCase();
  const name = doc.file_name || "";
  return mime === "application/pdf" || /\.pdf$/i.test(name);
}

function renderVisaProgressBar(completed, total, width = 10) {
  const safeTotal = Math.max(1, total);
  const ratio = Math.min(1, Math.max(0, completed / safeTotal));
  const filled = Math.round(ratio * width);
  const empty = Math.max(0, width - filled);
  const percent = Math.round(ratio * 100);
  return `[${"█".repeat(filled)}${"░".repeat(empty)}] ${percent}% (${completed}/${total})`;
}

function formatPendingQueueText(items) {
  const count = items.length;
  const noun = count === 1 ? "PDF" : "PDFs";
  const preview = items.slice(0, 12).map((it, idx) => `${idx + 1}. ${it.file_name}`);
  if (count > 12) {
    preview.push(`...and ${count - 12} more`);
  }
  return [
    `📄 Visa Queue: ${count} ${noun} ready`,
    "",
    ...preview,
    "",
    "Send more PDFs or click Start Process below.",
  ].join("\n");
}

function buildPendingKeyboard(count) {
  return new InlineKeyboardBuilder()
    .text(`▶️ Start Process (${count})`, "visa_start")
    .text("🗑️ Clear", "visa_clear")
    .build();
}

function buildExportKeyboard(batchId) {
  return new InlineKeyboardBuilder()
    .text("📊 Download XLSX", `export_visa_xlsx:${batchId}`)
    .text("📄 Download CSV", `export_visa_csv:${batchId}`)
    .build();
}

async function mapWithConcurrency(items, limit, worker) {
  const concurrency = Math.max(1, Math.min(limit, items.length));
  let cursor = 0;
  const runners = Array.from({ length: concurrency }, async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
}

/**
 * Register isolated Visa PDF queue, Start Process workflow, and XLSX/CSV export handlers.
 */
function registerVisaHandlers(bot, { token }) {
  const statusMsgByChat = new Map();
  const promptTimersByChat = new Map();
  const activeChats = new Set();
  const batchRecordsMap = new Map();

  function rememberVisaBatch(batchId, records) {
    batchRecordsMap.set(batchId, records);
    if (batchRecordsMap.size > 50) {
      const oldestKey = batchRecordsMap.keys().next().value;
      batchRecordsMap.delete(oldestKey);
    }
  }

  async function sendVisaExportFile(chatId, records, format = "xlsx") {
    if (!records || records.length === 0) {
      await bot.api.sendMessage({
        chat_id: chatId,
        text: "⚠️ No completed visa records found to export yet.",
      });
      return;
    }

    const stamp = new Date().toISOString().slice(0, 10);
    const isCsv = format === "csv";
    const buffer = isCsv
      ? exportVisaBatchToCsvBuffer(records)
      : await exportVisaBatchToExcelBuffer(records);
    const ext = isCsv ? "csv" : "xlsx";
    const contentType = isCsv
      ? "text/csv; charset=utf-8"
      : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

    const file = new InputFile(buffer, {
      filename: `visas_${stamp}.${ext}`,
      contentType,
    });
    await bot.api.sendDocument({
      chat_id: chatId,
      document: file,
      caption: `📊 Exported ${records.length} visa(s) to ${ext.toUpperCase()}.`,
    });
  }

  function scheduleQueuePrompt(chatId) {
    const key = String(chatId);
    if (promptTimersByChat.has(key)) {
      clearTimeout(promptTimersByChat.get(key));
    }
    const timer = setTimeout(async () => {
      promptTimersByChat.delete(key);
      const pending = getPendingVisaPdfs(chatId);
      if (pending.length === 0) return;

      const text = formatPendingQueueText(pending);
      const reply_markup = buildPendingKeyboard(pending.length);
      const existingMsgId = statusMsgByChat.get(key);

      if (existingMsgId) {
        try {
          await bot.api.editMessageText({
            chat_id: chatId,
            message_id: existingMsgId,
            text,
            reply_markup,
          });
          return;
        } catch (_err) {}
      }

      try {
        const sent = await bot.api.sendMessage({
          chat_id: chatId,
          text,
          reply_markup,
        });
        if (sent?.message_id) {
          statusMsgByChat.set(key, sent.message_id);
        }
      } catch (err) {
        console.warn(`[VisaBot] Could not send queue prompt to ${chatId}:`, err.message);
      }
    }, 350);

    promptTimersByChat.set(key, timer);
  }

  async function processQueuedVisas(chatId) {
    const key = String(chatId);
    if (activeChats.has(key)) {
      await bot.api.sendMessage({
        chat_id: chatId,
        text: "⏳ A visa batch is already processing for this chat.",
      }).catch(() => {});
      return;
    }

    if (promptTimersByChat.has(key)) {
      clearTimeout(promptTimersByChat.get(key));
      promptTimersByChat.delete(key);
    }

    const queued = getPendingVisaPdfs(chatId);
    if (queued.length === 0) {
      await bot.api.sendMessage({
        chat_id: chatId,
        text: "⚠️ No visa PDFs queued yet. Send one or more PDF files first.",
      }).catch(() => {});
      return;
    }

    activeChats.add(key);
    removePendingVisaIds(chatId, queued.map((q) => q.id));
    statusMsgByChat.delete(key);

    const startTime = Date.now();
    const batchId = crypto.randomUUID().slice(0, 8);
    let progressMsg = null;

    try {
      progressMsg = await bot.api.sendMessage({
        chat_id: chatId,
        text: `⏳ Downloading ${queued.length} visa PDF(s)...`,
      });
    } catch (_err) {}

    let lastEditAt = Date.now();
    let lastText = "";
    async function editProgress(text, replyMarkup = undefined) {
      if (!progressMsg?.message_id) return;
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

    try {
      // Phase 1: Download PDFs and expand into ordered page jobs (text-only first to save RAM)
      const jobs = [];
      const downloadFailures = [];

      for (const item of queued) {
        try {
          const fileInfo = await bot.api.getFile({ file_id: item.file_id });
          if (!fileInfo?.file_path) {
            throw new Error("Unable to retrieve file path from Telegram API.");
          }
          const fileUrl = `https://api.telegram.org/file/bot${token}/${fileInfo.file_path}`;
          const resp = await fetch(fileUrl);
          if (!resp.ok) {
            throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
          }
          const pdfBuffer = Buffer.from(await resp.arrayBuffer());
          const pages = await extractPdfPages(pdfBuffer, { textOnly: true });

          for (const p of pages) {
            jobs.push({
              label: pages.length > 1 ? `${item.file_name} (p.${p.pageNumber})` : item.file_name,
              pageNumber: p.pageNumber,
              text: p.text,
              pdfBuffer,
            });
          }
        } catch (err) {
          console.error(`[VisaBot] Failed loading PDF "${item.file_name}":`, err.message);
          downloadFailures.push(`${item.file_name}: ${err.message}`);
        }
      }

      if (jobs.length === 0) {
        await editProgress(
          `❌ Could not load any visa PDFs.\n${downloadFailures.slice(0, 5).join("\n")}`
        );
        return;
      }

      const total = jobs.length;
      await editProgress(`⏳ Processing ${total} visa(s)...\n\n${renderVisaProgressBar(0, total)}`);

      const parsedConcurrency = parseInt(process.env.OCR_BATCH_CONCURRENCY || "", 10);
      const concurrency = Number.isFinite(parsedConcurrency) && parsedConcurrency > 0
        ? parsedConcurrency
        : (isLowMemoryEnvironment() ? 2 : 3);

      let completed = 0;
      const results = new Array(total);

      await mapWithConcurrency(jobs, concurrency, async (job, idx) => {
        try {
          const pageKeySource = job.text && job.text.trim().length > 20
            ? Buffer.from(`${job.pageNumber}:${job.text}`, "utf8")
            : Buffer.concat([Buffer.from(`${job.pageNumber}:`), job.pdfBuffer]);
          const pageHash = hashVisaBuffer(pageKeySource);

          const cached = findCachedVisaByHash(pageHash);
          let parsed;
          if (cached) {
            parsed = {
              full_name: cached.full_name,
              passport_number: cached.passport_number,
              ref_number: cached.ref_number,
              isComplete: true,
              source: "cache",
            };
          } else {
            parsed = await extractVisaFromPage({
              text: job.text,
              renderPng: () => renderPdfPageToPng(job.pdfBuffer, job.pageNumber),
            });
          }

          results[idx] = { ok: Boolean(parsed?.isComplete), parsed, pageHash, label: job.label };
        } catch (err) {
          console.error(`[VisaBot] Error processing "${job.label}":`, err.message);
          results[idx] = { ok: false, label: job.label, error: err.message };
        } finally {
          // Release PDF buffer reference once no other job from this PDF needs it
          job.pdfBuffer = null;
          completed += 1;
          if (completed < total && Date.now() - lastEditAt >= 650) {
            await editProgress(`⏳ Processing ${total} visa(s)...\n\n${renderVisaProgressBar(completed, total)}`);
          }
        }
      });

      const completedRecords = [];
      const failedLabels = [...downloadFailures];

      for (const entry of results) {
        if (entry && entry.ok && entry.parsed?.isComplete) {
          saveVisaScan({
            chatId,
            pageHash: entry.pageHash,
            parsed: entry.parsed,
            source: entry.parsed.source || "pdf_text",
          });
          completedRecords.push(entry.parsed);
        } else if (entry) {
          failedLabels.push(entry.label);
        }
      }

      const successCount = completedRecords.length;
      const failedCount = total - successCount + downloadFailures.length;

      let replyMarkup;
      if (successCount > 0) {
        rememberVisaBatch(batchId, completedRecords);
        replyMarkup = buildExportKeyboard(batchId);
      }

      const summaryLines = [
        failedCount > 0
          ? `✅ Finished ${total} visa(s)! (${successCount} ok, ${failedCount} failed)`
          : `✅ Finished ${total} visa(s)!`,
        "",
        renderVisaProgressBar(total, total),
      ];
      if (failedLabels.length > 0) {
        summaryLines.push("", `⚠️ Unreadable: ${failedLabels.slice(0, 6).join(", ")}`);
      }

      await editProgress(summaryLines.join("\n"), replyMarkup);

      if (successCount > 0) {
        await sendVisaExportFile(chatId, completedRecords, "xlsx");
      }

      const durationSec = ((Date.now() - startTime) / 1000).toFixed(1);
      console.log(
        `[VisaBot] Batch complete for chat ${chatId}: ${successCount}/${total} ok in ${durationSec}s`
      );
    } finally {
      activeChats.delete(key);
    }
  }

  bot.command("process", async (ctx) => {
    const chatId = ctx.chatId || ctx.message?.chat?.id;
    if (!chatId) return;
    await processQueuedVisas(chatId);
  });

  bot.command("csv", async (ctx) => {
    const chatId = ctx.chatId || ctx.message?.chat?.id;
    if (!chatId) return;
    try {
      const recent = getRecentVisaScans(chatId, 100);
      await sendVisaExportFile(chatId, recent, "csv");
    } catch (err) {
      console.error("[VisaBot] /csv error:", err.message);
      await ctx.reply("⚠️ Failed to generate CSV file.").catch(() => {});
    }
  });

  bot.on("callback_query", async (ctx, next) => {
    const cq = ctx.callbackQuery;
    const data = cq?.data || "";
    const chatId = cq?.message?.chat?.id || ctx.chatId;

    if (data === "visa_start") {
      await ctx.answerCallbackQuery({ text: "Starting Visa OCR..." }).catch(() => {});
      if (chatId) await processQueuedVisas(chatId);
      return;
    }

    if (data === "visa_clear") {
      const cleared = chatId ? clearPendingVisaPdfs(chatId) : 0;
      if (chatId) statusMsgByChat.delete(String(chatId));
      await ctx.answerCallbackQuery({ text: `Cleared ${cleared} file(s).` }).catch(() => {});
      if (chatId && cq?.message?.message_id) {
        await bot.api.editMessageText({
          chat_id: chatId,
          message_id: cq.message.message_id,
          text: `🗑️ Cleared ${cleared} queued visa PDF(s).`,
        }).catch(() => {});
      }
      return;
    }

    if (data.startsWith("export_visa_xlsx:") || data.startsWith("export_visa_csv:")) {
      const isCsv = data.startsWith("export_visa_csv:");
      const prefix = isCsv ? "export_visa_csv:" : "export_visa_xlsx:";
      const batchId = data.slice(prefix.length);
      const records = batchRecordsMap.get(batchId) || (chatId ? getRecentVisaScans(chatId, 100) : []);
      await ctx.answerCallbackQuery({
        text: isCsv ? "Generating CSV..." : "Generating Excel...",
      }).catch(() => {});
      if (chatId) {
        await sendVisaExportFile(chatId, records, isCsv ? "csv" : "xlsx").catch((err) => {
          console.error("[VisaBot] Export error:", err.message);
        });
      }
      return;
    }

    return next();
  });

  bot.on("message", async (ctx, next) => {
    const msg = ctx.message;
    if (!msg || !msg.document || !isPdfDocument(msg.document)) {
      return next();
    }

    const chatId = ctx.chatId || msg.chat?.id;
    if (!chatId) return;

    enqueueVisaPdf({
      chatId,
      fileId: msg.document.file_id,
      fileName: msg.document.file_name || "visa.pdf",
      messageId: msg.message_id,
    });
    scheduleQueuePrompt(chatId);
  });
}

module.exports = {
  isPdfDocument,
  renderVisaProgressBar,
  formatPendingQueueText,
  registerVisaHandlers,
};
