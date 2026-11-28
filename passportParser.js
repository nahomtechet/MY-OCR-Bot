const {
  prepareBaseImage,
  prepareRotatedImage,
  renderPassImage,
  splitMrzIntoLineBuffers,
} = require("./imagePreprocessor");
const { recognizeText } = require("./ocrService");
const { isAiRescueEnabled, rescueWithGeminiVision } = require("./aiRescue");

const MRZ_WHITELIST = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789<";

// Load the robust MRZ & VIZ parsers (bundled in ./lib for standalone deploys, with monorepo fallback)
function loadBundledParserModule(moduleName) {
  const candidates = [
    `./lib/${moduleName}`,
    `../../1.6.7_0/js/${moduleName}`,
    `../1.6.7_0/js/${moduleName}`,
  ];
  let lastErr = null;
  for (const relPath of candidates) {
    try {
      return require(relPath);
    } catch (err) {
      lastErr = err;
    }
  }
  console.error(`Warning: Could not load ${moduleName}:`, lastErr?.message || "not found");
  return null;
}

const Mrz = loadBundledParserModule("mrz.js");
const Parser = loadBundledParserModule("parser.js");

/**
 * Generate a 10-digit random phone number strictly starting with 09
 */
function generateEthiopianPhone() {
  const random8Digits = Math.floor(10000000 + Math.random() * 90000000).toString();
  return `09${random8Digits}`;
}

/**
 * Format ISO date (YYYY-MM-DD) or YYMMDD into DD/MM/YYYY
 */
function formatDobToDDMMYYYY(dobStr) {
  if (!dobStr) return "";
  const clean = String(dobStr).trim();

  if (/^\d{2}\/\d{2}\/\d{4}$/.test(clean)) {
    return clean;
  }

  const isoMatch = clean.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (isoMatch) {
    const [, yyyy, mm, dd] = isoMatch;
    return `${dd}/${mm}/${yyyy}`;
  }

  const yymmddMatch = clean.match(/^(\d{2})(\d{2})(\d{2})$/);
  if (yymmddMatch) {
    const [, yy, mm, dd] = yymmddMatch;
    const currentYY = new Date().getFullYear() % 100;
    const century = parseInt(yy, 10) > currentYY ? "19" : "20";
    return `${dd}/${mm}/${century}${yy}`;
  }

  return clean;
}

/**
 * Check expiry status (expired or expiring within 180 days)
 */
function evaluateExpiryWarning(isoExpiry) {
  if (!isoExpiry || !/^\d{4}-\d{2}-\d{2}$/.test(isoExpiry)) {
    return { expiry_date: "", isExpired: false, expiresSoon: false };
  }
  const formatted = formatDobToDDMMYYYY(isoExpiry);
  const expMs = Date.parse(`${isoExpiry}T00:00:00Z`);
  if (!Number.isFinite(expMs)) {
    return { expiry_date: formatted, isExpired: false, expiresSoon: false };
  }
  const nowMs = Date.now();
  const sixMonthsMs = 180 * 24 * 60 * 60 * 1000;
  return {
    expiry_date: formatted,
    isExpired: expMs < nowMs,
    expiresSoon: expMs >= nowMs && expMs - nowMs <= sixMonthsMs,
  };
}

/**
 * Normalize gender to M or F, returning "" if unrecognized
 */
function normalizeGender(genderRaw) {
  if (!genderRaw) return "";
  const g = String(genderRaw).trim().toUpperCase();
  if (g === "F" || g === "FEMALE" || g === "FEMININ" || g === "FEMININE") return "F";
  if (g === "M" || g === "MALE" || g === "MASCULIN" || g === "MASCULINE") return "M";
  return "";
}

/**
 * ICAO 9303 check-digit calculation
 */
function icaoCheckDigit(str) {
  const weights = [7, 3, 1];
  let sum = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    let val = 0;
    if (ch >= "0" && ch <= "9") val = ch.charCodeAt(0) - 48;
    else if (ch >= "A" && ch <= "Z") val = ch.charCodeAt(0) - 55;
    else val = 0;
    sum += val * weights[i % 3];
  }
  return String(sum % 10);
}

const CONFUSION_MAP = {
  "0": ["O", "D", "Q"],
  "O": ["0", "D", "Q"],
  "D": ["0", "O"],
  "Q": ["0", "O"],
  "1": ["I", "L", "7"],
  "I": ["1", "L"],
  "L": ["1", "I"],
  "2": ["Z"],
  "Z": ["2"],
  "5": ["S"],
  "S": ["5"],
  "6": ["G"],
  "G": ["6"],
  "8": ["B", "9", "3", "6", "0"],
  "B": ["8", "3"],
  "9": ["8", "4"],
  "3": ["8", "B"],
  "4": ["A", "9"],
  "7": ["1", "T"],
};

const DIGIT_CONFUSION_MAP = {
  "O": ["0"], "D": ["0"], "Q": ["0"],
  "I": ["1"], "L": ["1"], "Z": ["2"],
  "S": ["5"], "G": ["6"], "B": ["8"],
  "8": ["9", "3", "6", "0"],
  "9": ["8", "4"],
  "3": ["8", "5"],
  "5": ["3", "6"],
  "6": ["5", "8", "0"],
  "0": ["8", "6"],
  "1": ["7", "4"],
  "7": ["1"],
  "4": ["9", "1"],
  "2": ["7"],
};

/**
 * Confusion-pair solver for TD3 MRZ Line 2 fields:
 * When a check digit fails by 1 visual substitution, find the unique mathematically valid fix.
 */
