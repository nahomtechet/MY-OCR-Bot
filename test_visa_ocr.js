const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const ExcelJS = require("exceljs");

async function runVisaTests() {
  console.log("=== Running KSA Visa PDF OCR & Export Tests ===");

  const tempDb = path.join(os.tmpdir(), `visa_ocr_test_${Date.now()}.sqlite`);
  process.env.DB_PATH = tempDb;

  const { extractPdfPages, renderPdfPageToPng } = require("./visaPdfService");
  const { parseVisaMrz, parseVisaText, extractVisaFromPage } = require("./visaParser");
  const {
    enqueueVisaPdf,
    getPendingVisaPdfs,
    clearPendingVisaPdfs,
    exportVisaBatchToExcelBuffer,
    exportVisaBatchToCsvBuffer,
    closeVisaDb,
  } = require("./visaStorage");
  const { isPdfDocument, registerVisaHandlers } = require("./visaHandler");
  const { createBotApp } = require("./index");
  const { terminateWorker } = require("./ocrService");

  try {
    // 1. Unit tests for KSA Visa MRZ & OCR text cleanup
    const mrzParsed = parseVisaMrz(
      "1<ETHDEMISE<<BIRUK<YIBAS<<<<<<<<<<<<<<<<<<<<\nEQ24702078ETH0105200042110<<<<<<<<<<<<<<<<06"
    );
    assert.strictEqual(mrzParsed.full_name, "BIRUK YIBAS DEMISE");
    assert.strictEqual(mrzParsed.passport_number, "EQ2470207");
    assert.strictEqual(mrzParsed.mrz_verified, true);

    const ocrNoisyText = `
      Visa No. 6177609435 Syniblill dy
      Name BIRUK YIBAS DEMISE ul
      Nationality Ethiopia - Lugil ania!
      Passport No. EQ2470207 jlgal sy
      Ref. No. 1908486217 aiimoll as)
      Ref. Date 27/11/2026 ay
      Employer name
    `;
    const vizParsed = parseVisaText(ocrNoisyText);
    assert.strictEqual(vizParsed.isComplete, true);
    assert.strictEqual(vizParsed.full_name, "BIRUK YIBAS DEMISE");
    assert.strictEqual(vizParsed.passport_number, "EQ2470207");
    assert.strictEqual(vizParsed.ref_number, "1908486217");
    console.log("✓ Unit tests: KSA Visa MRZ & noisy OCR table parser OK");

    // 2. Real Visa PDF test (both embedded-text fast path AND forced image OCR path)
    const samplePdfPath = "C:\\Users\\Dell\\Downloads\\BIRUK DEMISE_261127_162833.pdf";
    if (fs.existsSync(samplePdfPath)) {
      const pdfBuf = fs.readFileSync(samplePdfPath);
      const pages = await extractPdfPages(pdfBuf, { textOnly: true });
      assert.strictEqual(pages.length, 1);

      // Fast path (embedded text)
      const fastRes = await extractVisaFromPage({ text: pages[0].text });
      assert.strictEqual(fastRes.isComplete, true);
      assert.strictEqual(fastRes.full_name, "BIRUK YIBAS DEMISE");
      assert.strictEqual(fastRes.passport_number, "EQ2470207");
      assert.strictEqual(fastRes.ref_number, "1908486217");
      console.log("✓ Real PDF fast path OK:", fastRes.full_name, fastRes.passport_number, fastRes.ref_number);

      // Forced scanned-PDF OCR path (text empty -> MuPDF PNG render -> sharp ROI + Tesseract)
      const ocrRes = await extractVisaFromPage({
        text: "",
        renderPng: () => renderPdfPageToPng(pdfBuf, 1),
      });
      assert.strictEqual(ocrRes.isComplete, true);
      assert.strictEqual(ocrRes.full_name, "BIRUK YIBAS DEMISE");
      assert.strictEqual(ocrRes.passport_number, "EQ2470207");
      assert.strictEqual(ocrRes.ref_number, "1908486217");
      console.log("✓ Real PDF scanned-image OCR path OK:", ocrRes.full_name, ocrRes.passport_number, ocrRes.ref_number);
    } else {
      console.log("⚠ Sample PDF not found at Downloads path; skipped real PDF file assertions.");
    }

    // 3. Multi-PDF SQLite queue + XLSX & CSV export verification
    enqueueVisaPdf({ chatId: "chat_1", fileId: "f1", fileName: "visa1.pdf", messageId: 10 });
    enqueueVisaPdf({ chatId: "chat_1", fileId: "f2", fileName: "visa2.pdf", messageId: 11 });
    const pending = getPendingVisaPdfs("chat_1");
    assert.strictEqual(pending.length, 2);
    assert.strictEqual(pending[0].file_name, "visa1.pdf");
    assert.strictEqual(pending[1].file_name, "visa2.pdf");
    assert.strictEqual(clearPendingVisaPdfs("chat_1"), 2);
    assert.strictEqual(getPendingVisaPdfs("chat_1").length, 0);

    const sampleRecords = [
      { full_name: "BIRUK YIBAS DEMISE", passport_number: "EQ2470207", ref_number: "1908486217" },
    ];
    const xlsxBuf = await exportVisaBatchToExcelBuffer(sampleRecords);
    assert.strictEqual(xlsxBuf.slice(0, 2).toString(), "PK");
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxBuf);
    const ws = wb.getWorksheet("Visas");
    assert.ok(ws, "Worksheet 'Visas' must exist");
    assert.deepStrictEqual(
      ws.getRow(1).values.slice(1),
      ["#", "Name", "Passport No.", "Ref. No."]
    );
    assert.deepStrictEqual(
      ws.getRow(2).values.slice(1),
      [1, "BIRUK YIBAS DEMISE", "EQ2470207", "1908486217"]
    );

    const csvText = exportVisaBatchToCsvBuffer(sampleRecords).toString("utf8");
    assert.ok(csvText.startsWith("\uFEFF#,Name,Passport No.,Ref. No."));
    assert.ok(csvText.includes("1,BIRUK YIBAS DEMISE,EQ2470207,1908486217"));
    console.log("✓ Multi-PDF queue, XLSX workbook, and CSV export OK");

    // 4. Verify non-PDF updates pass through untouched & test full Start Process -> XLSX / CSV workflow
    assert.strictEqual(isPdfDocument({ mime_type: "application/pdf", file_name: "a.pdf" }), true);
    assert.strictEqual(isPdfDocument({ mime_type: "image/jpeg", file_name: "passport.jpg" }), false);

    // Ensure createBotApp wires cleanly without error
    createBotApp("123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11");

    const { Bot } = require("node-telegram-bot-api");
    const testBot = new Bot("123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11");
    testBot.init = async () => {};

    const sentMessages = [];
    const sentDocuments = [];
    let msgCounter = 200;
    testBot.api.sendMessage = async (params) => {
      const m = { message_id: ++msgCounter, ...params };
      sentMessages.push(m);
      return m;
    };
    testBot.api.editMessageText = async (params) => {
      sentMessages.push({ edited: true, ...params });
      return { message_id: params.message_id };
    };
    testBot.api.answerCallbackQuery = async () => true;
    testBot.api.sendDocument = async (params) => {
      sentDocuments.push(params);
      return { message_id: ++msgCounter };
    };
    testBot.api.getFile = async ({ file_id }) => ({ file_path: `docs/${file_id}.pdf` });

    const origFetch = global.fetch;
    if (fs.existsSync(samplePdfPath)) {
      const pdfBytes = fs.readFileSync(samplePdfPath);
      global.fetch = async () => ({
        ok: true,
        status: 200,
        statusText: "OK",
        arrayBuffer: async () => pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength),
      });
    }

    registerVisaHandlers(testBot, { token: "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11" });
    let downstreamPhotoCalled = false;
    let downstreamCallbackCalled = false;
    testBot.on("message", async () => { downstreamPhotoCalled = true; });
    testBot.on("callback_query", async () => { downstreamCallbackCalled = true; });

    try {
      // Non-PDF updates must fall through to existing passport handlers
      await testBot.handleUpdate({
        update_id: 101,
        message: {
          message_id: 1,
          date: 1,
          chat: { id: 555, type: "private" },
          photo: [{ file_id: "img1", file_unique_id: "u1", width: 100, height: 100 }],
        },
      });
      await testBot.handleUpdate({
        update_id: 102,
        callback_query: {
          id: "cq1",
          from: { id: 555, is_bot: false, first_name: "T" },
          data: "export_excel:abc",
        },
      });
      assert.strictEqual(downstreamPhotoCalled, true, "Passport photos must pass through to passport handler");
      assert.strictEqual(downstreamCallbackCalled, true, "Passport export_excel callbacks must pass through");

      // Multi-PDF upload -> Start Process -> automatic XLSX + on-demand CSV
      if (fs.existsSync(samplePdfPath)) {
        await testBot.handleUpdate({
          update_id: 103,
          message: {
            message_id: 2,
            date: 2,
            chat: { id: 777, type: "private" },
            document: { file_id: "pdf_a", file_name: "visa_a.pdf", mime_type: "application/pdf" },
          },
        });
        await testBot.handleUpdate({
          update_id: 104,
          message: {
            message_id: 3,
            date: 3,
            chat: { id: 777, type: "private" },
            document: { file_id: "pdf_b", file_name: "visa_b.pdf", mime_type: "application/pdf" },
          },
        });
        await new Promise((r) => setTimeout(r, 450));
        const queueMsg = sentMessages.find((m) => String(m.text || "").includes("Visa Queue: 2 PDFs ready"));
        assert.ok(queueMsg, "Queue prompt with Start Process button must appear");

        await testBot.handleUpdate({
          update_id: 105,
          callback_query: {
            id: "cq2",
            from: { id: 777, is_bot: false, first_name: "T" },
            message: { message_id: queueMsg.message_id, chat: { id: 777, type: "private" } },
            data: "visa_start",
          },
        });

        assert.strictEqual(sentDocuments.length, 1, "Clicking Start Process must send XLSX file");
        assert.ok(sentDocuments[0].document.meta.filename.endsWith(".xlsx"));

        const summaryEdit = sentMessages.find((m) => m.edited && String(m.text || "").includes("Finished 2 visa(s)!"));
        assert.ok(summaryEdit && summaryEdit.reply_markup, "Summary must include XLSX/CSV export buttons");
        const csvBtn = summaryEdit.reply_markup.inline_keyboard[0].find((b) => b.callback_data.startsWith("export_visa_csv:"));
        assert.ok(csvBtn, "Download CSV button must be present");

        await testBot.handleUpdate({
          update_id: 106,
          callback_query: {
            id: "cq3",
            from: { id: 777, is_bot: false, first_name: "T" },
            message: { message_id: summaryEdit.message_id, chat: { id: 777, type: "private" } },
            data: csvBtn.callback_data,
          },
        });
        assert.strictEqual(sentDocuments.length, 2, "Clicking Download CSV must send CSV file");
        assert.ok(sentDocuments[1].document.meta.filename.endsWith(".csv"));
        console.log("✓ End-to-end Start Process -> XLSX + CSV workflow OK");
      }
    } finally {
      global.fetch = origFetch;
    }

    console.log("🎉 ALL VISA OCR TESTS PASSED!");
  } finally {
    await terminateWorker();
    closeVisaDb();
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        if (fs.existsSync(tempDb + suffix)) fs.unlinkSync(tempDb + suffix);
      } catch (_err) {}
    }
  }
}

runVisaTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("❌ VISA TEST FAILED:", err);
    process.exit(1);
  });
