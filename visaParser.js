const sharp = require("sharp");
const { recognizeText } = require("./ocrService");
const { isAiRescueEnabled } = require("./aiRescue");
const { isLowMemoryEnvironment } = require("./runtimeConfig");

if (isLowMemoryEnvironment()) {
  sharp.cache({ memory: 24, files: 0, items: 32 });
  sharp.concurrency(1);
}

const MRZ_WHITELIST = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789<";

const NAME_STOPWORDS = new Set([
  "NAME", "VISA", "TYPE", "WORK", "ETHIOPIA", "NATIONALITY", "PASSPORT",
  "PLACE", "ISSUE", "SAUDI", "MISSION", "ADDIS", "ABABA", "OCCUPATION",
  "HOUSE", "WORKER", "EMPLOYER", "FEES", "VALID", "FROM", "UNTIL",
  "DURATION", "STAY", "DAYS", "APPLICATION", "NOTE", "KINGDOM", "ARABIA",
  "REF", "DATE", "KSA",
]);

function normalizeText(raw) {
  return String(raw || "")
    .replace(/[\u00A0\u200B-\u200F\u202A-\u202E\uFEFF]/g, " ")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

function icaoCheckDigit(str) {
  const weights = [7, 3, 1];
  let sum = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    let val = 0;
    if (ch >= "0" && ch <= "9") val = ch.charCodeAt(0) - 48;
    else if (ch >= "A" && ch <= "Z") val = ch.charCodeAt(0) - 55;
    sum += val * weights[i % 3];
  }
  return sum % 10;
}

/**
 * Parse KSA Visa bottom MRZ lines (Line 1 e.g. 1<ETHDEMISE<<BIRUK<YIBAS<<<<,
 * Line 2 e.g. EQ24702078ETH0105200042110<<<<<<<<<<<<<<<<06).
 * Extracts only verified passport_number and full_name (never fabricates gender).
 */
function parseVisaMrz(rawText) {
  const lines = normalizeText(rawText)
    .split("\n")
    .map((l) => l.toUpperCase().replace(/[^A-Z0-9<]/g, ""))
    .filter((l) => l.length >= 24);

  let full_name = "";
  let passport_number = "";
  let mrz_verified = false;

  for (const line of lines) {
    // Line 1: starts with 1<, V<, P< (or noisy I< / L<) followed by 3-letter country and SURNAME<<GIVEN
    const l1 = line.match(/^[1ILVP][<A-Z]([A-Z]{3})([A-Z]+<<[A-Z<]+)$/);
    if (l1 && !full_name) {
      const nameBlock = l1[2];
      const parts = nameBlock.split("<<");
      const surname = (parts[0] || "").replace(/<+/g, " ").trim();
      const given = (parts.slice(1).join(" ") || "").replace(/<+/g, " ").trim();
      const candidate = [given, surname].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
      if (candidate && /[A-Z]{2,}/.test(candidate)) {
        full_name = candidate;
      }
    }

    // Line 2: 9-char passport number + 1-digit check digit + 3-letter nationality + digits
    const l2 = line.match(/^([A-Z0-9<]{9})(\d)([A-Z]{3})(\d{6})/);
    if (l2 && !passport_number) {
      const rawDoc = l2[1];
      const chk = parseInt(l2[2], 10);
      const calc = icaoCheckDigit(rawDoc);
      const cleaned = rawDoc.replace(/<+/g, "").trim();
      if (cleaned.length >= 6 && /\d/.test(cleaned) && calc === chk) {
        passport_number = cleaned;
        mrz_verified = true;
      }
    }
  }

  return { full_name, passport_number, mrz_verified };
}

/**
 * Clean extracted English person name by stripping Arabic chars and trailing lowercase OCR noise.
 */