function solveMrzLine2WithConfusionMatrix(rawText) {
  if (!rawText) return null;
  const lines = String(rawText)
    .split(/\r?\n/)
    .map((l) => l.trim().toUpperCase().replace(/\s+/g, ""))
    .filter(Boolean);

  for (const line of lines) {
    // Look for approximate TD3 Line 2 starting near passport + nationality + digits
    const m = line.match(/^([A-Z0-9<]{9})([0-9OQDLISB])([A-Z0-9<]{3})([0-9OQDLISGB]{6})([0-9OQDLISB])([MF<])([0-9OQDLISGB]{6})([0-9OQDLISB])/);
    if (!m) continue;

    let [, passRaw, passChkRaw, natRaw, dobRaw, dobChkRaw, sexRaw, expRaw, expChkRaw] = m;
    const toDigit = (c) => ({ O: "0", Q: "0", D: "0", I: "1", L: "1", S: "5", B: "8", G: "6" }[c] || c);
    const passChk = toDigit(passChkRaw);
    const dobChk = toDigit(dobChkRaw);
    const expChk = toDigit(expChkRaw);
    const nat = natRaw.replace(/0/g, "O").replace(/1/g, "I");

    // 1. Solve Passport Number against passChk (only accept unique valid solution)
    let solvedPass = passRaw.replace(/</g, "");
    let passVerified = /^\d$/.test(passChk) && icaoCheckDigit(passRaw) === passChk;
    if (!passVerified && /^\d$/.test(passChk)) {
      const candidates = new Set();
      // Try 1-character confusion substitutions across the 9-char slot
      for (let i = 0; i < passRaw.length; i++) {
        const alts = CONFUSION_MAP[passRaw[i]] || [];
        for (const alt of alts) {
          const cand = passRaw.slice(0, i) + alt + passRaw.slice(i + 1);
          if (icaoCheckDigit(cand) === passChk) {
            const trimmed = cand.replace(/</g, "");
            if (nat === "ETH" && !/^E[PQ0-9]\d{7}$/.test(trimmed)) continue;
            if (/^[A-Z0-9]{6,9}$/.test(trimmed) && /\d{5,}/.test(trimmed)) {
              candidates.add(trimmed);
            }
          }
        }
      }
      if (candidates.size === 1) {
        solvedPass = Array.from(candidates)[0];
        passVerified = true;
      }
    }
    if (nat === "ETH" && /^[O0QD](\d{7,8})$/.test(solvedPass)) {
      solvedPass = "E" + solvedPass.slice(1);
    }

    // 2. Solve DOB against dobChk (must be valid MM 01..12, DD 01..31, unique solution)
    const dobBase = dobRaw.split("").map(toDigit).join("");
    const isValidYYMMDD = (s) => {
      if (!/^\d{6}$/.test(s)) return false;
      const mm = parseInt(s.slice(2, 4), 10);
      const dd = parseInt(s.slice(4, 6), 10);
      return mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31;
    };

    let solvedDob = dobBase;
    let dobVerified = /^\d$/.test(dobChk) && isValidYYMMDD(dobBase) && icaoCheckDigit(dobBase) === dobChk;
    if (!dobVerified && /^\d$/.test(dobChk)) {
      const dobCands = new Set();
      for (let i = 0; i < 6; i++) {
        const alts = DIGIT_CONFUSION_MAP[dobBase[i]] || [];
        for (const alt of alts) {
          const cand = dobBase.slice(0, i) + alt + dobBase.slice(i + 1);
          if (isValidYYMMDD(cand) && icaoCheckDigit(cand) === dobChk) {
            dobCands.add(cand);
          }
        }
      }
      if (dobCands.size === 1) {
        solvedDob = Array.from(dobCands)[0];
        dobVerified = true;
      }
    }

    // 3. Solve Expiry against expChk
    const expBase = expRaw.split("").map(toDigit).join("");
    let solvedExp = expBase;
    let expiryVerified = /^\d$/.test(expChk) && isValidYYMMDD(expBase) && icaoCheckDigit(expBase) === expChk;
    if (!expiryVerified && /^\d$/.test(expChk)) {
      const expCands = new Set();
      for (let i = 0; i < 6; i++) {
        const alts = DIGIT_CONFUSION_MAP[expBase[i]] || [];
        for (const alt of alts) {
          const cand = expBase.slice(0, i) + alt + expBase.slice(i + 1);
          if (isValidYYMMDD(cand) && icaoCheckDigit(cand) === expChk) {
            expCands.add(cand);
          }
        }
      }
      if (expCands.size === 1) {
        solvedExp = Array.from(expCands)[0];
        expiryVerified = true;
      }
    }

    if (passVerified || dobVerified) {
      const isoDob = solvedDob.length === 6 && isValidYYMMDD(solvedDob)
        ? (() => {
            const yy = parseInt(solvedDob.slice(0, 2), 10);
            const c = yy > (new Date().getFullYear() % 100) ? "19" : "20";
            return `${c}${solvedDob.slice(0, 2)}-${solvedDob.slice(2, 4)}-${solvedDob.slice(4, 6)}`;
          })()
        : "";
      const isoExp = solvedExp.length === 6 && isValidYYMMDD(solvedExp)
        ? `20${solvedExp.slice(0, 2)}-${solvedExp.slice(2, 4)}-${solvedExp.slice(4, 6)}`
        : "";

      return {
        passport_number: solvedPass,
        confirm_passport_number: solvedPass,
        passport_format_valid: true,
        date_of_birth: isoDob,
        mrz_raw_dob: isoDob,
        passport_expiry_date: isoExp,
        gender: sexRaw === "F" ? "female" : sexRaw === "M" ? "male" : "",
        nationality: nat,
        pass_verified: passVerified,
        dob_verified: dobVerified,
        expiry_verified: expiryVerified,
        mrz_verified: Boolean(passVerified && dobVerified && expiryVerified),
        confidence: passVerified && dobVerified ? 95 : 75,
      };
    }
  }
  return null;
}

/**
 * Strip trailing chevron OCR noise (e.g., '<' misread as K, S, C, E, L, X) from words
 */
function stripTrailingChevronNoise(word) {
  let w = String(word || "").toUpperCase().trim();
  if (w.length < 4) return w;
  w = w.replace(/([A-Z]{3,})K{2,}$/, "$1");
  w = w.replace(/([A-Z]{3,})L{2,}$/, "$1");
  w = w.replace(/([A-Z]{3,})C{2,}$/, "$1");
  w = w.replace(/([A-Z]{3,})S{2,}$/, "$1");
  w = w.replace(/([A-Z]{3,})X{2,}$/, "$1");
  return w;
}

