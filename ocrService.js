const os = require("os");
const path = require("path");
const fs = require("fs");
const { createWorker, OEM } = require("tesseract.js");
const { isLowMemoryEnvironment } = require("./runtimeConfig");

const TESSDATA_DIR = path.join(__dirname, "tessdata");
const HAS_LOCAL_OCRB = fs.existsSync(path.join(TESSDATA_DIR, "ocrb.traineddata.gz"));
const HAS_LOCAL_ENG = fs.existsSync(path.join(TESSDATA_DIR, "eng.traineddata.gz"));

const LOW_MEMORY_MODE = isLowMemoryEnvironment();
const DEFAULT_POOL_SIZE = LOW_MEMORY_MODE
  ? 2
  : Math.min(Math.max(2, os.cpus().length - 1), 4);
const configuredWorkers = parseInt(process.env.OCR_WORKERS || "", 10);
const TOTAL_WORKERS = Number.isFinite(configuredWorkers) && configuredWorkers > 0
  ? configuredWorkers
  : DEFAULT_POOL_SIZE;

// Allocate dedicated specialized pools when offline OCR-B is present:
// e.g. with 3 total workers -> 2 ocrb (MRZ) + 2 eng (VIZ) (or split cleanly)
const OCRB_POOL_SIZE = HAS_LOCAL_OCRB ? Math.max(1, Math.ceil(TOTAL_WORKERS / 2)) : 0;
const ENG_POOL_SIZE = HAS_LOCAL_OCRB ? Math.max(1, Math.floor(TOTAL_WORKERS / 2)) : TOTAL_WORKERS;

const pools = {
  ocrb: { slots: [], waiters: [], initPromise: null },
  eng: { slots: [], waiters: [], initPromise: null },
};

function buildWorkerOptions(lang) {
  const opts = { cacheMethod: "none", gzip: true };
  if ((lang === "ocrb" && HAS_LOCAL_OCRB) || (lang === "eng" && HAS_LOCAL_ENG)) {
    opts.langPath = TESSDATA_DIR;
  }
  return opts;
}

async function getPoolForLang(requestedLang = "eng") {
  const lang = requestedLang === "ocrb" && HAS_LOCAL_OCRB ? "ocrb" : "eng";
  const pool = pools[lang];
  if (pool.slots.length > 0) return pool;
  if (pool.initPromise) return pool.initPromise;

  const size = lang === "ocrb" ? OCRB_POOL_SIZE : ENG_POOL_SIZE;
  pool.initPromise = (async () => {
    try {
      console.log(`[OCR] Initializing ${size} offline '${lang}' worker(s)...`);
      const workerOpts = buildWorkerOptions(lang);
      const slots = await Promise.all(
        Array.from({ length: size }, async (_, idx) => {
          const worker = await createWorker(lang, OEM.LSTM_ONLY, workerOpts);
          console.log(`[OCR] '${lang}' worker ${idx + 1}/${size} ready.`);
          return {
            id: `${lang}-${idx + 1}`,
            lang,
            worker,
            busy: false,
            lastParamsKey: null,
          };
        })
      );
      pool.slots = slots;
      console.log(`[OCR] '${lang}' pool ready (${slots.length} workers).`);
      return pool;
    } catch (err) {
      pool.initPromise = null;
      console.error(`[OCR] Failed to initialize '${lang}' pool:`, err);
      throw err;
    }
  })();

  return pool.initPromise;
}

async function acquireSlot(lang = "eng") {
  const pool = await getPoolForLang(lang);
  const idle = pool.slots.find((s) => !s.busy);
  if (idle) {
    idle.busy = true;
    return { slot: idle, pool };
  }

  return new Promise((resolve) => {
    pool.waiters.push((slot) => resolve({ slot, pool }));
  });
}

function releaseSlot(slot, pool) {
  if (pool.waiters.length > 0) {
    const nextResolve = pool.waiters.shift();
    nextResolve(slot);
    return;
  }
  slot.busy = false;
}

/**
 * Pre-warm both OCR-B (MRZ) and ENG (VIZ) pools offline at startup
 */
async function warmUpPool() {
  const tasks = [getPoolForLang("eng")];
  if (HAS_LOCAL_OCRB) {
    tasks.push(getPoolForLang("ocrb"));
  }
  await Promise.all(tasks);
}

/**
 * Get combined pool statistics
 */
function getPoolStats() {
  const activeOcrb = pools.ocrb.slots.length;
  const activeEng = pools.eng.slots.length;
  return {
    configuredSize: OCRB_POOL_SIZE + ENG_POOL_SIZE,
    activeWorkers: activeOcrb + activeEng,
    ocrbWorkers: activeOcrb,
    engWorkers: activeEng,
    hasOfflineOcrb: HAS_LOCAL_OCRB,
    hasOfflineEng: HAS_LOCAL_ENG,
    busyWorkers:
      pools.ocrb.slots.filter((s) => s.busy).length +
      pools.eng.slots.filter((s) => s.busy).length,
    queuedJobs: pools.ocrb.waiters.length + pools.eng.waiters.length,
  };
}

/**
 * Perform OCR on an image buffer using the requested language model ('ocrb' or 'eng'), PSM, and whitelist
 *
 * @param {Buffer|string} imageSource Buffer or path
 * @param {Object} options { lang = "eng", psm = "6", whitelist = "" }
 * @returns {Promise<string>} Recognized text
 */
async function recognizeText(imageSource, options = {}) {
  const lang = options.lang === "ocrb" && HAS_LOCAL_OCRB ? "ocrb" : "eng";
  const psm = String(options.psm || "6");
  const whitelist = options.whitelist ? String(options.whitelist) : "";
  const paramsKey = `${psm}|${whitelist}`;

  const { slot, pool } = await acquireSlot(lang);
  try {
    if (slot.lastParamsKey !== paramsKey) {
      await slot.worker.setParameters({
        tessedit_pageseg_mode: psm,
        user_defined_dpi: "300",
        default_dpi: "300",
        tessedit_char_whitelist: whitelist,
      });
      slot.lastParamsKey = paramsKey;
    }

    const { data } = await slot.worker.recognize(imageSource, {}, { text: true });
    return data?.text || "";
  } finally {
    releaseSlot(slot, pool);
  }
}

/**
 * Terminate all OCR workers on shutdown
 */
async function terminateWorker() {
  for (const key of ["ocrb", "eng"]) {
    const pool = pools[key];
    if (pool.initPromise && pool.slots.length === 0) {
      try {
        await pool.initPromise;
      } catch (_err) {}
    }
    const slotsToStop = pool.slots;
    pool.slots = [];
    pool.initPromise = null;
    pool.waiters.length = 0;

    await Promise.all(
      slotsToStop.map(async (slot) => {
        try {
          await slot.worker.terminate();
        } catch (_err) {}
      })
    );
  }
}

module.exports = {
  getPoolForLang,
  warmUpPool,
  getPoolStats,
  recognizeText,
  terminateWorker,
};