function cleanVisaName(raw) {
  if (!raw) return "";
  // Remove Arabic/non-ASCII characters and punctuation
  let cleaned = String(raw)
    .replace(/[^\x20-\x7E]/g, " ")
    .replace(/[|_~`"'.,;:()\[\]{}]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  // Strip trailing lowercase/mixed OCR artifacts from Arabic label column (e.g. "BIRUK YIBAS DEMISE ul")
  const tokens = cleaned.split(" ").filter(Boolean);
  while (tokens.length > 1) {
    const last = tokens[tokens.length - 1];
    if (/^[a-z0-9]{1,3}$/.test(last) || (/[a-z]/.test(last) && last.length <= 3)) {
      tokens.pop();
    } else {
      break;
    }
  }

  const upperTokens = tokens
    .map((t) => t.toUpperCase().replace(/[^A-Z-]/g, ""))
    .filter((t) => t.length >= 2 && !NAME_STOPWORDS.has(t));

  return upperTokens.join(" ").trim();
}

function cleanAlnumToken(raw, minLen = 6, maxLen = 14) {
  if (!raw) return "";
  const m = String(raw).toUpperCase().match(/[A-Z0-9]{6,14}/);
  if (!m) return "";
  const val = m[0];
  if (val.length < minLen || val.length > maxLen) return "";
  return /\d/.test(val) ? val : "";
}

/**
 * Parse KSA Visa fields (Name, Passport No., Ref. No.) from MuPDF text or Tesseract OCR text.
 */
function parseVisaText(rawText) {
  const norm = normalizeText(rawText);
  const lines = norm.split("\n");

  let full_name = "";
  let passport_number = "";
  let ref_number = "";

  // 1. Check MRZ lines inside text first for verified passport_number & name
  const mrzRes = parseVisaMrz(norm);
  if (mrzRes.passport_number) passport_number = mrzRes.passport_number;
  if (mrzRes.full_name) full_name = mrzRes.full_name;

  // 2. Parse structured label/value lines (both MuPDF Arabic+value+label and OCR label+value formats)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const prevLine = i > 0 ? lines[i - 1] : "";

    // --- Name ---
    if (!full_name) {
      // MuPDF embedded text: "الاسمBIRUK YIBAS DEMISE" (often followed by line "Name")
      const arNameMatch = line.match(/الاسم\s*([A-Za-z][A-Za-z\s'-]{3,70})/);
      if (arNameMatch) {
        const cand = cleanVisaName(arNameMatch[1]);
        if (cand.split(" ").length >= 2) full_name = cand;
      }

      // OCR line: "Name BIRUK YIBAS DEMISE ul" (skip "Employer name"!)
      if (!full_name && !/employer/i.test(prevLine) && !/employer/i.test(line)) {
        const enNameMatch = line.match(/^(?:Full\s*)?Name\b[:\s.-]+([A-Za-z].+)$/i);
        if (enNameMatch) {
          const cand = cleanVisaName(enNameMatch[1]);
          if (cand.split(" ").length >= 2) full_name = cand;
        }
      }

      // Adjacent line fallback when "Name" sits alone below value line
      if (!full_name && /^Name$/i.test(line) && !/employer/i.test(prevLine)) {
        const cand = cleanVisaName(prevLine);
        if (cand.split(" ").length >= 2) full_name = cand;
      }
    }

    // --- Passport No. ---
    if (!passport_number) {
      const arPassMatch = line.match(/رقم\s*الجواز\s*[:\-]?\s*([A-Za-z0-9]{6,12})/);
      if (arPassMatch) {
        passport_number = cleanAlnumToken(arPassMatch[1], 6, 12);
      }

      if (!passport_number) {
        const enPassMatch = line.match(/Passport\s*No\.?\s*[:\-]?\s*([A-Za-z0-9]{6,12})/i);
        if (enPassMatch) {
          passport_number = cleanAlnumToken(enPassMatch[1], 6, 12);
        }
      }

      if (!passport_number && /^Passport\s*No\.?$/i.test(line)) {
        passport_number = cleanAlnumToken(prevLine.replace(/[^\x20-\x7E]/g, " "), 6, 12);
      }
    }

    // --- Ref. No. (distinct from Visa No., Application No., Ref. Date) ---
    if (!ref_number) {
      const arRefMatch = line.match(/رقم\s*المستند\s*[:\-]?\s*(\d{7,14})/);
      if (arRefMatch) {
        ref_number = arRefMatch[1];
      }

      if (!ref_number && !/visa\s*no|application\s*no|ref\.?\s*date/i.test(line)) {
        const enRefMatch = line.match(/Ref\.?\s*No\.?\s*[:\-]?\s*(\d{7,14})/i);
        if (enRefMatch) {
          ref_number = enRefMatch[1];
        }
      }

      if (!ref_number && /^Ref\.?\s*No\.?$/i.test(line)) {
        const prevDigits = prevLine.replace(/[^\x20-\x7E]/g, " ").match(/\b(\d{7,14})\b/);
        if (prevDigits) ref_number = prevDigits[1];
      }
    }
  }

  // Prefer fuller untruncated VIZ name only if MRZ did not provide a clean name or hit 39-char truncation
  if (mrzRes.full_name && mrzRes.full_name.length >= 37) {
    const vizMatch = norm.match(/(?:الاسم\s*|^(?:Full\s*)?Name\b[:\s.-]+)([A-Za-z][A-Za-z\s'-]{3,70})/m);
    if (vizMatch) {
      const vizClean = cleanVisaName(vizMatch[1]);
      if (vizClean.length > mrzRes.full_name.length && vizClean.split(" ").length >= 2) {
        const mrzFirst = mrzRes.full_name.split(" ")[0];
        if (vizClean.includes(mrzFirst)) {
          full_name = vizClean;
        }
      }
    }
  }

  return {
    full_name,
    passport_number,
    ref_number,
    mrz_verified: mrzRes.mrz_verified,
    mrz_name_verified: Boolean(mrzRes.full_name),
    isComplete: Boolean(full_name && passport_number && ref_number),
  };
}

function mergeVisaFields(base, incoming) {
  if (!incoming) return base;

  let full_name = base.full_name || "";
  const baseNameVerified = Boolean(base.mrz_name_verified);
  const incomingNameVerified = Boolean(incoming.mrz_name_verified);

  if (!full_name) {
    full_name = incoming.full_name || "";
  } else if (incomingNameVerified && !baseNameVerified && incoming.full_name) {
    full_name = incoming.full_name;
  } else if (
    incoming.full_name &&
    (!baseNameVerified || (base.full_name.length >= 37 && incoming.full_name.startsWith(base.full_name.split(" ")[0]))) &&
    incoming.full_name.length > base.full_name.length
  ) {
    full_name = incoming.full_name;
  }

  const passport_number =
    (incoming.mrz_verified && incoming.passport_number)
      ? incoming.passport_number
      : (base.passport_number || incoming.passport_number);
  const ref_number = base.ref_number || incoming.ref_number;
  const mrz_verified = Boolean(base.mrz_verified || incoming.mrz_verified);
  const mrz_name_verified = Boolean(baseNameVerified || incomingNameVerified);

  return {
    full_name: full_name || "",
    passport_number: passport_number || "",
    ref_number: ref_number || "",
    mrz_verified,
    mrz_name_verified,
    isComplete: Boolean(full_name && passport_number && ref_number),
  };
}

/**
 * Optional Gemini Vision rescue strictly for the 3 Visa fields when GEMINI_API_KEY is configured.
 */
async function rescueVisaWithGemini(pngBuffer) {
  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  if (!apiKey || apiKey === "YOUR_GEMINI_API_KEY_HERE" || !pngBuffer) {
    return null;
  }

  const model = (process.env.GEMINI_MODEL || "gemini-2.5-flash").trim();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const prompt = [
    "Extract ONLY these 3 fields from this Saudi (KSA) visa document.",
    "Do NOT confuse Ref. No. with Visa No. or Application No.",
    "Return valid JSON only:",
    '{ "readable": boolean, "full_name": string, "passport_number": string, "ref_number": string }',
  ].join("\n");

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { text: prompt },
              {
                inlineData: {
                  mimeType: "image/png",
                  data: pngBuffer.toString("base64"),
                },
              },
            ],
          },
        ],
        generationConfig: {
          temperature: 0,
          responseMimeType: "application/json",
        },
      }),
    });
    if (!resp.ok) return null;
    const payload = await resp.json();
    const raw = payload?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    if (!raw) return null;
    const parsed = JSON.parse(raw.replace(/^```json\s*/i, "").replace(/```$/i, "").trim());
    if (!parsed || parsed.readable === false) return null;
    return {
      full_name: cleanVisaName(parsed.full_name || ""),
      passport_number: cleanAlnumToken(parsed.passport_number || "", 6, 12),
      ref_number: (String(parsed.ref_number || "").match(/\b(\d{7,14})\b/) || [])[1] || "",
      mrz_verified: false,
    };
  } catch (err) {
    console.warn("[VisaAI] Gemini fallback failed:", err.message);
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Extract Name, Passport No., and Ref. No. from a single Visa page (embedded text + OCR fallback).
 */
async function extractVisaFromPage({ text = "", pngBuffer = null, renderPng = null }) {
  let state = {
    full_name: "",
    passport_number: "",
    ref_number: "",
    mrz_verified: false,
    mrz_name_verified: false,
    isComplete: false,
  };
  let source = "pdf_text";

  // 1. Fast path: embedded PDF text extracted by MuPDF
  if (text && text.trim().length > 20) {
    state = mergeVisaFields(state, parseVisaText(text));
    if (state.isComplete) {
      return { ...state, source };
    }
  }

  // 2. Render PNG lazily if embedded text was absent/incomplete
  let imgBuf = pngBuffer;
  if (!imgBuf && typeof renderPng === "function") {
    imgBuf = await renderPng();
  }
  if (!imgBuf) {
    return { ...state, source };
  }

  source = "visa_ocr";
  const meta = await sharp(imgBuf).metadata();
  const w = meta.width || 0;
  const h = meta.height || 0;

  if (w > 200 && h > 200) {
    // Pass A: Bottom MRZ strip via OCR-B (without contrast stretching that boosts background artifacts)
    const mrzTop = Math.max(0, Math.round(h * 0.78));
    const mrzH = Math.min(h - mrzTop, Math.round(h * 0.16));
    if (mrzH >= 40) {
      const mrzCrop = await sharp(imgBuf)
        .extract({ left: 0, top: mrzTop, width: w, height: mrzH })
        .png()
        .toBuffer();
      const mrzText = await recognizeText(mrzCrop, {
        lang: "ocrb",
        psm: "6",
        whitelist: MRZ_WHITELIST,
      });
      const mrzOnly = parseVisaMrz(mrzText);
      state = mergeVisaFields(state, {
        ...mrzOnly,
        mrz_name_verified: Boolean(mrzOnly.full_name),
      });
    }
  }

  // Pass B: Clean full-page ENG OCR (preserving table alignment & keeping watermarks faint)
  if (!state.isComplete) {
    const cleanFull = await sharp(imgBuf)
      .rotate()
      .resize({ height: 2400, withoutEnlargement: true })
      .png()
      .toBuffer();
    const cleanText = await recognizeText(cleanFull, { lang: "eng", psm: "6" });
    state = mergeVisaFields(state, parseVisaText(cleanText));
  }

  // Pass C: High-contrast normalized fallback for dim/low-contrast scanned PDFs
  if (!state.isComplete) {
    const enhancedFull = await sharp(imgBuf)
      .rotate()
      .resize({ height: 2200, withoutEnlargement: true })
      .grayscale()
      .normalize()
      .png()
      .toBuffer();
    const enhancedText = await recognizeText(enhancedFull, { lang: "eng", psm: "6" });
    state = mergeVisaFields(state, parseVisaText(enhancedText));
  }

  // Pass D: Optional Gemini Vision rescue
  if (!state.isComplete && isAiRescueEnabled()) {
    const aiData = await rescueVisaWithGemini(imgBuf);
    if (aiData) {
      state = mergeVisaFields(state, aiData);
      source = "gemini_rescue";
    }
  }

  return { ...state, source };
}

module.exports = {
  parseVisaMrz,
  parseVisaText,
  cleanVisaName,
  extractVisaFromPage,
};