/**
 * Collect valid uppercase VIZ words across raw OCR passes for chevron disambiguation
 */
function collectVizWords(rawTexts) {
  const vizWordSet = new Set();
  for (const rawText of rawTexts) {
    if (!rawText) continue;
    for (const rl of String(rawText).split(/\r?\n/)) {
      const compact = rl.replace(/\s+/g, "").toUpperCase();
      if (
        compact.includes("<<") ||
        (compact.match(/</g) || []).length >= 2 ||
        (compact.length >= 24 && /^P[P<Q0OACGKR]?ETH[A-Z]{2,}/i.test(compact))
      ) {
        continue;
      }
      const segs = rl.includes("/") ? rl.split("/") : [rl];
      for (const seg of segs) {
        const matches = seg.toUpperCase().match(/\b[A-Z]{3,16}\b/g) || [];
        for (const w of matches) {
          const cw = stripTrailingChevronNoise(w);
          if (cw.length >= 3) vizWordSet.add(cw);
        }
      }
    }
  }
  return vizWordSet;
}

function matchesVizWordClose(candidate, vizWordSet) {
  if (!candidate || candidate.length < 4) return false;
  if (vizWordSet.has(candidate)) return true;
  for (const vw of vizWordSet) {
    if (vw.length !== candidate.length) continue;
    let diffs = 0;
    for (let i = 0; i < vw.length; i++) {
      if (vw[i] !== candidate[i]) diffs++;
      if (diffs > 1) break;
    }
    if (diffs <= 1) return true;
  }
  return false;
}

/**
 * Heal chevron-corrupted MRZ name tokens using printed VIZ words
 */
function healNamesWithVizWords(finalData, rawTexts) {
  if (!finalData || (!finalData.first_name && !finalData.last_name)) return finalData;
  const vizWordSet = collectVizWords(rawTexts);
  if (vizWordSet.size === 0) return finalData;

  const healTokens = (str) =>
    String(str || "")
      .split(/\s+/)
      .filter(Boolean)
      .map((rawTok) => {
        const tok = stripTrailingChevronNoise(rawTok);
        if (
          tok.length >= 5 &&
          !vizWordSet.has(tok) &&
          /^[SKCELX]/.test(tok) &&
          matchesVizWordClose(tok.slice(1), vizWordSet)
        ) {
          return tok.slice(1);
        }
        if (tok.length >= 4 && !vizWordSet.has(tok) && /[SKCELX56]$/.test(tok)) {
          for (const vw of vizWordSet) {
            if (vw.length >= 3 && tok.length > vw.length && tok.length <= vw.length + 8 && tok.startsWith(vw)) {
              const tail = tok.slice(vw.length);
              if (/^[SKCELX56]+$/.test(tail)) return vw;
            }
          }
        }
        if (tok.length >= 6 && !vizWordSet.has(tok)) {
          for (let splitIdx = 3; splitIdx <= tok.length - 2; splitIdx++) {
            if (/^[SKCELX]$/.test(tok[splitIdx])) {
              const leftPart = tok.slice(0, splitIdx);
              const rightPart = stripTrailingChevronNoise(tok.slice(splitIdx + 1));
              if (rightPart.length >= 3 && (vizWordSet.has(leftPart) || vizWordSet.has(rightPart))) {
                let cleanRight = rightPart;
                if (!vizWordSet.has(cleanRight)) {
                  for (const vw of vizWordSet) {
                    if (
                      vw.length >= 3 &&
                      cleanRight.length > vw.length &&
                      cleanRight.startsWith(vw) &&
                      /^[SKCELX56]+$/.test(cleanRight.slice(vw.length))
                    ) {
                      cleanRight = vw;
                      break;
                    }
                  }
                }
                return `${leftPart} ${cleanRight}`;
              }
            }
          }
        }
        return tok;
      })
      .join(" ");

  if (finalData.first_name) {
    const healedFirst = healTokens(finalData.first_name);
    if (healedFirst !== finalData.first_name) {
      finalData.first_name = healedFirst;
      finalData.mrz_given_name = healedFirst;
    }
  }
  if (finalData.last_name) {
    const healedLast = healTokens(finalData.last_name);
    if (healedLast !== finalData.last_name) {
      finalData.last_name = healedLast;
      finalData.mrz_surname = healedLast;
    }
  }
  if (finalData.first_name || finalData.last_name) {
    finalData.full_name = `${finalData.first_name || ""} ${finalData.last_name || ""}`.trim();
  }
  return finalData;
}

function hasAnyPassportField(d) {
  return Boolean(
    d &&
      (d.passport_number || d.full_name || d.first_name || d.last_name || d.date_of_birth || d.gender)
  );
}

function checkPassportCandidateFormat(val, countryHint = "") {
  const clean = String(val || "").trim().toUpperCase();
  if (!clean) return false;
  if (Mrz && typeof Mrz.validatePassportNumberFormat === "function") {
    const res = Mrz.validatePassportNumberFormat(clean, countryHint, "P");
    return Boolean(res && typeof res === "object" ? res.valid : res);
  }
  return /^(?:[A-Z]{1,2}\d{6,8}|[A-Z]\d[A-Z]\d{6}|\d{2}[A-Z]{2}\d{5}|\d{7,9})$/.test(clean);
}

function reconcileNameWords(baseName, incName) {
  const curWords = String(baseName || "").trim().split(/\s+/).filter(Boolean);
  const incWords = String(incName || "").trim().split(/\s+/).filter(Boolean);
  if (curWords.length === 0) return incWords.join(" ");
  if (incWords.length === 0) return curWords.join(" ");

  if (curWords.length === 1 && incWords.length === 2) {
    const joinedInc = incWords.join("").toUpperCase();
    const singleCur = curWords[0].toUpperCase();
    if (
      singleCur === joinedInc ||
      (singleCur.length === joinedInc.length + 1 &&
        singleCur.startsWith(incWords[0].toUpperCase()) &&
        singleCur.endsWith(incWords[1].toUpperCase()))
    ) {
      return incWords.join(" ");
    }
  }
  if (incWords.length === 1 && curWords.length === 2) {
    const joinedCur = curWords.join("").toUpperCase();
    const singleInc = incWords[0].toUpperCase();
    if (
      singleInc === joinedCur ||
      (singleInc.length === joinedCur.length + 1 &&
        singleInc.startsWith(curWords[0].toUpperCase()) &&
        singleInc.endsWith(curWords[1].toUpperCase()))
    ) {
      return curWords.join(" ");
    }
  }
  if (curWords.length !== incWords.length) {
    return incWords.length > curWords.length ? incWords.join(" ") : curWords.join(" ");
  }

  const out = [];
  for (let i = 0; i < curWords.length; i++) {
    const w1 = curWords[i].toUpperCase();
    const w2 = incWords[i].toUpperCase();
    if (w1 === w2) {
      out.push(w1);
    } else if (w2.length === w1.length + 1 && /^[SKCELXH]/.test(w2) && w2.slice(1) === w1 && w1.length >= 4) {
      out.push(w1);
    } else if (w1.length === w2.length + 1 && /^[SKCELXH]/.test(w1) && w1.slice(1) === w2 && w2.length >= 4) {
      out.push(w2);
    } else if (w2.length > w1.length && w2.startsWith(w1) && /^[SKCELX56]{1,6}$/.test(w2.slice(w1.length)) && w1.length >= 3) {
      out.push(w1);
    } else if (w1.length > w2.length && w1.startsWith(w2) && /^[SKCELX56]{1,6}$/.test(w1.slice(w2.length)) && w2.length >= 3) {
      out.push(w2);
    } else {
      out.push(w1);
    }
  }
  return out.join(" ");
}

function mergeExtracted(base, incoming) {
  if (!incoming) return base || {};
  if (!base) return { ...incoming };
  const res = { ...base };
  const countryContext =
    (incoming.mrz_verified ? incoming.nationality : "") ||
    (base.mrz_verified ? base.nationality : "") ||
    incoming.nationality ||
    base.nationality ||
    "";

  for (const [k, v] of Object.entries(incoming)) {
    if (v === undefined || v === null || !String(v).trim()) continue;
    if (typeof v === "boolean" || typeof v === "number" || Array.isArray(v) || typeof v === "object") continue;

    if (k === "gender") {
      const normG = String(v).trim().toLowerCase();
      if (normG !== "male" && normG !== "female" && normG !== "m" && normG !== "f") continue;
    }

    const curVal = res[k];
    if (!curVal || !String(curVal).trim()) {
      res[k] = v;
      continue;
    }

    if (k === "passport_number" || k === "confirm_passport_number") {
      const isShiftedSlice = (val) =>
        /^[A-Z]\d+[A-Z]/i.test(String(val || "").trim()) &&
        !/^\d{2}[A-Z]{2}\d{5}$/i.test(String(val || "").trim());
      const curFormatValid =
        !isShiftedSlice(curVal) &&
        (base.passport_format_valid !== undefined
          ? Boolean(base.passport_format_valid) && checkPassportCandidateFormat(curVal, countryContext)
          : checkPassportCandidateFormat(curVal, countryContext));
      const incFormatValid =
        !isShiftedSlice(v) &&
        (incoming.passport_format_valid !== undefined
          ? Boolean(incoming.passport_format_valid) && checkPassportCandidateFormat(v, countryContext)
          : checkPassportCandidateFormat(v, countryContext));

      if (incFormatValid && !curFormatValid) {
        res[k] = v;
        res.passport_format_valid = true;
      } else if (incoming.pass_verified && incFormatValid && (!base.pass_verified || !curFormatValid)) {
        res[k] = v;
        res.passport_format_valid = true;
      } else if (
        incoming.mrz_verified &&
        !base.mrz_verified &&
        incFormatValid &&
        (!curFormatValid || (incoming.confidence || 0) >= (base.confidence || 0))
      ) {
        res[k] = v;
        res.passport_format_valid = true;
      } else if (!base.pass_verified && incFormatValid && (incoming.confidence || 0) > (base.confidence || 0)) {
        res[k] = v;
        res.passport_format_valid = true;
      }
    } else if (k === "date_of_birth") {
      const baseClean = Boolean(base.dob_verified && !base.dob_mutated);
      const incClean = Boolean(incoming.dob_verified && !incoming.dob_mutated);
      if (incClean && !baseClean) {
        res[k] = v;
        res.dob_mutated = false;
      } else if (incClean && baseClean && incoming.mrz_verified && !base.mrz_verified) {
        res[k] = v;
        res.dob_mutated = false;
      } else if (!base.dob_verified && incoming.dob_verified) {
        res[k] = v;
        res.dob_mutated = Boolean(incoming.dob_mutated);
      } else if (!base.dob_verified && (incoming.confidence || 0) > (base.confidence || 0)) {
        res[k] = v;
      }
    } else if (k === "passport_expiry_date" || k === "expiry_date") {
      const baseCleanExp = Boolean(base.expiry_verified && !base.expiry_mutated);
      const incCleanExp = Boolean(incoming.expiry_verified && !incoming.expiry_mutated);
      if (incCleanExp && !baseCleanExp) {
        res[k] = v;
        res.expiry_mutated = false;
      } else if (incCleanExp && baseCleanExp && incoming.mrz_verified && !base.mrz_verified) {
        res[k] = v;
        res.expiry_mutated = false;
      } else if (incoming.expiry_verified && !base.expiry_verified) {
        res[k] = v;
        res.expiry_mutated = Boolean(incoming.expiry_mutated);
      }
    } else if (k === "gender" || k === "nationality") {
      const incMrzAuth = Boolean(incoming.mrz_verified || incoming.pass_verified || incoming.dob_verified);
      const baseMrzAuth = Boolean(base.mrz_verified || base.pass_verified || base.dob_verified);
      const shouldUpgradeGender =
        k === "gender" &&
        ((incoming.mrz_verified && !base.mrz_verified) ||
          (incoming.dob_verified && !base.dob_verified));
      if (
        (incMrzAuth && !baseMrzAuth) ||
        shouldUpgradeGender ||
        (k === "nationality" && String(v) === "ETH" && String(curVal) !== "ETH")
      ) {
        res[k] = v;
      }
    } else if (k === "last_name") {
      if (incoming.mrz_name_verified && !base.mrz_name_verified) {
        res.last_name = v;
        res.mrz_surname = incoming.mrz_surname || v;
      } else if (incoming.mrz_name_verified && base.mrz_name_verified) {
        res.last_name = reconcileNameWords(curVal, v);
        res.mrz_surname = res.last_name;
      } else if (!base.mrz_name_verified && incoming.field_sources?.last_name === "viz" && String(v).trim().length >= 3) {
        res.last_name = v;
      }
    } else if (k === "first_name") {
      const curWords = String(curVal).trim().split(/\s+/).filter(Boolean);
      const incWords = String(v).trim().split(/\s+/).filter(Boolean);
      if (incoming.mrz_name_verified && !base.mrz_name_verified) {
        res.first_name = v;
        res.mrz_given_name = incoming.mrz_given_name || v;
      } else if (incoming.mrz_name_verified && base.mrz_name_verified) {
        res.first_name = reconcileNameWords(curVal, v);
        res.mrz_given_name = res.first_name;
      } else if (
        !base.mrz_name_verified &&
        ((curWords.length === 1 && incWords.length >= 2) ||
          (incoming.field_sources?.first_name === "viz" && incWords.length >= curWords.length))
      ) {
        res.first_name = v;
      }
    }
  }

  res.passport_format_valid =
    !/^[A-Z]\d+[A-Z]/i.test(String(res.passport_number || "").trim()) &&
    checkPassportCandidateFormat(res.passport_number, res.nationality || countryContext);
  res.pass_verified = Boolean((base.pass_verified || incoming.pass_verified) && res.passport_format_valid);
  res.dob_verified = Boolean(base.dob_verified || incoming.dob_verified);
  res.expiry_verified = Boolean(base.expiry_verified || incoming.expiry_verified);
  res.mrz_name_verified = Boolean(base.mrz_name_verified || incoming.mrz_name_verified);
  res.mrz_verified = Boolean(res.pass_verified && res.dob_verified && res.expiry_verified && !res.dob_mutated);
  res.ambiguous_passport_prefix = Boolean((base.ambiguous_passport_prefix || incoming.ambiguous_passport_prefix) && !res.pass_verified);

  if (res.first_name || res.last_name) {
    res.full_name = `${res.first_name || ""} ${res.last_name || ""}`.trim();
  }
  return res;
}

/**
 * Repair Ethiopian passport number OCR confusions (e.g. O or 0 misread for E)
 */
function repairEthiopianPassportNumber(rawPass, ocrText = "", nationalityHint = "", isPassVerified = false) {
  let pass = String(rawPass || "").toUpperCase().trim();
  const isEth =
    !nationalityHint ||
    /^ETH/i.test(String(nationalityHint)) ||
    /\bETH(?:IOPIA|IOPIAN)?\b/i.test(ocrText);

  if (pass && isEth) {
    if (/^[O0QD](\d{7,8})$/.test(pass)) {
      pass = "E" + pass.slice(1);
    } else if (/^[O0QD]P(\d{6,7})$/.test(pass)) {
      pass = "EP" + pass.slice(2);
    }
  }

  if (ocrText && (!pass || !isPassVerified)) {
    const visualMatch = ocrText.match(/\b(E\d{8}|EP\d{7})\b/i);
    if (visualMatch && (!pass || /^[O0QDE]P?\d{6,8}$/i.test(pass))) {
      pass = visualMatch[1].toUpperCase();
    }
  }

  return pass;
}

function fallbackParseMrz(text) {
  if (!text) return null;
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim().toUpperCase().replace(/\s+/g, ""))
    .filter(Boolean);

  const line1 = lines.find((l) => /^[P][<A-Z0-9][A-Z<]{2,}/.test(l) && l.includes("<<"));
  const line2 = lines.find((l) => /^[A-Z0-9<]{9}[0-9<][A-Z<]{3}[0-9]{6}[0-9<][MF<][0-9]{6}/.test(l));

  if (!line1 && !line2) return null;

  let surname = "";
  let givenNames = "";
  if (line1) {
    const body = line1.replace(/^P[<A-Z0-9][A-Z]{3}/, "");
    const parts = body.split("<<");
    surname = (parts[0] || "").replace(/</g, " ").trim();
    givenNames = (parts[1] || "").replace(/</g, " ").trim();
  }

  let passportNo = "";
  let dob = "";
  let gender = "";

  if (line2) {
    passportNo = line2.slice(0, 9).replace(/</g, "").trim();
    const rawDob = line2.slice(13, 19);
    dob = formatDobToDDMMYYYY(rawDob);
    gender = normalizeGender(line2.charAt(20));
  }

  return {
    first_name: givenNames,
    last_name: surname,
    full_name: `${givenNames} ${surname}`.trim(),
    passport_number: passportNo,
    gender,
    date_of_birth: dob,
  };
}

function isCompletePassportData(data) {
  if (!data) return false;

  const fullName = String(data.full_name || "").trim();
  const passportNo = String(data.passport_number || "").trim();
  const gender = String(data.gender || "").trim();
  const dob = String(data.date_of_birth || "").trim();

  const hasValidName =
    fullName.length >= 3 &&
    fullName !== "NOT DETECTED" &&
    fullName.replace(/[^A-Z]/gi, "").length >= 3;

  const hasValidPassportNo =
    /^[A-Z0-9]{6,12}$/.test(passportNo) &&
    /\d{4,}/.test(passportNo);

  const hasValidGender = gender === "M" || gender === "F";

  let hasValidDob = false;
  const dobMatch = dob.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (dobMatch) {
    const day = parseInt(dobMatch[1], 10);
    const month = parseInt(dobMatch[2], 10);
    hasValidDob = month >= 1 && month <= 12 && day >= 1 && day <= 31;
  }

  return hasValidName && hasValidPassportNo && hasValidGender && hasValidDob;
}

function finalizeMergedPassportData(rawMerged, combinedOcrText = "", source = "local_ocr") {
  const data = rawMerged ? { ...rawMerged } : {};

  if (Parser && typeof Parser.splitAndNormalizePassportNames === "function" && (data.first_name || data.last_name || data.full_name)) {
    const norm = Parser.splitAndNormalizePassportNames(data);
    data.first_name = norm.first_name || data.first_name || "";
    data.middle_name = norm.middle_name || "";
    data.last_name = norm.last_name || data.last_name || "";
    data.full_name = norm.full_name || `${data.first_name} ${data.last_name}`.trim();
  } else if (!data.full_name && (data.first_name || data.last_name || data.mrz_given_name || data.mrz_surname)) {
    const given = data.mrz_given_name || data.first_name || "";
    const surname = data.mrz_surname || data.last_name || "";
    data.full_name = `${given} ${surname}`.trim();
  }

  const repairedPassport = repairEthiopianPassportNumber(
    data.passport_number || "",
    combinedOcrText,
    data.nationality || "",
    Boolean(data.pass_verified)
  );

  const hasBlockedAmbiguity = Boolean(data.ambiguous_passport_prefix && !data.pass_verified);
  const hasBlockedDobMutation = Boolean(data.dob_mutated && !data.dob_verified);
  const expiryInfo = evaluateExpiryWarning(data.passport_expiry_date || data.mrz_raw_expiry || "");

  const output = {
    full_name: String(data.full_name || "").toUpperCase().replace(/\s+/g, " ").trim(),
    passport_number: hasBlockedAmbiguity ? "" : repairedPassport,
    gender: normalizeGender(data.gender),
    date_of_birth: hasBlockedDobMutation ? "" : formatDobToDDMMYYYY(data.date_of_birth || data.mrz_raw_dob),
    expiry_date: expiryInfo.expiry_date,
    isExpired: expiryInfo.isExpired,
    expiresSoon: expiryInfo.expiresSoon,
    mrz_verified: Boolean(data.mrz_verified),
    pass_verified: Boolean(data.pass_verified),
    dob_verified: Boolean(data.dob_verified),
    confidence: data.confidence || 0,
    source,
  };

  const isEth = /^ETH/i.test(String(data.nationality || ""));
  if (isEth && output.passport_number && !/^E[PQ0-9]\d{7}$/i.test(output.passport_number) && !output.pass_verified) {
    output.passport_number = "";
  }

  output.isComplete = isCompletePassportData(output);
  output.phone = output.isComplete ? generateEthiopianPhone() : "";
  return output;
}

/**
 * Parse raw OCR text (also runs confusion-matrix check-digit solver)
 */
function parsePassportOcrText(ocrText) {
  const texts = [ocrText || ""];
  const vizWords = collectVizWords(texts);
  let finalData = null;

  if (Mrz && typeof Mrz.parse === "function") {
    try {
      const mrzRes = Mrz.parse(ocrText, { vizWords });
      if (mrzRes && hasAnyPassportField(mrzRes)) {
        finalData = mergeExtracted(finalData, mrzRes);
      }
    } catch (err) {
      console.warn("Mrz.parse error:", err.message);
    }
  }

  if (!finalData || !finalData.pass_verified || !finalData.dob_verified) {
    const solved = solveMrzLine2WithConfusionMatrix(ocrText);
    if (solved) {
      finalData = mergeExtracted(finalData, solved);
    }
  }

  if (Parser && typeof Parser.fromPlainText === "function") {
    try {
      const vizRes = Parser.fromPlainText(ocrText, finalData || {});
      if (vizRes && hasAnyPassportField(vizRes)) {
        finalData = mergeExtracted(finalData, vizRes);
      }
    } catch (_err) {}
  }

  if (!finalData || !finalData.passport_number) {
    const fb = fallbackParseMrz(ocrText);
    if (fb) {
      finalData = mergeExtracted(finalData, fb);
    }
  }

  if (finalData) {
    healNamesWithVizWords(finalData, texts);
  }

  return finalizeMergedPassportData(finalData, ocrText || "");
}

/**
 * Pro OCR Extraction Pipeline:
 * 1. Dedicated offline OCR-B MRZ pass + line-split PSM 7 pass + ENG VIZ pass in parallel
 * 2. Red-channel + CLAHE pass if needed
 * 3. Confusion-pair check-digit solver + VIZ chevron healing
 * 4. Rotation / deskew / Sauvola fallback
 * 5. Optional Tier-2 Gemini Vision rescue (when GEMINI_API_KEY is configured)
 */
async function extractPassportFromImage(imageBuffer) {
  const baseCtx = await prepareBaseImage(imageBuffer);
  const collectedRawTexts = [];
  let finalData = null;
  let usedSource = "local_ocr";

  const absorbText = (text, opts = {}) => {
    if (!text) return;
    collectedRawTexts.push(text);
    const vizWords = collectVizWords(collectedRawTexts);

    if (Mrz && typeof Mrz.parse === "function") {
      try {
        const mrzParsed = Mrz.parse(text, { vizWords });
        if (mrzParsed && hasAnyPassportField(mrzParsed)) {
          finalData = mergeExtracted(finalData, mrzParsed);
        }
      } catch (_err) {}
    }

    if (!finalData || !finalData.pass_verified || !finalData.dob_verified) {
      const solved = solveMrzLine2WithConfusionMatrix(text);
      if (solved) {
        finalData = mergeExtracted(finalData, solved);
      }
    }

    if (opts.parseViz && Parser && typeof Parser.fromPlainText === "function") {
      try {
        const vizParsed = Parser.fromPlainText(text, finalData || {});
        if (vizParsed && hasAnyPassportField(vizParsed)) {
          finalData = mergeExtracted(finalData, vizParsed);
        }
      } catch (_err) {}
    }

    if (finalData) {
      healNamesWithVizWords(finalData, collectedRawTexts);
    }
  };

  const areNamesCorroboratedByViz = () => {
    if (!finalData || !finalData.first_name || !finalData.last_name) return false;
    const vizWordSet = collectVizWords(collectedRawTexts);
    if (vizWordSet.size === 0) return false;
    const nameTokens = `${finalData.first_name} ${finalData.last_name}`
      .toUpperCase()
      .split(/\s+/)
      .filter((t) => t.length >= 3);
    return nameTokens.length >= 2 && nameTokens.every((tok) => matchesVizWordClose(tok, vizWordSet));
  };

  const hasVerifiedComplete = () =>
    Boolean(
      finalData &&
        finalData.mrz_verified &&
        finalData.pass_verified &&
        finalData.dob_verified &&
        finalData.passport_format_valid !== false &&
        !finalData.dob_mutated &&
        !finalData.ambiguous_passport_prefix &&
        (finalData.mrz_name_verified || areNamesCorroboratedByViz()) &&
        finalData.first_name &&
        finalData.last_name &&
        normalizeGender(finalData.gender) &&
        formatDobToDDMMYYYY(finalData.date_of_birth)
    );

  // Fast exit on completely blank or uniform non-text images
  if (baseCtx.quality.contrast < 4 && baseCtx.quality.blurMetric < 4) {
    return finalizeMergedPassportData(null, "");
  }

  // --- STEP 1: Fast Pro Core (Parallel OCR-B MRZ + Line-Split PSM 7 + ENG VIZ) ---
  const [mrzCleanBuf, vizZoneBuf] = await Promise.all([
    renderPassImage(baseCtx, "mrz_clean", { bandIndex: 0 }),
    renderPassImage(baseCtx, "viz_zone"),
  ]);

  const lineBufs = await splitMrzIntoLineBuffers(mrzCleanBuf);
  const coreOcrTasks = [
    recognizeText(mrzCleanBuf, { lang: "ocrb", psm: "6", whitelist: MRZ_WHITELIST }),
    recognizeText(vizZoneBuf, { lang: "eng", psm: "6" }),
  ];

  if (lineBufs.length === 2) {
    coreOcrTasks.push(
      recognizeText(lineBufs[0], { lang: "ocrb", psm: "7", whitelist: MRZ_WHITELIST }),
      recognizeText(lineBufs[1], { lang: "ocrb", psm: "7", whitelist: MRZ_WHITELIST })
    );
  }

  const coreTexts = await Promise.all(coreOcrTasks);
  const [mrzCleanText, vizZoneText, line1Text, line2Text] = coreTexts;

  if (line1Text && line2Text) {
    absorbText(`${line1Text.trim()}\n${line2Text.trim()}`, { parseViz: false });
  }
  absorbText(mrzCleanText, { parseViz: false });
  absorbText(vizZoneText, { parseViz: true });

  const totalAlnumAfterCore = collectedRawTexts.join("").replace(/[^A-Z0-9]/gi, "").length;
  const isBlankOrNonText = !hasAnyPassportField(finalData) && totalAlnumAfterCore < 10;
  if (isBlankOrNonText) {
    return finalizeMergedPassportData(finalData, collectedRawTexts.join("\n"));
  }

  // --- STEP 2: Red-Channel + CLAHE Rescue + Secondary Band ---
  if (!hasVerifiedComplete()) {
    const mrzRedBuf = await renderPassImage(baseCtx, "mrz_red", { bandIndex: 0, useClahe: true });
    const redLineBufs = await splitMrzIntoLineBuffers(mrzRedBuf);

    const redTasks = [
      recognizeText(mrzRedBuf, { lang: "ocrb", psm: "6", whitelist: MRZ_WHITELIST }),
    ];
    if (redLineBufs.length === 2) {
      redTasks.push(
        recognizeText(redLineBufs[0], { lang: "ocrb", psm: "7", whitelist: MRZ_WHITELIST }),
        recognizeText(redLineBufs[1], { lang: "ocrb", psm: "7", whitelist: MRZ_WHITELIST })
      );
    }

    const redResults = await Promise.all(redTasks);
    if (redResults[1] && redResults[2]) {
      absorbText(`${redResults[1].trim()}\n${redResults[2].trim()}`, { parseViz: false });
    }
    absorbText(redResults[0], { parseViz: false });
  }

  if (!hasVerifiedComplete() && baseCtx.mrzBands.length > 1) {
    const band1Buf = await renderPassImage(baseCtx, "mrz_zone", { bandIndex: 1, forceEnhanced: true });
    const band1Text = await recognizeText(band1Buf, { lang: "ocrb", psm: "6", whitelist: MRZ_WHITELIST });
    absorbText(band1Text, { parseViz: false });
  }

  // --- STEP 3: Orientation Recovery (90/270/180) & Deep Fallbacks ---
  const runRotationRecovery = async () => {
    const isPortraitInput = baseCtx.width < baseCtx.height;
    const angles = isPortraitInput ? [90, 270, 180] : [180, 90, 270];

    for (const angle of angles) {
      if (hasVerifiedComplete()) break;
      const rotCtx = await prepareRotatedImage(baseCtx, angle);

      let foundAtAngle = false;
      for (const rotMode of ["mrz_clean", "mrz_red"]) {
        const rotMrzBuf = await renderPassImage(
          rotCtx,
          rotMode,
          rotMode === "mrz_red" ? { useClahe: true } : {}
        );
        const rotLines = await splitMrzIntoLineBuffers(rotMrzBuf);
        if (rotLines.length === 2) {
          const [rl1, rl2] = await Promise.all([
            recognizeText(rotLines[0], { lang: "ocrb", psm: "7", whitelist: MRZ_WHITELIST }),
            recognizeText(rotLines[1], { lang: "ocrb", psm: "7", whitelist: MRZ_WHITELIST }),
          ]);
          absorbText(`${rl1.trim()}\n${rl2.trim()}`, { parseViz: false });
        }
        const rotText = await recognizeText(rotMrzBuf, {
          lang: "ocrb",
          psm: "6",
          whitelist: MRZ_WHITELIST,
        });
        const beforeFields = hasAnyPassportField(finalData);
        absorbText(rotText, { parseViz: false });
        if (hasAnyPassportField(finalData) && (!beforeFields || finalData?.mrz_verified)) {
          foundAtAngle = true;
        }
        if (hasVerifiedComplete()) break;
      }

      if (foundAtAngle) {
        const rotVizBuf = await renderPassImage(rotCtx, "viz_zone");
        const rotVizText = await recognizeText(rotVizBuf, { lang: "eng", psm: "6" });
        absorbText(rotVizText, { parseViz: true });
        if (hasVerifiedComplete()) break;
      }
    }
  };

  let ranRotationRecovery = false;
  if (!finalData || (!finalData.passport_number && !finalData.mrz_surname && !finalData.mrz_given_name)) {
    ranRotationRecovery = true;
    await runRotationRecovery();
  }

  if (!hasVerifiedComplete()) {
    const fullEnhancedBuf = await renderPassImage(baseCtx, "enhanced_full", { forceEnhanced: true, useClahe: true });
    const fullText = await recognizeText(fullEnhancedBuf, { lang: "eng", psm: "3" });
    absorbText(fullText, { parseViz: true });
  }

  if (!hasVerifiedComplete()) {
    const sauvolaBuf = await renderPassImage(baseCtx, "sauvola_binary", { forceEnhanced: true });
    const sauvolaText = await recognizeText(sauvolaBuf, { lang: "eng", psm: "3" });
    absorbText(sauvolaText, { parseViz: true });
  }

  if (!hasVerifiedComplete() && !baseCtx.preDeskewAngle) {
    for (const skewAngle of [6, -6]) {
      if (hasVerifiedComplete()) break;
      const deskewMrzBuf = await renderPassImage(baseCtx, "mrz_clean", { rotateAngle: skewAngle, bandIndex: 0 });
      const deskewMrzText = await recognizeText(deskewMrzBuf, { lang: "ocrb", psm: "6", whitelist: MRZ_WHITELIST });
      absorbText(deskewMrzText, { parseViz: false });

      if (!hasVerifiedComplete()) {
        const deskewVizBuf = await renderPassImage(baseCtx, "viz_zone", { rotateAngle: skewAngle });
        const deskewVizText = await recognizeText(deskewVizBuf, { lang: "eng", psm: "6" });
        absorbText(deskewVizText, { parseViz: true });
      }
    }
  }

  const prelim = finalizeMergedPassportData(finalData, collectedRawTexts.join("\n"));
  if (!ranRotationRecovery && (!prelim.isComplete || !hasVerifiedComplete())) {
    await runRotationRecovery();
  }

  // Reconcile combined text through VIZ parser
  const combinedRaw = collectedRawTexts.join("\n");
  if (Parser && typeof Parser.fromPlainText === "function" && combinedRaw) {
    try {
      const reconciled = Parser.fromPlainText(combinedRaw, finalData || {});
      if (reconciled && hasAnyPassportField(reconciled)) {
        finalData = mergeExtracted(finalData, reconciled);
        healNamesWithVizWords(finalData, collectedRawTexts);
      }
    } catch (_err) {}
  }

  if (!finalData || !finalData.passport_number) {
    const fb = fallbackParseMrz(combinedRaw);
    if (fb) {
      finalData = mergeExtracted(finalData, fb);
      healNamesWithVizWords(finalData, collectedRawTexts);
    }
  }

  let output = finalizeMergedPassportData(finalData, combinedRaw, usedSource);

  // --- STEP 4: Optional Tier-2 Hybrid Gemini Vision Rescue ---
  if ((!output.isComplete || !output.mrz_verified) && isAiRescueEnabled()) {
    const aiData = await rescueWithGeminiVision(imageBuffer);
    if (aiData) {
      const aiRawText = [
        aiData.mrz_line1 || "",
        aiData.mrz_line2 || "",
        aiData.full_name ? `Name: ${aiData.full_name}` : "",
        aiData.passport_number ? `Passport No: ${aiData.passport_number}` : "",
      ]
        .filter(Boolean)
        .join("\n");

      absorbText(aiRawText, { parseViz: true });
      if (aiData.full_name && (!finalData?.first_name || !finalData?.last_name)) {
        const parts = String(aiData.full_name).trim().toUpperCase().split(/\s+/);
        if (parts.length >= 2) {
          finalData = mergeExtracted(finalData, {
            first_name: parts.slice(0, -1).join(" "),
            last_name: parts[parts.length - 1],
            full_name: aiData.full_name.toUpperCase(),
            passport_number: aiData.passport_number || "",
            gender: aiData.gender === "F" ? "female" : aiData.gender === "M" ? "male" : "",
            date_of_birth: aiData.date_of_birth ? aiData.date_of_birth.split("/").reverse().join("-") : "",
            confidence: 92,
          });
        }
      }
      usedSource = "gemini_rescue";
      output = finalizeMergedPassportData(finalData, `${combinedRaw}\n${aiRawText}`, usedSource);
    }
  }

  return output;
}

/**
 * Format the output text cleanly without labels
 */
function formatPassportResponse(data, index = null) {
  const prefix = index !== null ? `${index}.\n` : "";
  return `${prefix}${data.full_name || ""}
${data.passport_number || ""}
${data.gender || ""}
${data.date_of_birth || ""}
${data.phone || ""}`;
}

module.exports = {
  generateEthiopianPhone,
  formatDobToDDMMYYYY,
  evaluateExpiryWarning,
  normalizeGender,
  icaoCheckDigit,
  solveMrzLine2WithConfusionMatrix,
  isCompletePassportData,
  parsePassportOcrText,
  extractPassportFromImage,
  formatPassportResponse,
};
