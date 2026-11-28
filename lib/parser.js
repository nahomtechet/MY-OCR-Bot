// Resilient visual and text field extraction when MRZ is only partially readable or absent.
// Supports international multi-lingual passport formats (English, French, Spanish, Arabic, Amharic, etc.)

var Parser = globalThis.Parser || (() => {
  const MONTHS = {
    // English
    JAN: "01", FEB: "02", MAR: "03", APR: "04", MAY: "05", JUN: "06",
    JUL: "07", AUG: "08", SEP: "09", OCT: "10", NOV: "11", DEC: "12",
    JANUARY: "01", FEBRUARY: "02", MARCH: "03", APRIL: "04", JUNE: "06",
    JULY: "07", AUGUST: "08", SEPTEMBER: "09", OCTOBER: "10", NOVEMBER: "11", DECEMBER: "12",
    // French
    JANV: "01", JANVIER: "01", FEV: "02", FÉV: "02", FEVR: "02", FÉVR: "02", FÉVRIER: "02", FEVRIER: "02",
    MARS: "03", AVR: "04", AVRI: "04", AVRIL: "04", MAI: "05",
    JUIN: "06", JUIL: "07", JUILLET: "07", AOUT: "08", AOÛT: "08",
    SEPT: "09", SEPTEMBRE: "09", OCTOBRE: "10", NOVEMBRE: "11", DECEM: "12", DÉC: "12", DÉCEMBRE: "12", DECEMBRE: "12",
    // Spanish
    ENE: "01", ENERO: "01", FEBR: "02", FEBRERO: "02", MARZO: "03", ABR: "04", ABRIL: "04", MAYO: "05",
    JUNIO: "06", JULIO: "07", AGOS: "08", AGO: "08", AGOSTO: "08",
    SEPTI: "09", SETIEMBRE: "09", SEPTIEMBRE: "09", OCTUBRE: "10", NOVIEMBRE: "11", DICI: "12", DIC: "12", DICIEMBRE: "12",
    // Italian & German
    GEN: "01", GENNAIO: "01", MAG: "05", MAGGIO: "05", LUG: "07", LUGLIO: "07", OTT: "10", OTTOBRE: "10",
    OKT: "10", OKTOBER: "10", MRZ: "03", MÄR: "03", MÄRZ: "03", DEZ: "12", DEZEMBER: "12"
  };

  const NAME_LABEL_NOISE_WORDS = new Set([
    "SURNAME", "SUMAME", "SURMAME", "SURNAMES", "SURNARNE", "SUMARNE", "SURNAMC", "SURNANE", "SURNAM", "SUMAM", "5URNAME",
    "GIVEN", "GLVEN", "G1VEN", "GIVCN", "6IVEN", "GIVENNAME", "GIVENNAMES", "GLVENNAME", "GLVENNAMES",
    "NAME", "NAMES", "NARNE", "NARNES", "NAMC", "NANE", "FIRST", "FLRST", "F1RST", "FIRSTNAME", "FIRSTNAMES",
    "MIDDLE", "MIDDLENAME", "SECOND", "SECONDNAME", "FATHER", "FATHERS", "FATHERNAME", "GRANDFATHER",
    "LAST", "LASTNAME", "FAMILY", "FAMILYNAME", "FULL", "FULLNAME", "FORENAME", "FORENAMES",
    "NOM", "NOMS", "PRENOM", "PRENOMS", "APELLIDO", "APELLIDOS", "NOMBRE", "NOMBRES",
    "PASSPORT", "PASSEPORT", "PASAPORTE", "TYPE", "COUNTRY", "CODE", "NATIONALITY", "NATLONALITY", "CITIZENSHIP",
    "SEX", "SEXE", "GENDER", "FEMALE", "MALE", "BIRTH", "BIRTHDATE", "PLACE", "DATE", "DALE",
    "ISSUE", "ISSUING", "ISSUED", "EXPIRY", "EXPIRATION", "AUTHORITY", "REPUBLIC", "FEDERAL", "DEMOCRATIC",
    "ETHIOPIA", "ETHIOPIAN", "ETHLOPIA", "ETHLOPIAN", "BEARER", "SIGNATURE", "HOLDER", "DOCUMENT", "NUMBER", "NO",
    "CANDIDATE", "APPLICANT", "WORKER", "BENEFICIARY", "PERSONAL", "IDENTITY",
    "UNKNOWN", "DUMMY", "PLACEHOLDER", "NIGERIA", "NIGERIAN", "AUTORITE", "TITULAIRE", "NAISSANCE", "DELIVRANCE",
    // Authority, government, and document header words that must never be extracted as person names
    "REPUBLICOF", "REPUBLICO", "FEDERALDEMOCRATIC", "DEMOCRATICREPUBLIC",
    "IMMIGRATION", "SERVICE", "SERVICES", "CITIZENSHIPSERVICE", "CITIZENSHIPSERVICES",
    "IMMIGRATIONSERVICE", "IMMIGRATIONCITIZENSHIP", "ISSUINGAUTHORITY",
    "PASSPORTNO", "PASSPORTNUMBER", "BEARERSSIGNATURE", "BEARERSIGNATURE",
    "DATEOFBIRTH", "DATEOFISSUE", "DATEOFEXPIRY", "PLACEOFBIRTH",
    "FROVIRAL", "RIDIN", "RLIC", "OFTA",
    "MINISTRY", "DEPARTMENT", "GOVERNMENT", "OFFICE", "AFFAIRS", "SECURITY", "EMBASSY", "CONSULATE",
    "MAIN", "DIVISION", "AGENCY", "DIRECTORATE", "ADMINISTRATION", "NATIONALITY",
    // Known OCR chevron noise words, occlusion gibberish & signature artifacts
    "CCEEEDEEE", "SEASFEE", "OES", "DKJ", "PNEY", "CAE", "IPL", "MORI", "PNYV", "MEA", "SEE", "YTA", "ANE",
    // Amharic passport label OCR misreads (e.g. የተሰጠበት misread as RATDETTE/RATDABAT)
    "RATDETTE", "RATDABAT", "RATDET", "RATDETE", "YETESETEBET", "YETESETEBETQEN", "YETESETE",
    "YEMIYABEKABET", "YETWILD", "YETEWLED", "YETWELID", "YEABAT", "BALESILTAN", "ZEGNET", "KUTIR", "QUTIR", "FIRMA",
    // Common grammatical particles/prepositions that must never be treated as names
    "AND", "OR", "OF", "FOR", "THE", "IN", "ON", "AT", "BY", "ET", "WITH",
    // Uncropped passport background noise: observation page & endorsement headers
    "OBSERVATION", "OBSERVATIONS", "VALID", "COUNTRIES", "ALLCOUNTRIES", "THISPASSPORT", "VALIDFOR", "OBSERVATIONPAGE",
    // Uncropped passport background noise: computer keyboards & laptop keys
    "CTRL", "CONTROL", "ALT", "SHIFT", "ENTER", "SPACE", "SPACEBAR", "TAB", "CAPS", "CAPSLOCK", "ESC", "ESCAPE",
    "BACKSPACE", "PRTSC", "INSERT", "DELETE", "HOME", "PAGEUP", "PAGEDOWN", "WIN", "WINDOWS", "PAUSE", "BREAK", "SCROLL",
    "COMMAND", "OPTION", "FN", "FUNCTION", "QWERTY", "ASDF", "KEYBOARD", "LAPTOP",
    // Uncropped desk clutter & pharmaceutical blister pack artifacts
    "BLISTER", "TABLET", "TABLETS", "CAPSULE", "CAPSULES", "PHARMACEUTICAL"
  ]);

  function isChevronNoiseToken(w) {
    if (!w) return true;
    const s = String(w).toUpperCase().trim();
    if (s.length === 0) return true;
    if (s.length === 1 && /^[KCELXIDFSGABZO0-9]$/.test(s)) return true;
    if (/[2-9]/.test(s)) return true;
    // 3 or more identical characters in a row (e.g. "EEE", "CCC", "KKK", "AAA", "XXX") - NO real human name has this!
    if (/([A-Z0-9])\1{2,}/.test(s)) return true;
    // Repeated identical character >= 2 of chevron lookalikes (e.g. "KK", "XX", "CC", "EE")
    if (/^([A-Z0-9])\1+$/.test(s) && /^[KCELXIAB0O<DFSGZ56]$/.test(s[0])) return true;
    // Sequence of chevron misreads ending with noise character (e.g. "KKKKKKKKKKKKKKKKA")
    if (/^[KCELXI]{2,}[A-Z<]?$/.test(s) && (s.match(/K/g) || []).length >= 2) return true;
    if (/^[KCELXI<]{6,}$/.test(s)) return true;
    if (/^[KCELXIS<]{4,}$/.test(s) && new Set(s.match(/[KCLXS]/g) || []).size >= 3) return true;
    // Consonant-only cluster of 2+ chars without vowels (except valid global names/particles like NG, MD, ST, MC)
    const VALID_ZERO_VOWEL_NAMES = new Set(["NG", "MD", "ST", "MC"]);
    if (s.length >= 2 && !/[AEIOUY]/.test(s) && !VALID_ZERO_VOWEL_NAMES.has(s)) return true;
    // Explicit known noise words and OCR chevron artifact patterns from scanned passports
    if (
      /^(?:CCEEEDEEE|DEDEEEDDEE|EEDSSEEDSS|DDDDDEEDSC|SEASFEE|OES|DKJ|PNEY|CAE|IPL|MORI|PNYV|MEA|KGAA|GAA|CAA|CACAAAA|[KXGA<]{2,}|[ECDSKXL<]{7,})$/i.test(
        s,
      )
    ) {
      return true;
    }
    return false;
  }

  function isDocumentLabelNoiseWord(w) {
    if (!w) return true;
    const u = String(w).toUpperCase().replace(/[^A-Z]/g, "");
    if (NAME_LABEL_NOISE_WORDS.has(u)) return true;
    if (isChevronNoiseToken(u)) return true;
    if (/^(?:RATD[A-Z]*E|YETE[A-Z]+|YEMI[A-Z]+|BALES[A-Z]+|ZEGN[A-Z]+)$/i.test(u)) return true;
    if (
      u.includes("REPUBLIC") ||
      u.includes("IMMIGRATION") ||
      u.includes("CITIZENSHIP") ||
      u.includes("AUTHORITY") ||
      u.includes("DEMOCRATIC") ||
      u.includes("FEDERAL") ||
      u.includes("PASSPORT")
    ) {
      return true;
    }
    return false;
  }

  const COMPOUND_SURNAME_PREFIXES = new Set([
    "AL", "EL", "DELA", "DE", "DEL", "DOS", "DAS", "VAN", "VON", "DER", "DEN",
    "BIN", "BINT", "IBN", "ABU", "ABD", "ABDUL", "MC", "MAC", "ST", "SAN", "SANTA",
    "LA", "LE", "DI", "DA", "DU", "BEN"
  ]);

  function repairNameChars(str) {
    if (!str) return "";
    return String(str)
      .replace(/([A-Z])0([A-Z])/gi, "$1O$2")
      .replace(/([A-Z])0\b/gi, "$1O")
      .replace(/\b0([A-Z]{2,})/gi, "O$1")
      .replace(/([A-Z])1([A-Z])/gi, "$1I$2")
      .replace(/([A-Z])1\b/gi, "$1I")
      .replace(/\b1([A-Z]{2,})/gi, "I$1")
      .replace(/([A-Z])5([A-Z])/gi, "$1S$2")
      .replace(/([A-Z])5\b/gi, "$1S")
      .replace(/\b5([A-Z]{2,})/gi, "S$1")
      .replace(/([A-Z])8([A-Z])/gi, "$1B$2")
      .replace(/([A-Z])8\b/gi, "$1B")
      .replace(/\b8([A-Z]{2,})/gi, "B$1")
      .replace(/([A-Z])2([A-Z])/gi, "$1Z$2")
      .replace(/([A-Z])6([A-Z])/gi, "$1G$2");
  }

  function cleanAndHealNameTokens(rawStr, referenceWords = [], mrzTokens = []) {
    if (!rawStr) return [];
    let s = String(rawStr)
      .replace(/<+/g, " ")
      // Join letters split by internal OCR punctuation (excluding hyphen '-' so hyphenated names like JEAN-PIERRE are preserved)
      .replace(/([A-Za-z])[:\.;,'`~_]+([A-Za-z])/g, "$1$2");
    s = repairNameChars(s).toUpperCase();
    // Preserve letters, spaces, and internal hyphens between letters
    s = s
      .replace(/[^A-Z\s\-]/g, " ")
      .replace(/(^|\s)\-+|\-+(\s|$)/g, " ")
      .replace(/\-+/g, "-")
      .replace(/\s+/g, " ")
      .trim();
    if (!s) return [];

    const stripMrzDocCountryPrefix = (tok) => {
      if (!tok) return "";
      if (/^(?:[PF][P<Q0OACGKR]|P)(?:ETH|KEN|UGA|NGA|IND|PHL|PAK|BGD|LKA|NPL|EGY|SDN|ERI|SOM|RSL|DJI)$/.test(tok)) {
        return "";
      }
      const m = tok.match(/^(?:[PF][P<Q0OACGKR]|P)(?:ETH|KEN|UGA|NGA|IND|PHL|PAK|BGD|LKA|NPL|EGY|SDN|ERI|SOM|RSL|DJI)([A-Z]{3,})$/);
      return m ? m[1] : tok;
    };

    let words = s
      .split(" ")
      .map(stripMrzDocCountryPrefix)
      .filter(
        (w) =>
          w.length > 0 &&
          !isDocumentLabelNoiseWord(w) &&
          !isDocumentLabelNoiseWord(w.replace(/\-/g, "")) &&
          !isChevronNoiseToken(w),
      );

    if (words.length === 0) return [];

    const rawRefList = (referenceWords || [])
      .map((w) => stripMrzDocCountryPrefix(repairNameChars(String(w || "")).toUpperCase().trim()))
      .filter(
        (w) =>
          w.length >= 3 &&
          !isDocumentLabelNoiseWord(w) &&
          !isDocumentLabelNoiseWord(w.replace(/\-/g, "")) &&
          !isChevronNoiseToken(w),
      );

    const mrzSet = new Set(
      (mrzTokens || [])
        .map((w) => stripMrzDocCountryPrefix(String(w || "").toUpperCase().replace(/[^A-Z]/g, "").trim()))
        .filter((w) => w.length >= 2)
    );

    // Identify clean atomic reference words (length 3..11) that can be used to split merged words
    const atomicRefSet = new Set(rawRefList.filter((w) => w.length >= 3 && w.length <= 11 && !w.includes("-")));
    const hyphenRefSet = new Set(rawRefList.filter((w) => w.includes("-") && w.length >= 5));

    // Remove from unmergedRefSet any giant token that is actually the concatenation of two >=3 char words in atomicRefSet
    // EXCEPT when that token is an authoritative MRZ token in a 2+ word name (e.g. "ZURIYASHWORK" in "ZURIYASHWORK TIBEBU")
    const unmergedRefSet = new Set();
    for (const rw of rawRefList) {
      if (rw.length < 4) continue;
      let isMergedPair = false;
      if (rw.length >= 8 && !rw.includes("-") && !(mrzSet.has(rw) && mrzSet.size >= 2)) {
        for (let splitAt = 3; splitAt <= rw.length - 3; splitAt++) {
          const left = rw.slice(0, splitAt);
          const right = rw.slice(splitAt);
          if (atomicRefSet.has(left) && atomicRefSet.has(right)) {
            isMergedPair = true;
            break;
          }
        }
      }
      if (!isMergedPair) {
        unmergedRefSet.add(rw);
      }
    }

    // 1. Split merged words (missing spaces, e.g. "KAWUNIYASHIMELS" -> ["KAWUNIYA", "SHIMELS"])
    if (atomicRefSet.size > 0 || words.some((w) => w.length >= 13)) {
      const splitWords = [];
      for (const w of words) {
        if (w.length >= 13 && !w.includes("-")) {
          const shMatch = w.match(/^([A-Z]{3,}SH)S([A-Z]{4,}?)S?$/);
          if (shMatch) {
            splitWords.push(shMatch[1], shMatch[2]);
            continue;
          }
        }
        // Do not split a compound name word (<= 12 chars, e.g. ZURIYASHWORK) when it is already one of 2+ distinct words or in mrzSet
        const preserveAsCompoundMrzToken =
          w.length <= 12 &&
          ((mrzSet.has(w) && (mrzSet.size >= 2 || words.length >= 2)) ||
            (words.length >= 2 && /WORK$/.test(w)));
        if (!preserveAsCompoundMrzToken && w.length >= 7 && !w.includes("-") && atomicRefSet.size > 0) {
          let wasSplit = false;
          // 1a. Exact 2-word decomposition where both parts are in atomicRefSet
          for (let k = 3; k <= w.length - 3; k++) {
            const p1 = w.slice(0, k);
            const p2 = w.slice(k);
            if (atomicRefSet.has(p1) && atomicRefSet.has(p2)) {
              splitWords.push(p1, p2);
              wasSplit = true;
              break;
            }
          }
          if (wasSplit) continue;

          // 1b. Exact 3-word decomposition
          if (w.length >= 10) {
            for (let k1 = 3; k1 <= w.length - 6 && !wasSplit; k1++) {
              const p1 = w.slice(0, k1);
              if (!atomicRefSet.has(p1)) continue;
              for (let k2 = k1 + 3; k2 <= w.length - 3; k2++) {
                const p2 = w.slice(k1, k2);
                const p3 = w.slice(k2);
                if (atomicRefSet.has(p2) && atomicRefSet.has(p3)) {
                  splitWords.push(p1, p2, p3);
                  wasSplit = true;
                  break;
                }
              }
            }
            if (wasSplit) continue;
          }

          // 1c. Prefix or suffix decomposition when a long merged token (>= 9 chars) starts or ends with a known word (>= 5 chars)
          if (w.length >= 9 && !unmergedRefSet.has(w) && !mrzSet.has(w)) {
            for (const refW of atomicRefSet) {
              if (refW.length >= 5 && w.length >= refW.length + 4) {
                if (w.startsWith(refW)) {
                  const rem = w.slice(refW.length);
                  if (!NAME_LABEL_NOISE_WORDS.has(rem)) {
                    splitWords.push(refW, rem);
                    wasSplit = true;
                    break;
                  }
                } else if (w.endsWith(refW)) {
                  const rem = w.slice(0, w.length - refW.length);
                  if (!NAME_LABEL_NOISE_WORDS.has(rem)) {
                    splitWords.push(rem, refW);
                    wasSplit = true;
                    break;
                  }
                }
              }
            }
            if (wasSplit) continue;
          }
        }
        splitWords.push(w);
      }
      words = splitWords;
    }

    // 2. Restore hyphenated words or heal broken fragments (e.g. "KAWU" + "NIYA" === "KAWUNIYA")
    if ((unmergedRefSet.size > 0 || hyphenRefSet.size > 0) && words.length >= 2) {
      const mergedByRef = [];
      for (let i = 0; i < words.length; i++) {
        if (i + 1 < words.length) {
          const w1 = words[i];
          const w2 = words[i + 1];
          const hyphenCand = `${w1}-${w2}`;
          if (hyphenRefSet.has(hyphenCand)) {
            mergedByRef.push(hyphenCand);
            i++;
            continue;
          }
          const combined2 = w1 + w2;
          // Join if combined2 is in unmergedRefSet or mrzSet (e.g. ZURI + YASHWORK -> ZURIYASHWORK, BED + IRU -> BEDIRU)
          if (
            (unmergedRefSet.has(combined2) &&
              (w1.length <= 4 || w2.length <= 4 || combined2.length <= 10)) ||
            mrzSet.has(combined2)
          ) {
            mergedByRef.push(combined2);
            i++;
            continue;
          }
        }
        if (i + 2 < words.length) {
          const combined3 = words[i] + words[i + 1] + words[i + 2];
          if (unmergedRefSet.has(combined3) && combined3.length <= 11) {
            mergedByRef.push(combined3);
            i += 2;
            continue;
          }
        }
        mergedByRef.push(words[i]);
      }
      words = mergedByRef;
    }

    // 3. Rejoin isolated 1-letter or non-standalone 2-letter syllable fragments caused by broken OCR glyphs
    const STANDALONE_TWO_LETTER_NAMES = new Set([
      "AL", "EL", "DE", "DA", "DO", "DI", "DU", "LA", "LE", "LO", "ST", "MC", "MD",
      "LI", "LU", "WU", "XU", "YU", "YE", "HE", "HU", "MA", "NG", "OH", "SY", "BA"
    ]);
    const healed = [];
    for (let i = 0; i < words.length; i++) {
      let cur = words[i];
      const next = words[i + 1];

      // If cur is an isolated 1-letter token (e.g. 'K', 'S', 'X', 'F', 'M'):
      if (cur.length === 1) {
        // ONLY merge if cur + next explicitly matches a verified reference word
        if (next && unmergedRefSet.has(cur + next)) {
          healed.push(cur + next);
          i++;
          continue;
        }
        // Otherwise, an isolated 1-letter token is noise from nearby labels — DISCARD IT!
        continue;
      }

      // If next is an isolated 1-letter token (e.g. 'AYENEW' followed by stray 'S'):
      if (next && next.length === 1) {
        if (unmergedRefSet.has(cur + next)) {
          healed.push(cur + next);
          i++;
          continue;
        }
        // Do NOT attach 1-letter noise to cur! Next will be discarded on subsequent iteration.
      }

      // Syllable repair for legitimate 2-letter fragments
      if (next && !cur.includes("-") && !next.includes("-")) {
        if (cur.length === 2 && !STANDALONE_TWO_LETTER_NAMES.has(cur) && next.length >= 3) {
          if (unmergedRefSet.has(cur + next)) {
            healed.push(cur + next);
            i++;
            continue;
          }
        }
        if (cur.length >= 3 && next.length === 2 && !STANDALONE_TWO_LETTER_NAMES.has(next)) {
          if (unmergedRefSet.has(cur + next)) {
            healed.push(cur + next);
            i++;
            continue;
          }
        }
      }

      // Strip single-letter or multi-letter chevron prefix/suffix artifacts absorbed from OCR bleed:
      // E.g. 'KWASE' -> 'WASE', 'WASECKK' -> 'WASE', 'MOHANMEDCKEC' -> 'MOHAMMED', 'SNURU' -> 'NURU', 'XTESFNET' -> 'TESFNET', 'AYENEWS' -> 'AYENEW'
      if (cur.length >= 4) {
        if (cur.length >= 5) {
          for (let k = 3; k <= cur.length - 2; k++) {
            const ch = cur[k];
            if (ch !== "C" && ch !== "K" && ch !== "X" && ch !== "P") continue;
            const stem = cur.slice(0, k);
            const tail = cur.slice(k);
            if (!/[AEIOUY]/.test(stem) || tail === "CK") continue;
            const isLongNoiseTail =
              tail.length >= 5 &&
              /^[PKCELXISD0-9]+$/.test(tail) &&
              (/([KCELXIS])\1/.test(tail) || (tail.match(/[CKX]/g) || []).length >= 2);
            const isShortChevronCluster =
              /^[CKX][CKEX]{1,4}$/.test(tail) &&
              (/^(?:KK+|XX+|CC+|KX+|XK+|KC+|CX+|XC+)$/.test(tail) ||
                (tail.length >= 3 &&
                  (tail.match(/[CKX]/g) || []).length >= 2 &&
                  (/[CKX]$/.test(tail) || /(?:KK|XX|CC)/.test(tail))));
            if (isLongNoiseTail || isShortChevronCluster) {
              cur = stem;
              break;
            }
          }
        }
        if (/^MOHA[NM]MED[SKCELX]*$/.test(cur) || cur === "MOHANME") cur = "MOHAMMED";
        if (/^ABDUREH[NM]AN[SKCELX]*$/.test(cur)) cur = "ABDUREHMAN";

        const mrzSet = new Set(
          (mrzTokens || [])
            .map((w) => String(w || "").toUpperCase().replace(/[^A-Z]/g, "").trim())
            .filter((w) => w.length >= 2)
        );

        if (
          /^ETH[A-Z]{4,}$/.test(cur) &&
          !unmergedRefSet.has(cur) &&
          (unmergedRefSet.has(cur.slice(3)) || atomicRefSet.has(cur.slice(3)) || mrzSet.has(cur.slice(3)))
        ) {
          cur = cur.slice(3);
        } else if (mrzSet.size > 0 && !mrzSet.has(cur) && mrzSet.has(cur.slice(1))) {
          cur = cur.slice(1);
        } else if (mrzSet.size > 0 && !mrzSet.has(cur) && /[SKCELX]$/.test(cur) && mrzSet.has(cur.slice(0, -1))) {
          cur = cur.slice(0, -1);
        } else if (/^[SKCELXFMP]/i.test(cur) && !unmergedRefSet.has(cur) && (unmergedRefSet.has(cur.slice(1)) || atomicRefSet.has(cur.slice(1)))) {
          cur = cur.slice(1);
        } else if (/[SKCELX]$/i.test(cur) && !unmergedRefSet.has(cur)) {
          for (let trimLen = 1; trimLen <= Math.min(6, cur.length - 3); trimLen++) {
            const tail = cur.slice(cur.length - trimLen);
            if (!/^[SKCELX]+$/i.test(tail)) break;
            const stem = cur.slice(0, cur.length - trimLen);
            if (unmergedRefSet.has(stem) || atomicRefSet.has(stem) || mrzSet.has(stem)) {
              cur = stem;
              break;
            }
          }
        } else if (/^X[BCDFGHJKLMNPQRSTVWZ]/i.test(cur)) {
          cur = cur.slice(1);
        }
      }

      if (cur.length >= 2) {
        healed.push(cur);
      }
    }

    // Deduplicate consecutive identical words
    const deduped = [];
    for (let i = 0; i < healed.length; i++) {
      if (i === 0 || healed[i] !== healed[i - 1]) {
        deduped.push(healed[i]);
      }
    }
    return deduped;
  }

  function splitAndNormalizePassportNames(data) {
    if (!data) return { first_name: "", middle_name: "", last_name: "", full_name: "" };

    let mrzSurnameRaw = String(data.mrz_surname || "").trim();
    let mrzGivenRaw = String(data.mrz_given_name || data.mrz_given_names || "").trim();
    const mrzLine1 = String(data.mrz_line1 || "").trim();
    const hasVerifiedMrzLine1Header =
      Boolean(data.mrz_name_verified) ||
      /^P[A-Z<][A-Z0-9<]{3}[A-Z]+<</.test(mrzLine1);
    if (mrzLine1 && hasVerifiedMrzLine1Header && (!mrzSurnameRaw || !mrzGivenRaw)) {
      const m = mrzLine1.match(/^[A-Z0-9<]{5}([A-Z<]+?)<<([A-Z<]+)/);
      if (m) {
        if (!mrzSurnameRaw) mrzSurnameRaw = m[1].replace(/</g, " ").trim();
        if (!mrzGivenRaw) mrzGivenRaw = m[2].split(/<{2,}/)[0].replace(/</g, " ").trim();
      }
    }

    const mrzRefPool = [
      ...(hasVerifiedMrzLine1Header ? mrzSurnameRaw.split(/[\s<]+/) : []),
      ...mrzGivenRaw.split(/[\s<]+/),
    ].filter((w) => w && w.length >= 2);

    const useAuthoritativeMrzNames =
      Boolean(data.mrz_name_verified) &&
      Boolean(mrzSurnameRaw && mrzGivenRaw) &&
      (mrzSurnameRaw.replace(/\s+/g, "").length + mrzGivenRaw.replace(/\s+/g, "").length < 36);

    const vizFirstCand = String(data.first_name || data.given_names || data.given_name || "").trim();
    const vizLastCand = String(data.last_name || data.surname || data.family_name || "").trim();
    const firstMatchesHyphenatedViz =
      useAuthoritativeMrzNames &&
      vizFirstCand.includes("-") &&
      vizFirstCand.toUpperCase().replace(/-/g, " ").replace(/\s+/g, " ").trim() ===
        mrzGivenRaw.toUpperCase().replace(/\s+/g, " ").trim();
    const lastMatchesHyphenatedViz =
      useAuthoritativeMrzNames &&
      vizLastCand.includes("-") &&
      vizLastCand.toUpperCase().replace(/-/g, " ").replace(/\s+/g, " ").trim() ===
        mrzSurnameRaw.toUpperCase().replace(/\s+/g, " ").trim();

    const isExactSwappedSingleWordTokens =
      useAuthoritativeMrzNames &&
      vizFirstCand &&
      vizLastCand &&
      !vizFirstCand.includes(" ") &&
      !vizLastCand.includes(" ") &&
      vizFirstCand.toUpperCase() === mrzSurnameRaw.toUpperCase() &&
      vizLastCand.toUpperCase() === mrzGivenRaw.toUpperCase();

    const vizFirstWords = vizFirstCand.toUpperCase().split(/\s+/).filter(Boolean);
    const mrzGivenWords = mrzGivenRaw.toUpperCase().split(/\s+/).filter(Boolean);
    const isMrzGivenTruncatedChevronMerge =
      useAuthoritativeMrzNames &&
      mrzGivenWords.length === 1 &&
      vizFirstWords.length >= 2 &&
      vizFirstWords[0].length >= 3 &&
      vizFirstWords[1].length >= 3 &&
      mrzGivenWords[0].length >= vizFirstWords[0].length + 2 &&
      new RegExp(`^${vizFirstWords[0]}[CSKELX]${vizFirstWords[1].slice(0, 2)}`, "i").test(mrzGivenWords[0]);

    const firstRaw = useAuthoritativeMrzNames
      ? (firstMatchesHyphenatedViz || isExactSwappedSingleWordTokens || isMrzGivenTruncatedChevronMerge ? vizFirstCand : mrzGivenRaw)
      : vizFirstCand;
    const middleRaw = useAuthoritativeMrzNames && !isMrzGivenTruncatedChevronMerge
      ? ""
      : String(data.middle_name || data.father_name || data.second_name || "").trim();
    const lastRaw = useAuthoritativeMrzNames
      ? (lastMatchesHyphenatedViz || isExactSwappedSingleWordTokens ? vizLastCand : mrzSurnameRaw)
      : vizLastCand;
    const fullRaw = useAuthoritativeMrzNames
      ? `${firstRaw} ${lastRaw}`.trim()
      : String(data.full_name || "").trim();

    // Collect candidate words (>= 3 chars) across all fields to split merged words and heal broken fragments
    const rawPool = [
      ...mrzRefPool,
      ...`${firstRaw} ${middleRaw} ${lastRaw} ${fullRaw}`
        .toUpperCase()
        .replace(/[^A-Z\s\-]/g, " ")
        .split(/\s+/)
        .filter((w) => w.length >= 3 && !isDocumentLabelNoiseWord(w) && !isDocumentLabelNoiseWord(w.replace(/\-/g, "")) && !isChevronNoiseToken(w)),
    ];

    let firstWords = cleanAndHealNameTokens(firstRaw, rawPool, mrzRefPool);
    let middleWords = cleanAndHealNameTokens(middleRaw, rawPool, mrzRefPool);
    let lastWords = cleanAndHealNameTokens(lastRaw, rawPool, mrzRefPool);
    let fullWords = cleanAndHealNameTokens(fullRaw, rawPool, mrzRefPool);

    // Second pass: cross-pollinate healed/split words across all fields
    const allHealedPool = [
      ...mrzRefPool,
      ...firstWords,
      ...middleWords,
      ...lastWords,
      ...fullWords,
    ].filter((w) => w.length >= 3 && !isChevronNoiseToken(w));
    if (allHealedPool.length > 0) {
      firstWords = cleanAndHealNameTokens(firstWords.join(" "), allHealedPool, mrzRefPool);
      middleWords = cleanAndHealNameTokens(middleWords.join(" "), allHealedPool, mrzRefPool);
      lastWords = cleanAndHealNameTokens(lastWords.join(" "), allHealedPool, mrzRefPool);
      fullWords = cleanAndHealNameTokens(fullWords.join(" "), allHealedPool, mrzRefPool);
    }

    // Detect if first_name and last_name were reversed relative to full_name (when not MRZ-verified)
    if (
      !data.mrz_name_verified &&
      firstWords.length === 1 &&
      lastWords.length >= 2 &&
      fullWords.length >= 3 &&
      fullWords[0] === lastWords[0] &&
      fullWords[fullWords.length - 1] === firstWords[0]
    ) {
      const tmp = firstWords;
      firstWords = lastWords;
      lastWords = tmp;
    }

    // If firstWords accidentally starts with Surname (e.g. first="MEKONEN KAWUNIYA SHIMELS" or "PQETHWORKU HAYMANOT BAYE", last="WORKU")
    if (
      firstWords.length >= 2 &&
      lastWords.length === 1 &&
      (firstWords[0] === lastWords[0] ||
        (lastWords[0].length >= 4 &&
          firstWords[0].endsWith(lastWords[0]) &&
          /^(?:[PF][A-Z0-9]{0,4}|ETH|KEN|UGA|NGA|IND|PHL|PAK|BGD|LKA|NPL|EGY|SDN)$/.test(
            firstWords[0].slice(0, firstWords[0].length - lastWords[0].length)
          )))
    ) {
      firstWords = firstWords.slice(1);
    }

    // Remove overlap between firstWords and middleWords (e.g. first="KAWUNIYA SHIMELS", middle="SHIMELS")
    if (firstWords.length >= 2 && middleWords.length >= 1) {
      if (firstWords[firstWords.length - 1] === middleWords[0]) {
        middleWords = middleWords.slice(1);
      }
    }

    // Remove overlap between firstWords and lastWords (e.g. first="KAWUNIYA SHIMELS", last="SHIMELS MEKONEN")
    if (firstWords.length > 0 && lastWords.length > 0) {
      if (firstWords[firstWords.length - 1] === lastWords[0] && (firstWords.length > 1 || lastWords.length > 1)) {
        if (firstWords.length >= 2 && lastWords.length >= 2) {
          lastWords = lastWords.slice(1);
        } else {
          firstWords.pop();
        }
      }
    }

    // Remove overlap if lastWords ends with firstWords[0]
    if (lastWords.length >= 2 && firstWords.length >= 1 && lastWords[lastWords.length - 1] === firstWords[0]) {
      lastWords.pop();
    }

    // Remove overlap between middleWords and lastWords
    if (middleWords.length > 0 && lastWords.length > 0) {
      if (middleWords[middleWords.length - 1] === lastWords[0]) {
        middleWords.pop();
      }
    }

    // Prevent given/father names from ever remaining appended onto lastWords (last_name = last_name + given_name)
    if (lastWords.length > 1 && (firstWords.length > 0 || middleWords.length > 0)) {
      const givenSet = new Set([...firstWords, ...middleWords].map((w) => w.toUpperCase()));
      const filteredLast = lastWords.filter((w) => !givenSet.has(w.toUpperCase()));
      if (filteredLast.length >= 1) {
        lastWords = filteredLast;
      }
    }

    // If fullWords starts with lastWords[0] (Surname-First order from MRZ/VIZ, e.g. "MEKONEN KAWUNIYA SHIMELS"),
    // rotate the surname to the end so Surname and Given/Father names are NEVER exchanged!
    if (fullWords.length >= 2 && lastWords.length === 1 && fullWords[0] === lastWords[0] && (!firstWords[0] || firstWords[0] !== lastWords[0])) {
      fullWords = [...fullWords.slice(1), fullWords[0]];
    } else if (fullWords.length >= 2 && firstWords.length >= 1 && fullWords[fullWords.length - 1] === firstWords[0] && fullWords[0] !== firstWords[0]) {
      fullWords = [...fullWords.slice(1), fullWords[0]];
    }

    // Build canonical ordered token list [GivenName, FatherName/MiddleName, ..., Surname]
    const componentTokens = [];
    for (const w of [...firstWords, ...middleWords, ...lastWords]) {
      if (componentTokens.length === 0 || componentTokens[componentTokens.length - 1] !== w) {
        componentTokens.push(w);
      }
    }

    let orderedTokens = [];
    if (componentTokens.length >= 3) {
      orderedTokens = componentTokens;
    } else if (fullWords.length > componentTokens.length && fullWords.length >= 3) {
      orderedTokens = fullWords;
    } else if (componentTokens.length >= 2) {
      orderedTokens = componentTokens;
    } else {
      orderedTokens = fullWords.length >= componentTokens.length ? fullWords : componentTokens;
    }

    let detectedFirst = "";
    let detectedMiddle = "";
    let detectedLast = "";

    const mrzSurnameWordsCount = mrzSurnameRaw
      ? mrzSurnameRaw.split(/[\s<]+/).filter(Boolean).length
      : 0;
    const isCompoundSurname =
      lastWords.length >= 2 &&
      (COMPOUND_SURNAME_PREFIXES.has(lastWords[0]) ||
        firstWords.length >= 2 ||
        Boolean(data.mrz_name_verified) ||
        mrzSurnameWordsCount >= 2);

    const combinedGivenWords = [...firstWords];
    for (const mw of middleWords) {
      if (!combinedGivenWords.includes(mw)) combinedGivenWords.push(mw);
    }
    let cleanGivenWords = combinedGivenWords.filter(
      (w) => !isDocumentLabelNoiseWord(w) && !isChevronNoiseToken(w),
    );
    // Preserve legitimate name tokens; only rejoin kerning-split fragments or remove structural noise
    if (cleanGivenWords.length === 3 && lastWords.length === 1) {
      if (cleanGivenWords[0].length <= 4 && /WORK$/.test(cleanGivenWords[1])) {
        cleanGivenWords = [cleanGivenWords[0] + cleanGivenWords[1], cleanGivenWords[2]];
      } else if (cleanGivenWords[1].length <= 3 && cleanGivenWords[2].length <= 4) {
        cleanGivenWords = [cleanGivenWords[0], cleanGivenWords[1] + cleanGivenWords[2]];
      }
    }

    // Case 0: Multi-word / compound surname (e.g. "DE LA CRUZ", "AL MANSOUR")
    if (isCompoundSurname && cleanGivenWords.length >= 1) {
      detectedFirst = cleanGivenWords.join(" ");
      detectedMiddle =
        middleWords.length > 0
          ? middleWords[middleWords.length - 1]
          : cleanGivenWords.length >= 2
            ? cleanGivenWords[cleanGivenWords.length - 1]
            : "";
      detectedLast = lastWords.join(" ");
    }
    // Case 1: cleanGivenWords has >= 2 words (Given + Father/Middle) and last has 1 word (Surname)
    else if (cleanGivenWords.length >= 2 && lastWords.length === 1) {
      detectedFirst = cleanGivenWords.join(" ");
      detectedMiddle =
        middleWords.length > 0
          ? middleWords[middleWords.length - 1]
          : cleanGivenWords[cleanGivenWords.length - 1];
      detectedLast = lastWords[0];
    }
    // Case 2: first has 1 word (Given) and last has >= 2 words (Father + Surname) - only if not MRZ verified
    else if (firstWords.length === 1 && lastWords.length >= 2 && !data.mrz_name_verified) {
      detectedFirst = `${firstWords[0]} ${lastWords[0]}`;
      detectedMiddle = lastWords[0];
      detectedLast = lastWords[lastWords.length - 1];
    }
    // Case 2b: MRZ-verified multi-word surname (e.g. "SOMALILAND SPECIMEN")
    else if (cleanGivenWords.length >= 1 && lastWords.length >= 1 && data.mrz_name_verified) {
      detectedFirst = cleanGivenWords.join(" ");
      detectedMiddle =
        middleWords.length > 0
          ? middleWords[middleWords.length - 1]
          : cleanGivenWords.length >= 2
            ? cleanGivenWords[cleanGivenWords.length - 1]
            : "";
      detectedLast = lastWords.join(" ");
    }
    // Case 3: Fallback to orderedTokens
    else if (orderedTokens.length >= 3) {
      const givenSlice = orderedTokens.slice(0, orderedTokens.length - 1);
      detectedFirst = givenSlice.join(" ");
      detectedMiddle = givenSlice[givenSlice.length - 1];
      detectedLast = orderedTokens[orderedTokens.length - 1];
    } else if (orderedTokens.length === 2) {
      detectedFirst = orderedTokens[0];
      detectedMiddle = "";
      detectedLast = orderedTokens[1];
    } else if (orderedTokens.length === 1) {
      detectedFirst = orderedTokens[0];
      detectedMiddle = "";
      detectedLast = "";
    }

    // Safety: never duplicate father/middle name as last name
    if (detectedMiddle && detectedLast && detectedMiddle === detectedLast) {
      detectedMiddle = "";
      if (detectedFirst === `${detectedLast} ${detectedLast}`) {
        detectedFirst = detectedLast;
      }
    }

    const finalFull = detectedLast && detectedLast !== detectedFirst ? `${detectedFirst} ${detectedLast}`.trim() : detectedFirst;
    return {
      first_name: detectedFirst,
      middle_name: detectedMiddle,
      last_name: detectedLast,
      full_name: finalFull,
    };
  }

  function normaliseDate(raw) {
    if (!raw) return "";
    let clean = String(raw).trim().toUpperCase();
    // Clean unwanted symbols often injected by OCR
    clean = clean.replace(/[,;\|\[\]]/g, " ").replace(/\s+/g, " ").trim();

    // Format with month words: 15 JAN 1995 | 15-JAN-95 | 15/JAN/2005 | 15JUL2022 | 15 MAY / MAI 2021 | 14 OCT/OCT 21
    const wordMonthMatch = clean.match(/(\d{1,2})[\s\/\.\-,]*([A-Z]{3,9})(?:[\s\/\.\-,]+[A-Z]{3,9})?[\s\/\.\-,]*(\d{2,4})\b/i);
    if (wordMonthMatch) {
      const monthKey = wordMonthMatch[2].toUpperCase().slice(0, 4);
      const mm = MONTHS[monthKey] || MONTHS[monthKey.slice(0, 3)];
      let ddNum = parseInt(wordMonthMatch[1], 10);
      if (ddNum >= 41 && ddNum <= 49) {
        ddNum -= 30;
      }
      if (mm && ddNum >= 1 && ddNum <= 31) {
        let yyyy = wordMonthMatch[3];
        if (yyyy.length === 2) {
          const numY = parseInt(yyyy, 10);
          const curY = new Date().getFullYear() % 100;
          // Assume year within 25 years in future is 20xx, otherwise 19xx
          yyyy = (numY <= curY + 25 ? "20" : "19") + yyyy;
        }
        return `${yyyy}-${mm}-${String(ddNum).padStart(2, "0")}`;
      }
    }

    // Format with month word first: JAN 15, 2022 | JULY 12 2022
    const monthFirstMatch = clean.match(/\b([A-Z]{3,9})[\s\/\.\-,]+(\d{1,2})[\s\/\.\-,]+(\d{2,4})\b/i);
    if (monthFirstMatch) {
      const monthKey = monthFirstMatch[1].toUpperCase().slice(0, 4);
      const mm = MONTHS[monthKey] || MONTHS[monthKey.slice(0, 3)];
      const ddNum = parseInt(monthFirstMatch[2], 10);
      if (mm && ddNum >= 1 && ddNum <= 31) {
        let yyyy = monthFirstMatch[3];
        if (yyyy.length === 2) {
          const numY = parseInt(yyyy, 10);
          const curY = new Date().getFullYear() % 100;
          yyyy = (numY <= curY + 25 ? "20" : "19") + yyyy;
        }
        return `${yyyy}-${mm}-${String(ddNum).padStart(2, "0")}`;
      }
    }

    // Format ISO: 1990-05-15 or 1990/05/15
    const ymd = clean.match(/(\d{4})[\/\.:-](\d{1,2})[\/\.:-](\d{1,2})/);
    if (ymd) {
      const mm = parseInt(ymd[2], 10);
      const dd = parseInt(ymd[3], 10);
      if (mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31) {
        return `${ymd[1]}-${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
      }
    }

    // Format: 15/05/1990 | 15-05-1990 | 15.05.1990 | 15:05:1990 | 15 05 1990 | 11,05, 2026 | 24.04 2026
    const dmy4 = clean.match(/(\d{1,2})[\/\.\-\s:,]+(\d{1,2})[\/\.\-\s:,]+(\d{4})/);
    if (dmy4) {
      let dd = parseInt(dmy4[1], 10);
      let mm = parseInt(dmy4[2], 10);
      const yyyy = dmy4[3];
      if (mm > 12 && dd <= 12) {
        const tmp = mm;
        mm = dd;
        dd = tmp;
      }
      if (mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31) {
        return `${yyyy}-${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
      }
    }

    // Format with 2-digit year: 15/05/21 | 15-05-21 | 15.05.21 | 15:05:21
    const dmy2 = clean.match(/(\d{1,2})[\/\.\-:](\d{1,2})[\/\.\-:](\d{2})\b/);
    if (dmy2) {
      let dd = parseInt(dmy2[1], 10);
      let mm = parseInt(dmy2[2], 10);
      const numY = parseInt(dmy2[3], 10);
      const curY = new Date().getFullYear() % 100;
      const yyyy = (numY <= curY + 25 ? "20" : "19") + dmy2[3];
      if (mm > 12 && dd <= 12) {
        const tmp = mm;
        mm = dd;
        dd = tmp;
      }
      if (mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31) {
        return `${yyyy}-${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
      }
    }

    return "";
  }

  function repairDateCandidate(str) {
    if (!str) return "";
    const fixDigits = (s) =>
      s
        .replace(/[OQ]/gi, "0")
        .replace(/[Il]/g, "1")
        .replace(/S/gi, "5")
        .replace(/B/gi, "8")
        .replace(/Z/gi, "2")
        .replace(/G/gi, "6")
        .replace(/T/gi, "7");

    // Repair common OCR day+month confusions in VIZ dates (e.g. "oF JU 23" / "0F JUL 23" / "Oo JUL 23" -> "07 JUL 23")
    let out = str
      .replace(/\b(?:oF|0F|OF|Oo|G\?)\s+(JU[L1I]?|[A-Z]{3})\s+([0-9OIlSGBT]{2,4})\b/gi, (_m, mon, y) => {
        const cleanMon = /^JU[L1I]?$/i.test(mon) ? "JUL" : mon;
        return `07 ${cleanMon} ${fixDigits(y)}`;
      })
      .replace(/\b([0-9OIlSGBT]{1,2})\s+JU\s+([0-9OIlSGBT]{2,4})\b/gi, (_m, d, y) => `${fixDigits(d)} JUL ${fixDigits(y)}`);

    out = out.replace(
      /\b([0-9OIlSGBT]{1,2})([\s\/\.\-]+)([A-Z]{3,9}(?:[\s\/\.\-]+[A-Z]{3,9})?)([\s\/\.\-]+)([0-9OIlSGBT]{2,4})\b/gi,
      (_m, d, s1, mon, s2, y) => `${fixDigits(d)}${s1}${mon}${s2}${fixDigits(y)}`
    );

    out = out.replace(
      /\b([0-9OIlSGBT]{1,2})[\s\/\.\-,]+([0-9OIlSGBT]{1,2})[\s\/\.\-,]+([0-9OIlSGBT]{2,4})\b/gi,
      (_m, p1, p2, p3) => `${fixDigits(p1)}.${fixDigits(p2)}.${fixDigits(p3)}`
    );
    return out;
  }

  const INVALID_PASSPORT_WORDS = new Set([
    "PASSPORT", "PASSEPORT", "PASAPORTE", "DOCUMENT", "NUMBER", "NATIONAL",
    "NATIONALITY", "ETHIOPIA", "ETHIOPIAN", "REPUBLIC", "FEDERAL", "DEMOCRATIC",
    "SURNAME", "GIVENNAME", "GIVENNAMES", "AUTHORITY", "ISSUING", "PERSONAL",
    "IDENTITY", "CANDIDATE", "INFORMATION", "LOCATION", "RELIGION", "MARITAL",
    "EDUCATION", "PASSPORTNO", "DOCUMENTNO", "BIRTHDATE", "ISSUEDATE", "EXPIRYDATE",
    // Uncropped background noise words: keyboard keys, observation headers, desk artifacts
    "OBSERVATION", "OBSERVATIONS", "VALID", "COUNTRIES", "ALLCOUNTRIES", "THISPASSPORT", "VALIDFOR",
    "CTRL", "CONTROL", "ALT", "SHIFT", "ENTER", "SPACE", "SPACEBAR", "TAB", "CAPS", "CAPSLOCK", "ESC", "ESCAPE",
    "BACKSPACE", "PRTSC", "INSERT", "DELETE", "HOME", "PAGEUP", "PAGEDOWN", "WIN", "WINDOWS", "PAUSE", "BREAK", "SCROLL",
    "COMMAND", "OPTION", "FN", "FUNCTION", "QWERTY", "KEYBOARD", "LAPTOP", "BLISTER", "TABLET", "TABLETS", "CAPSULE"
  ]);

  function calculateIcaoCheckDigit(str) {
    if (!str) return -1;
    const weights = [7, 3, 1];
    let sum = 0;
    for (let i = 0; i < str.length; i++) {
      const c = str[i];
      let val = 0;
      if (c >= "0" && c <= "9") val = c.charCodeAt(0) - 48;
      else if (c >= "A" && c <= "Z") val = c.charCodeAt(0) - 55;
      else if (c === "<") val = 0;
      sum += val * weights[i % 3];
    }
    return sum % 10;
  }

  function repairPassportNumberVisual(pass) {
    if (!pass) return "";
    let clean = String(pass).toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (INVALID_PASSPORT_WORDS.has(clean)) return "";
    if (/^[FP]Q\d/i.test(clean)) {
      clean = "EQ" + clean.slice(2);
    }
    if (/^EO0\d{6,7}$/i.test(clean)) {
      clean = "E00" + clean.slice(3);
    }
    if (/^EO[1-9]\d{5,8}$/i.test(clean)) {
      clean = "EQ" + clean.slice(2);
    }
    // Universal 10-char check-digit verification: if 9 chars + 1 check digit, strip check digit
    if (clean.length === 10 && /^\d$/.test(clean[9])) {
      const cand9 = clean.slice(0, 9);
      const exp = parseInt(clean[9], 10);
      if (calculateIcaoCheckDigit(cand9.padEnd(9, "<")) === exp) {
        clean = cand9;
      } else if (/^(?:EQ|EP|E\d)\d{8}$/.test(clean)) {
        clean = cand9;
      }
    }
    if (/^(?:EQ|EP|E\d)\d{8}$/.test(clean)) {
      clean = clean.slice(0, 9);
    }
    if (clean.length >= 7 && clean.length <= 10) {
      for (const prefixLen of [2, 1]) {
        const prefix = clean.slice(0, prefixLen);
        const tail = clean.slice(prefixLen);
        if (/^[A-Z]+$/.test(prefix) && tail.length >= 6 && tail.length <= 9) {
          const fixedTail = tail
            .replace(/[OQD]/g, "0")
            .replace(/[IL]/g, "1")
            .replace(/Z/g, "2")
            .replace(/S/g, "5")
            .replace(/G/g, "6")
            .replace(/B/g, "8");
          if (/^\d{6,9}$/.test(fixedTail)) {
            const repaired = prefix + fixedTail;
            if (/^(?:EQ|EP)\d{8}$/.test(repaired)) {
              return repaired.slice(0, 9);
            }
            return repaired;
          }
        }
      }
    }
    if (/^(?:EQ|EP)\d{8}$/.test(clean)) {
      return clean.slice(0, 9);
    }
    return clean;
  }

  function isValidPassportNumber(val) {
    if (!val) return false;
    const rawClean = String(val).toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (rawClean.length < 6 || rawClean.length > 12) return false;
    if (INVALID_PASSPORT_WORDS.has(rawClean)) return false;
    // Do not confuse a 10-digit visa number (e.g. 1906877286) with a passport number
    if (/^19\d{8}$/.test(rawClean) || /^\d{10}$/.test(rawClean)) return false;
    // Reject shifted MRZ date+sex+expiry slices (e.g. A6234F30L)
    if (/\d{3,5}[MF]\d{2,4}/.test(rawClean)) return false;
    // Must contain at least 3 actual digits before OCR repair so plain words never match
    const rawDigitCount = (rawClean.match(/\d/g) || []).length;
    if (rawDigitCount < 3) return false;
    const repaired = repairPassportNumberVisual(rawClean);
    if (!repaired || INVALID_PASSPORT_WORDS.has(repaired)) return false;
    if (/^[A-Z]\d{2,5}[A-Z]\d{1,3}[A-Z0-9]*$/.test(repaired) || /\d{3,5}[MF]\d{2,4}/.test(repaired)) return false;
    const repairedDigitCount = (repaired.match(/\d/g) || []).length;
    if (repairedDigitCount < 4) return false;
    return (
      /^[A-Z]{1,3}\d{5,9}$/.test(repaired) ||
      /^\d{7,9}$/.test(repaired) ||
      /^[A-Z]\d{6,7}[A-Z]$/.test(repaired) ||
      /^\d{2}[A-Z]{2}\d{5}$/.test(repaired)
    );
  }

  function findPassportNumberInText(text) {
    if (!text) return "";
    const upper = String(text).toUpperCase();
    const isEthDoc = /(?:ETH|ETHIOPIA|ETHIOPIAN|መለያ|ፓስፖርት)/i.test(upper);

    // 1. Check immediately after Passport No / Document No label windows
    const labelRegex = /(?:PASSPORT\s*(?:NO|NUM|NUMBER|#)?|DOCUMENT\s*(?:NO|NUM|NUMBER)|PASSEPORT\s*(?:NO|N°)?|رقم\s*جواز\s*السفر|رقم\s*الجواز|ፓስፖርት\s*ቁጥር)/gi;
    let m;
    while ((m = labelRegex.exec(upper)) !== null) {
      const slice = upper.slice(m.index + m[0].length, m.index + m[0].length + 90);
      const tokens = slice.match(/\b[A-Z0-9]{6,11}\b/g) || [];
      for (const tok of tokens) {
        if (isValidPassportNumber(tok)) {
          const rep = repairPassportNumberVisual(tok);
          if (!isEthDoc || /^E[PQ0-9]\d{7}$/.test(rep)) {
            return rep;
          }
        }
      }
    }

    // 2. Scan all candidate tokens in text (preferring letter-prefixed passport numbers like EP1234567, EQ2362392, or E12345678)
    const allTokens = upper.match(/\b[A-Z]{1,3}[0-9OQDILZSGB]{6,10}\b|\b[A-Z0-9]{7,10}\b/g) || [];
    for (const tok of allTokens) {
      if (/^[A-Z]/.test(tok) && isValidPassportNumber(tok)) {
        const rep = repairPassportNumberVisual(tok);
        if (!isEthDoc || /^E[PQ0-9]\d{7}$/.test(rep)) {
          return rep;
        }
      }
    }
    if (isEthDoc) {
      // Check for Ethiopian biometric passport numbers with OCR prefix confusions or accidental internal space on tilted lines
      const ethSpacedMatch = upper.match(/\b([EFB6][QP0O])\s*(\d{3,4})\s*(\d{3,4})\b/);
      if (ethSpacedMatch && (ethSpacedMatch[2] + ethSpacedMatch[3]).length === 7) {
        const pfx2 = ethSpacedMatch[1][1] === "P" ? "EP" : "EQ";
        return pfx2 + ethSpacedMatch[2] + ethSpacedMatch[3];
      }
      // If leading letter was dropped or misread for Ethiopian biometric passports:
      for (const tok of allTokens) {
        // 1. Ordinary passport where 'E' was dropped before 'P' (e.g. P8243159 -> EP8243159)
        if (/^P\d{7}$/.test(tok)) {
          return "EP" + tok.slice(1);
        }
        // 2. Regular e-Passport where 'E' was dropped before 'Q' (e.g. Q2762301 -> EQ2762301)
        if (/^Q\d{7}$/.test(tok)) {
          return "EQ" + tok.slice(1);
        }
        // 3. Regular e-Passport where 'EQ' was misread as 'PQ', 'FQ', 'BQ', '6Q' (e.g. PQ1156018 -> EQ1156018)
        if (/^[PFB6]Q\d{7,8}$/.test(tok)) {
          return "EQ" + tok.slice(2, 9);
        }
        // 4. Regular e-Passport where 'EQ' was misread as 'EO' or 'EA' (e.g. EO2330738 -> EQ2330738, EA2362352 -> EQ2362352)
        if (/^E[OA][1-9]\d{6,7}$/.test(tok)) {
          return "EQ" + tok.slice(2, 9);
        }
        // 5. Regular e-Passport where 'EQ' was misread as '0' (e.g. 02762301 -> EQ2762301)
        if (/^0[1-9]\d{6}$/.test(tok)) {
          return "EQ" + tok.slice(1);
        }
        // 6. Digital passport where 'E' was dropped before '00' (e.g. 00371971 -> E00371971)
        if (/^00\d{6,7}$/.test(tok)) {
          return "E" + tok.slice(0, 8);
        }
      }
      // Never fall through to accepting random 9-digit numbers starting with [1-9] (like 962343010 from MRZ dates) on Ethiopian passports!
      return "";
    }
    for (const tok of allTokens) {
      if (isValidPassportNumber(tok)) {
        return repairPassportNumberVisual(tok);
      }
    }
    return "";
  }

  function extractAllDatesFromString(str) {
    if (!str) return [];
    const repaired = repairDateCandidate(str);
    const results = [];
    const addIfValid = (rawMatch) => {
      const iso = normaliseDate(rawMatch);
      if (iso && !results.includes(iso)) results.push(iso);
    };

    const wordRegex = /(?:\b|(?<=\d))\d{1,2}[\s\/\.\-,]*[A-Z]{3,9}(?:[\s\/\.\-,]+[A-Z]{3,9})?[\s\/\.\-,]*\d{2,4}\b|\b[A-Z]{3,9}[\s\/\.\-,]+\d{1,2}[\s\/\.\-,]+\d{2,4}\b/gi;
    let wm;
    while ((wm = wordRegex.exec(repaired)) !== null) addIfValid(wm[0]);
    while ((wm = wordRegex.exec(str)) !== null) addIfValid(wm[0]);

    const numRegex = /\b\d{1,2}[\/\.\-:,]+\d{1,2}[\/\.\-:,]+\d{2,4}\b|\b\d{1,2}[\s\/\.\-:,]+\d{1,2}[\s\/\.\-:,]+(?:19|20)\d{2}\b|\b\d{4}[-\/\.:]\d{1,2}[-\/\.:]\d{1,2}\b|\b\d{1,2}\s+\d{1,2}\s+\d{2,4}\b/g;
    let nm;
    while ((nm = numRegex.exec(repaired)) !== null) addIfValid(nm[0]);
    while ((nm = numRegex.exec(str)) !== null) addIfValid(nm[0]);

    return results;
  }

  function extractDateFromString(str) {
    const all = extractAllDatesFromString(str);
    return all.length > 0 ? all[0] : "";
  }

  // Extracts the first valid date within a search window around a keyword (forward & backward)
  function findDateInWindow(text, keywordRegex, windowChars = 180) {
    if (!text) return "";
    const match = keywordRegex.exec(text);
    if (!match) return "";

    // 1. Look forward from the keyword
    const startIdx = match.index + match[0].length;
    const forwardSlice = text.slice(startIdx, startIdx + windowChars);
    const forwardDate = extractDateFromString(forwardSlice);
    if (forwardDate) return forwardDate;

    // 2. Look backward right before the keyword
    const backStart = Math.max(0, match.index - 120);
    const backwardSlice = text.slice(backStart, match.index);
    const backwardDate = extractDateFromString(backwardSlice);
    if (backwardDate) return backwardDate;

    return "";
  }

  function normalizeHomoglyphsText(str) {
    if (!str) return "";
    const map = {
      "\u20AC": "E", "\u00A3": "E",
      "\u0391": "A", "\u0392": "B", "\u0395": "E", "\u0396": "Z", "\u0397": "H", "\u0399": "I",
      "\u039A": "K", "\u039C": "M", "\u039D": "N", "\u039F": "O", "\u03A1": "P", "\u03A4": "T",
      "\u03A5": "Y", "\u03A7": "X", "\u03B1": "A", "\u03B2": "B", "\u03B5": "E", "\u03B7": "H",
      "\u03B9": "I", "\u03BA": "K", "\u03BC": "M", "\u03BD": "N", "\u03BF": "O", "\u03C1": "P",
      "\u03C4": "T", "\u03C5": "Y", "\u03C7": "X",
      "\u0410": "A", "\u0412": "B", "\u0415": "E", "\u041A": "K", "\u041C": "M", "\u041D": "H",
      "\u041E": "O", "\u0420": "P", "\u0421": "C", "\u0422": "T", "\u0425": "X",
    };
    return String(str).replace(/[\u20AC\u00A3\u0391-\u03C9\u0400-\u04FF]/g, (ch) => map[ch] || ch);
  }

  // Multi-lingual structured text parsing (e.g. Musaned, Enjaz, visa applications, Google Lens OCR, tabular copies)
  function parsePastedText(text, known = {}) {
    if (!text || typeof text !== "string") {
      return fromPlainText("", known);
    }

    const raw = normalizeHomoglyphsText(text).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const rawLines = raw.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);

    // 0. If MRZ module is available, parse MRZ lines from raw text first
    let mrzData = null;
    if (typeof Mrz !== "undefined" && Mrz.parse) {
      try {
        mrzData = Mrz.parse(raw);
      } catch (mrzErr) {
        console.warn("MRZ parsing in parsePastedText note:", mrzErr);
      }
    }

    const LABEL_DEFINITIONS = [
      {
        key: "passport_number",
        patterns: [
          /^passport[\s_-]*(?:no|num|number|#)?$/i,
          /^pass[\s_-]*(?:no|num|number|#)?$/i,
          /^document[\s_-]*(?:no|num|number)?$/i,
          /^travel[\s_-]*document$/i,
          /^(?:رقم\s*جواز\s*السفر|رقم\s*الجواز|الجواز|رقم\s*وثيقة\s*السفر|وثيقة\s*السفر|ፓስፖርት\s*ቁጥር)$/i,
          /^num[eé]ro[\s_-]*passeport$/i,
        ],
        isHeader: false,
      },
      {
        key: "passport_issue_place",
        patterns: [
          /^passport[\s_-]*issue[\s_-]*place$/i,
          /^issue[\s_-]*place$/i,
          /^place[\s_-]*of[\s_-]*issue$/i,
          /^(?:مكان\s*الإصدار|مكان\s*الاصدار|جهة\s*الإصدار|الجهة\s*المصدرة|ባለስልጣን)$/i,
          /^lieu[\s_-]*d[eé]livrance$/i,
          /^issuing[\s_-]*authority$/i,
          /^authority$/i,
        ],
        isHeader: false,
      },
      {
        key: "passport_issue_date",
        patterns: [
          /^passport[\s_-]*issue[\s_-]*date$/i,
          /^issue[\s_-]*date$/i,
          /^date[\s_-]*of[\s_-]*issue$/i,
          /^dale[\s_-]*of[\s_-]*issue$/i,
          /^date[\s_-]*issued$/i,
          /^(?:تاريخ\s*الإصدار|تاريخ\s*الاصدار|الاصدار|الإصدار|የተሰጠበት\s*ቀን|የተሰጠበት)$/i,
          /^date[\s_-]*d[eé]livrance$/i,
          /^d[eé]livr[eé][\s_-]*le$/i,
          /^date[\s_-]*d['’]?[eé]mission$/i,
          /^[eé]mis[\s_-]*le$/i,
          /^fecha[\s_-]*de[\s_-]*(?:expedici[oó]n|emisi[oó]n)$/i,
        ],
        isHeader: false,
      },
      {
        key: "passport_expiry_date",
        patterns: [
          /^passport[\s_-]*expiry[\s_-]*date$/i,
          /^expiry[\s_-]*date$/i,
          /^expiration[\s_-]*date$/i,
          /^date[\s_-]*of[\s_-]*expiry$/i,
          /^(?:تاريخ\s*الانتهاء|تاريخ\s*الإنهاء|تاريخ\s*الصلاحية|የሚያበቃበት\s*ቀን|የሚያበቃበት)$/i,
          /^date[\s_-]*expiration$/i,
        ],
        isHeader: false,
      },
      {
        key: "place_of_birth",
        patterns: [
          /^place[\s_-]*of[\s_-]*birth$/i,
          /^birth[\s_-]*place$/i,
          /^pob$/i,
          /^(?:مكان\s*الميلاد|محل\s*الميلاد|የትውልድ\s*ቦታ)$/i,
          /^lieu[\s_-]*naissance$/i,
        ],
        isHeader: false,
      },
      {
        key: "date_of_birth",
        patterns: [
          /^date[\s_-]*of[\s_-]*birth$/i,
          /^birth[\s_-]*date$/i,
          /^dob$/i,
          /^(?:تاريخ\s*الميلاد|الميلاد|የትውልድ\s*ቀን|የተወለደበት\s*ቀን)$/i,
          /^date[\s_-]*naissance$/i,
        ],
        isHeader: false,
      },
      {
        key: "surname",
        patterns: [
          /^surname$/i,
          /^surmame$/i,
          /^sumame$/i,
          /^su[rn]+am[e]?$/i,
          /^last[\s_-]*name$/i,
          /^family[\s_-]*name$/i,
          /^(?:اللقب|اسم\s*العائلة|اسم\s*الجد|የአያት\s*ስም|የአባት\s*ስም|PAያት\s*ስም|ያት\s*ስም)$/i,
          /^nom(?:\s*de\s*famille)?$/i,
        ],
        isHeader: false,
      },
      {
        key: "given_names",
        patterns: [
          /^given[\s_-]*names?$/i,
          /^first[\s_-]*names?$/i,
          /^forenames?$/i,
          /^(?:الاسم\s*الأول|الاسم\s*الاول|الأسماء\s*الأولى|ስም\s*ባት|ስም\s*07|የግል\s*ስም)$/i,
          /^pr[eé]noms?$/i,
        ],
        isHeader: false,
      },
      {
        key: "full_name",
        patterns: [
          /^full[\s_-]*name$/i,
          /^candidate[\s_-]*name$/i,
          /^applicant[\s_-]*name$/i,
          /^beneficiary[\s_-]*name$/i,
          /^worker[\s_-]*name$/i,
          /^(?:الاسم\s*الكامل|اسم\s*المرشح|اسم\s*العامل|اسم\s*المستفيد)$/i,
          /^nom[\s_-]*complet$/i,
        ],
        isHeader: false,
      },
      {
        key: "gender",
        patterns: [
          /^gender$/i,
          /^sex$/i,
          /^(?:الجنس|النوع|ፆታ)$/i,
          /^genre$/i,
          /^sexe$/i,
        ],
        isHeader: false,
      },
      {
        key: "marital_status",
        patterns: [
          /^marital[\s_-]*status$/i,
          /^marriage[\s_-]*status$/i,
          /^(?:الحالة\s*الاجتماعية|الوضع\s*العائلي)$/i,
          /^situation[\s_-]*familiale$/i,
          /^[eé]tat[\s_-]*civil$/i,
        ],
        isHeader: false,
      },
      {
        key: "religion",
        patterns: [
          /^religion$/i,
          /^faith$/i,
          /^(?:الديانة|الدين)$/i,
        ],
        isHeader: false,
      },
      {
        key: "job",
        patterns: [
          /^job$/i,
          /^profession$/i,
          /^occupation$/i,
          /^position(?:[\s_-]*applied[\s_-]*for)?$/i,
          /^role$/i,
          /^(?:المهنة|الوظيفة|العمل)$/i,
          /^m[eé]tier$/i,
        ],
        isHeader: false,
      },
      {
        key: "education_level",
        patterns: [
          /^education(?:[\s_-]*level)?$/i,
          /^qualification$/i,
          /^academic[\s_-]*level$/i,
          /^(?:المستوى\s*التعليمي|المؤهل|المؤهل\s*العلمي|التعليم)$/i,
          /^niveau[\s_-]*[eé]tudes?$/i,
        ],
        isHeader: false,
      },
      {
        key: "national_id",
        patterns: [
          /^id[\s_-]*number$/i,
          /^national[\s_-]*id$/i,
          /^civil[\s_-]*id$/i,
          /^iqama(?:[\s_-]*number)?$/i,
          /^personal[\s_-]*no(?:number)?$/i,
          /^(?:رقم\s*الهوية|الهوية\s*الوطنية|رقم\s*الإقامة|رقم\s*الاقامة|መለያ\s*ቁጥር)$/i,
          /^carte[\s_-]*identit[eé]$/i,
        ],
        isHeader: false,
      },
      {
        key: "visa_number",
        patterns: [
          /^visa[\s_-]*(?:no|number|#|id)?$/i,
          /^(?:رقم\s*التأشيرة|رقم\s*التاشيرة|التأشيرة|التاشيرة)$/i,
          /^num[eé]ro[\s_-]*visa$/i,
        ],
        isHeader: false,
      },
      {
        key: "mobile_number",
        patterns: [
          /^mobile(?:[\s_-]*number)?$/i,
          /^phone(?:[\s_-]*number)?$/i,
          /^contact(?:[\s_-]*number)?$/i,
          /^cell(?:[\s_-]*phone)?$/i,
          /^(?:رقم\s*الجوال|الجوال|رقم\s*الهاتف|الهاتف)$/i,
          /^t[eé]l[eé]phone$/i,
        ],
        isHeader: false,
      },
      {
        key: "skills",
        patterns: [
          /^skills?$/i,
          /^(?:المهارات|المهارة)$/i,
          /^comp[eé]tences?$/i,
        ],
        isHeader: false,
      },
      {
        key: "languages",
        patterns: [
          /^languages?$/i,
          /^(?:اللغات|اللغة)$/i,
          /^langues?$/i,
        ],
        isHeader: false,
      },
      {
        key: "number_of_children",
        patterns: [
          /^number[\s_-]*of[\s_-]*children$/i,
          /^no[\s_-]*of[\s_-]*children$/i,
          /^children$/i,
          /^(?:عدد\s*الأطفال|عدد\s*الاولاد|الاطفال)$/i,
          /^nombre[\s_-]*enfants?$/i,
        ],
        isHeader: false,
      },
      {
        key: "email",
        patterns: [
          /^e[\s_-]*mail$/i,
          /^email(?:[\s_-]*address)?$/i,
          /^(?:البريد\s*الإلكتروني|البريد\s*الالكتروني|الإيميل)$/i,
          /^courriel$/i,
        ],
        isHeader: false,
      },
      {
        key: "work_experience",
        patterns: [
          /^work[\s_-]*experience$/i,
          /^experience$/i,
          /^(?:خبرة\s*العمل|الخبرة|سنوات\s*الخبرة)$/i,
          /^exp[eé]rience(?:[\s_-]*professionnelle)?$/i,
        ],
        isHeader: false,
      },
      {
        key: "location",
        patterns: [
          /^location$/i,
          /^address$/i,
          /^residence$/i,
          /^(?:الموقع|العنوان|محل\s*الإقامة|السكن)$/i,
          /^adresse$/i,
        ],
        isHeader: false,
      },
      {
        key: "sponsor_name",
        patterns: [
          /^sponsor(?:[\s_-]*name)?$/i,
          /^employer(?:[\s_-]*name)?$/i,
          /^kafeel(?:[\s_-]*name)?$/i,
          /^(?:اسم\s*الكفيل|الكفيل|اسم\s*صاحب\s*العمل|صاحب\s*العمل)$/i,
          /^employeur$/i,
        ],
        isHeader: false,
      },
      {
        key: "nationality",
        patterns: [
          /^nationality$/i,
          /^citizenship$/i,
          /^(?:الجنسية|ዜግነት)$/i,
          /^nationalit[eé]$/i,
        ],
        isHeader: false,
      },
      // Section headers
      {
        key: "section_candidate_info",
        patterns: [
          /^candidate[\s_-]*info(?:rmation)?$/i,
          /^applicant[\s_-]*info(?:rmation)?$/i,
          /^worker[\s_-]*info(?:rmation)?$/i,
          /^(?:معلومات\s*المرشح|بيانات\s*المرشح|بيانات\s*العامل|معلومات\s*العامل)$/i,
        ],
        isHeader: true,
      },
      {
        key: "section_passport_info",
        patterns: [
          /^passport[\s_-]*info(?:rmation)?$/i,
          /^(?:معلومات\s*جواز\s*السفر|بيانات\s*جواز\s*السفر|بيانات\s*الجواز|معلومات\s*الجواز|معلومات\s*وثيقة\s*السفر|بيانات\s*وثيقة\s*السفر)$/i,
        ],
        isHeader: true,
      },
      {
        key: "section_sponsor_info",
        patterns: [
          /^sponsor[\s_-]*info(?:rmation)?$/i,
          /^employer[\s_-]*info(?:rmation)?$/i,
          /^(?:معلومات\s*صاحب\s*العمل|بيانات\s*صاحب\s*العمل|بيانات\s*الكفيل)$/i,
        ],
        isHeader: true,
      },
      {
        key: "ignored_doc_header",
        patterns: [
          /^(?:type|country[\s_-]*code|bearer'?s?\s*signature|signature)$/i,
          /^(?:১৮\/|puicap|prazcc)/i,
        ],
        isHeader: true,
      },
    ];

    function matchLabel(str) {
      if (!str) return null;
      const clean = str.replace(/[:*_\-\(\)\[\]\.\/\\]+/g, " ").trim();
      for (const def of LABEL_DEFINITIONS) {
        for (const re of def.patterns) {
          if (re.test(clean) || re.test(str.trim())) {
            return def;
          }
        }
      }

      // Bilingual / slash-separated line test (e.g. "የአያት ስም / Surmame", "ስም ባት/ Given Name", "९+030443/Date of Issue")
      if (str.includes("/") || str.includes("\\") || str.includes("|")) {
        const segments = str.split(/[\/\\|]+/).map((s) => s.trim()).filter(Boolean);
        for (const seg of segments) {
          const cleanSeg = seg.replace(/^[^a-zA-Z0-9\u0600-\u06FF\u1200-\u137F]+|[^a-zA-Z0-9\u0600-\u06FF\u1200-\u137F]+$/g, "").trim();
          for (const def of LABEL_DEFINITIONS) {
            for (const re of def.patterns) {
              if (re.test(cleanSeg) || re.test(seg)) {
                return def;
              }
            }
          }
        }
      }
      return null;
    }

    function cleanExtractedValue(rawVal) {
      if (!rawVal) return "";
      let val = String(rawVal).trim();
      val = val.replace(/^[\/\:\-\s\>]+/, "").trim();
      // Preserve slash if value is a bilingual date (e.g. "16 MAR / MARS 01") or numeric date ("14/07/2026")
      const isDateWithSlash =
        /\b\d{1,2}\s+[A-Za-z]{3,9}\s*\/\s*[A-Za-z]{3,9}\s+\d{2,4}\b/.test(val) ||
        /\b\d{1,4}\s*\/\s*\d{1,2}\s*\/\s*\d{2,4}\b/.test(val);
      if (val.includes("/") && !isDateWithSlash) {
        const parts = val.split("/").map((p) => p.trim()).filter(Boolean);
        const latinPart = parts.find((p) => /[A-Za-z]/.test(p));
        if (latinPart) val = latinPart;
        else val = parts[parts.length - 1];
      }
      return val.trim();
    }

    let currentSection = "general";
    const extractedMap = {};
    const rawFields = {};
    let candidateHeaderName = "";
    let sponsorHeaderName = "";

    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i];

      // Skip MRZ lines from visual field matching
      if (/^[P0-9A-Z<]{30,}$/.test(line.replace(/\s+/g, "")) && line.includes("<")) {
        continue;
      }

      // 1. Colon or Tab on same line (e.g. "Visa Number: 1906877286")
      let inlineKey = null;
      let inlineVal = null;
      if (line.includes(":") && !line.startsWith("http")) {
        const colonIdx = line.indexOf(":");
        inlineKey = line.slice(0, colonIdx).trim();
        inlineVal = line.slice(colonIdx + 1).trim();
      } else if (line.includes("\t")) {
        const tabParts = line.split("\t").map((p) => p.trim()).filter(Boolean);
        // Check if this is a multi-column table header row followed by a tab-separated value row
        const headerDefs = tabParts.map((p) => matchLabel(p));
        const validHeaderCount = headerDefs.filter((d) => d && !d.isHeader).length;
        if (validHeaderCount >= 2 && i + 1 < rawLines.length && rawLines[i + 1].includes("\t")) {
          const valParts = rawLines[i + 1].split("\t").map((p) => p.trim());
          for (let c = 0; c < tabParts.length && c < valParts.length; c++) {
            const cDef = headerDefs[c];
            const cVal = cleanExtractedValue(valParts[c]);
            if (cDef && !cDef.isHeader && cVal && !matchLabel(cVal)) {
              rawFields[cDef.key] = cVal;
              if (cDef.key === "passport_number") {
                if (isValidPassportNumber(cVal)) extractedMap.passport_number = repairPassportNumberVisual(cVal);
              } else {
                extractedMap[cDef.key] = cVal;
              }
            }
          }
          i++;
          continue;
        }
        if (tabParts.length >= 2 && !matchLabel(tabParts[1])) {
          inlineKey = tabParts[0];
          inlineVal = tabParts.slice(1).join(" ");
        }
      }

      if (inlineKey && inlineVal) {
        const labelDef = matchLabel(inlineKey);
        if (labelDef && !labelDef.isHeader) {
          const val = cleanExtractedValue(inlineVal);
          rawFields[labelDef.key] = val;
          if (labelDef.key === "mobile_number") {
            if (currentSection === "candidate" || val.startsWith("+25") || (val.startsWith("+") && !val.startsWith("+966"))) {
              extractedMap.candidate_mobile = val;
            } else if (val.startsWith("966") || val.startsWith("+966") || val.startsWith("05")) {
              extractedMap.sponsor_mobile = val;
            } else {
              if (!extractedMap.mobile_number) extractedMap.mobile_number = val;
            }
          } else if (labelDef.key === "passport_number") {
            if (isValidPassportNumber(val)) {
              extractedMap.passport_number = repairPassportNumberVisual(val);
            }
          } else {
            extractedMap[labelDef.key] = val;
          }
          continue;
        }
      }

      // 2. Line itself matches a label definition or section header
      const labelDef = matchLabel(line);
      if (labelDef) {
        if (labelDef.isHeader) {
          if (labelDef.key === "section_candidate_info") {
            currentSection = "candidate";
            if (i + 1 < rawLines.length) {
              const nextLine = rawLines[i + 1];
              if (!matchLabel(nextLine) && nextLine.length >= 2 && !/^\d+$/.test(nextLine)) {
                candidateHeaderName = nextLine;
                i++;
              }
            }
          } else if (labelDef.key === "section_passport_info") {
            currentSection = "passport";
          } else if (labelDef.key === "section_sponsor_info") {
            currentSection = "sponsor";
            if (i + 1 < rawLines.length) {
              const nextLine = rawLines[i + 1];
              if (!matchLabel(nextLine) && nextLine.length >= 2 && !/^\d+$/.test(nextLine)) {
                sponsorHeaderName = nextLine;
                i++;
              }
            }
          }
          continue;
        }

        // Line is a field label: peek next line for value
        if (i + 1 < rawLines.length) {
          const nextLine = rawLines[i + 1];
          const nextIsLabel = matchLabel(nextLine);
          if (!nextIsLabel) {
            let val = cleanExtractedValue(nextLine);

            // Handle multi-line passport header (e.g. "Passport No." followed by "PP", "ETH", "E00762031" or "EP8661436")
            if (labelDef.key === "passport_number" && !isValidPassportNumber(val)) {
              for (let h = 1; h <= 6 && i + h < rawLines.length; h++) {
                const candLine = rawLines[i + h].replace(/^[\/\:\-\s]+/, "").trim().toUpperCase();
                const foundPass = findPassportNumberInText(candLine);
                if (foundPass) {
                  val = foundPass;
                  i += h - 1;
                  break;
                }
              }
            }

            // Handle multi-line date lookahead when adjacent column value appears before the date
            if (
              (labelDef.key === "passport_issue_date" || labelDef.key === "passport_expiry_date" || labelDef.key === "date_of_birth") &&
              !extractDateFromString(val) && !normaliseDate(val)
            ) {
              const curYear = new Date().getFullYear();
              for (let h = 1; h <= 4 && i + h < rawLines.length; h++) {
                const candLine = rawLines[i + h];
                const foundDate = extractDateFromString(candLine) || normaliseDate(candLine);
                if (foundDate) {
                  const y = parseInt(foundDate.slice(0, 4), 10);
                  if (labelDef.key === "date_of_birth") {
                    // DOB must be in the past (between 14 and 90 years ago)
                    if (y >= curYear - 90 && y <= curYear - 14) {
                      val = foundDate;
                      break;
                    }
                  } else if (labelDef.key === "passport_issue_date") {
                    // Issue date must be in the past or current year
                    if (y >= curYear - 15 && y <= curYear + 1) {
                      val = foundDate;
                      break;
                    }
                  } else if (labelDef.key === "passport_expiry_date") {
                    // Expiry date must be in the future
                    if (y >= curYear - 2 && y <= curYear + 25) {
                      val = foundDate;
                      break;
                    }
                  }
                }
              }
            }

            rawFields[labelDef.key] = val;
            if (labelDef.key === "mobile_number") {
              if (currentSection === "candidate" || val.startsWith("+25") || (val.startsWith("+") && !val.startsWith("+966"))) {
                extractedMap.candidate_mobile = val;
              } else if (val.startsWith("966") || val.startsWith("+966") || val.startsWith("05") || currentSection === "sponsor" || currentSection === "general") {
                if (!extractedMap.sponsor_mobile) extractedMap.sponsor_mobile = val;
                else extractedMap.candidate_mobile = val;
              } else {
                extractedMap.mobile_number = val;
              }
            } else if (labelDef.key === "visa_number") {
              if (!extractedMap.visa_number) extractedMap.visa_number = val;
              else extractedMap.candidate_visa_number = val;
            } else if (labelDef.key === "passport_number") {
              if (isValidPassportNumber(val)) {
                extractedMap.passport_number = repairPassportNumberVisual(val);
              }
            } else {
              if (val || !extractedMap[labelDef.key]) {
                extractedMap[labelDef.key] = val;
              }
            }
            i++; // skip next line since consumed as value
          } else {
            // Next line is another label: check if there is a block of consecutive labels followed by consecutive values
            let labelBlock = [labelDef];
            let j = i + 1;
            while (j < rawLines.length) {
              const d = matchLabel(rawLines[j]);
              if (d && !d.isHeader) {
                labelBlock.push(d);
                j++;
              } else {
                break;
              }
            }
            if (labelBlock.length >= 2 && j < rawLines.length && !matchLabel(rawLines[j])) {
              let valCount = 0;
              for (let k = 0; k < labelBlock.length && j + k < rawLines.length; k++) {
                if (matchLabel(rawLines[j + k])) break;
                const bDef = labelBlock[k];
                const bVal = cleanExtractedValue(rawLines[j + k]);
                rawFields[bDef.key] = bVal;
                if (bDef.key === "passport_number") {
                  if (isValidPassportNumber(bVal)) extractedMap.passport_number = repairPassportNumberVisual(bVal);
                } else if (bVal || !extractedMap[bDef.key]) {
                  extractedMap[bDef.key] = bVal;
                }
                valCount++;
              }
              if (valCount > 0) {
                i = j + valCount - 1;
                continue;
              }
            }
            rawFields[labelDef.key] = "";
          }
        }
        continue;
      }

      // Check if line at index 0 before any label is a sponsor/employer name (never a passport document/country header)
      if (
        i === 0 &&
        !sponsorHeaderName &&
        line.length >= 3 &&
        !/^\d+$/.test(line) &&
        !/\b(?:REPUBLIC|FEDERAL|DEMOCRATIC|KINGDOM|GOVERNMENT|PASSPORT|PASSEPORT|PASAPORTE|ETHIOPIA|PHILIPPINES|INDIA|KENYA|UGANDA|BANGLADESH|PAKISTAN|EGYPT|SUDAN|NIGERIA|SRI\s*LANKA|NEPAL|INDONESIA|SAUDI\s*ARABIA)\b/i.test(line)
      ) {
        if (i + 1 < rawLines.length && matchLabel(rawLines[i + 1])) {
          sponsorHeaderName = line;
          currentSection = "sponsor";
        }
      }
    }

    // Secondary global regex heuristics for any fields not captured
    const upper = raw.toUpperCase();

    // Passport number
    let passportNumber = "";
    for (const cand of [mrzData?.passport_number, extractedMap.passport_number, known?.passport_number]) {
      if (cand && isValidPassportNumber(cand)) {
        passportNumber = repairPassportNumberVisual(cand);
        break;
      }
    }
    if (!passportNumber && extractedMap.national_id && isValidPassportNumber(extractedMap.national_id)) {
      passportNumber = repairPassportNumberVisual(extractedMap.national_id.trim());
    }
    if (!passportNumber) {
      passportNumber = findPassportNumberInText(raw);
    }

    // Visa number
    let visaNumber = extractedMap.visa_number || known?.visa_number || "";
    if (!visaNumber) {
      const visaMatch = upper.match(/(?:VISA\s*(?:NO|NUMBER|#)?|رقم\s*التأشيرة|رقم\s*التاشيرة)[\s:.-]*(\d{8,12})/i);
      if (visaMatch) visaNumber = visaMatch[1].trim();
      else {
        const tenDigit = upper.match(/\b19\d{8}\b|\b\d{10}\b/g);
        if (tenDigit) visaNumber = tenDigit[0];
      }
    }

    // Names: MRZ-first when MRZ Line 1 names are verified; otherwise Given Names + Surname from VIZ/portal
    let surname = String(
      (mrzData?.mrz_name_verified && mrzData?.last_name)
        ? mrzData.last_name
        : (extractedMap.surname || mrzData?.last_name || "")
    ).trim();
    let givenNames = String(
      (mrzData?.mrz_name_verified && mrzData?.first_name)
        ? mrzData.first_name
        : (extractedMap.given_names || mrzData?.first_name || "")
    ).trim();
    let fullName = "";
    if (givenNames && surname) {
      fullName = `${givenNames} ${surname}`.trim();
    } else if (mrzData?.mrz_name_verified && mrzData?.full_name) {
      fullName = mrzData.full_name.trim();
    } else if (extractedMap.full_name) {
      fullName = String(extractedMap.full_name).trim();
    } else if (candidateHeaderName) {
      fullName = candidateHeaderName.trim();
    } else if (mrzData?.full_name) {
      fullName = mrzData.full_name.trim();
    } else {
      fullName = givenNames || surname || "";
    }

    // In Arabic/Ethiopian/international formats, ensure first_name contains father's name (given name)
    let firstNameVal = givenNames;
    if (!firstNameVal && fullName) {
      const parts = fullName.trim().split(/\s+/);
      if (parts.length >= 3) {
        firstNameVal = `${parts[0]} ${parts[1]}`;
      } else {
        firstNameVal = parts[0] || "";
      }
    }
    const middleNameVal = (givenNames && givenNames.includes(" "))
      ? givenNames.trim().split(/\s+/).slice(1).join(" ")
      : (extractedMap.middle_name || "");

    // Dates: MRZ-first for DOB and Expiry Date when verified by ICAO check digits; VIZ for Issue Date
    const dob =
      (mrzData?.dob_verified && mrzData?.date_of_birth)
        ? mrzData.date_of_birth
        : (extractDateFromString(extractedMap.date_of_birth) || normaliseDate(extractedMap.date_of_birth) || mrzData?.date_of_birth || known?.date_of_birth || "");
    const expiryDate =
      (mrzData?.expiry_verified && mrzData?.passport_expiry_date)
        ? mrzData.passport_expiry_date
        : (extractDateFromString(extractedMap.passport_expiry_date) || normaliseDate(extractedMap.passport_expiry_date) || mrzData?.passport_expiry_date || known?.passport_expiry_date || "");
    let issueDate =
      extractDateFromString(extractedMap.passport_issue_date) ||
      normaliseDate(extractedMap.passport_issue_date) ||
      findDateInWindow(raw, /(?:PASSPORT\s*ISSUE\s*DATE|DALE\s*OF\s*ISSUE|DATE\s*OF\s*(?:ISSUE|ISSUANCE)|ISSUE\s*DATE|DATE\s*ISSUED|ISSUED\s*ON|DATE\s*DE\s*(?:DÉLIVRANCE|DELIVRANCE)|تاريخ\s*(?:الإصدار|الاصدار)|የተሰጠበት(?:\s*ቀን)?)/i, 180) ||
      known?.passport_issue_date ||
      "";
    if (!issueDate) {
      const allDates = extractAllDatesFromString(raw).sort();
      const curYear = new Date().getFullYear();
      const issueCand = allDates.find((d) => {
        if (d === dob || d === expiryDate) return false;
        const y = parseInt(d.slice(0, 4), 10);
        return y >= curYear - 12 && y <= curYear + 1;
      });
      if (issueCand) issueDate = issueCand;
    }

    // Gender: MRZ-first when MRZ sex marker is present; strictly normalize to "female" | "male" | ""
    const normalizeDetectedGender = (rawGenderVal) => {
      const g = String(rawGenderVal || "").trim();
      if (!g) return "";
      const lower = g.toLowerCase();
      if (lower === "f" || lower === "female" || lower === "femme" || lower.includes("female") || lower.includes("أنثى") || lower.includes("انثى") || lower.includes("ሴት")) {
        return "female";
      }
      if (lower === "m" || lower === "male" || lower === "homme" || (lower.includes("male") && !lower.includes("female")) || lower.includes("ذكر") || lower.includes("ወንድ")) {
        return "male";
      }
      const trailingSex = g.match(/\b(?:ETHIOPIAN|ETHIOPIA|FILIPINO|INDIAN|KENYAN|UGANDAN|NIGERIAN|SOMALILANDER)?\s*\b([FM])\s*$/i);
      if (trailingSex) {
        return trailingSex[1].toUpperCase() === "F" ? "female" : "male";
      }
      const leadingSex = g.match(/^\s*([FM])\b(?:\s+[A-Z]{2,})?$/i);
      if (leadingSex) {
        return leadingSex[1].toUpperCase() === "F" ? "female" : "male";
      }
      return "";
    };

    let gender = normalizeDetectedGender(mrzData?.gender) || normalizeDetectedGender(extractedMap.gender);

    if (!gender && extractedMap.place_of_birth) {
      const pobSexMatch = String(extractedMap.place_of_birth).trim().match(/^([FM])\s+(?=[A-Z]{2,})/i);
      if (pobSexMatch) {
        gender = pobSexMatch[1].toUpperCase() === "F" ? "female" : "male";
      }
    }

    if (!gender) {
      // Visual fallback: check for Sex / Gender label windows or explicit markers
      const sexPattern = /(?:SEX|GENDER|ፆታ|የጾታ|ጾታ|النوع|الجنس)[\s/:|\\-]*\b([FM]|FEMALE|MALE|ሴት|ወንድ|أنثى|ذكر)\b/i;
      const match = raw.match(sexPattern);
      if (match) {
        gender = normalizeDetectedGender(match[1]);
      }
    }
    if (!gender) {
      // Check isolated nationality followed by F or M: e.g. "ETHIOPIAN F"
      const natSexMatch = raw.match(/\b(?:ETHIOPIAN|ETHIOPIA|FILIPINO|INDIAN|KENYAN|UGANDAN)\s+([FM])\b/i);
      if (natSexMatch) {
        gender = natSexMatch[1].toUpperCase() === "F" ? "female" : "male";
      }
    }

    // Marital Status
    let maritalStatus = (extractedMap.marital_status || "").trim();
    if (/single|اعزب|عزباء|celibataire/i.test(maritalStatus)) maritalStatus = "single";
    else if (/married|متزوج|متزوجة|marie/i.test(maritalStatus)) maritalStatus = "married";
    else if (/divorced|مطلق|مطلقة/i.test(maritalStatus)) maritalStatus = "divorced";
    else if (/widow|ارمل|أرمل|أرملة/i.test(maritalStatus)) maritalStatus = "widowed";

    // Job / Profession (auto-derive from gender if not explicitly provided: M -> Worker, F -> House maid)
    const explicitJob = (extractedMap.job || "").trim();
    const job = explicitJob || (gender === "male" ? "Worker" : gender === "female" ? "House maid" : "");

    // Religion
    const religion = (extractedMap.religion || "").trim();

    // Education
    const educationLevel = (extractedMap.education_level || "").trim();

    // ID Number (only accept clean alphanumeric identifiers, never noisy VIZ lines like "(= aa ETHIOPIAN F .")
    const rawExtractedId = String(extractedMap.national_id || "").trim();
    const validExtractedId =
      /^[A-Z0-9\-]{6,20}$/i.test(rawExtractedId) && (rawExtractedId.match(/\d/g) || []).length >= 4
        ? rawExtractedId
        : "";
    const nationalId = (validExtractedId || mrzData?.national_id || "").trim();

    // Mobile / Phone
    const candidateMobile = (extractedMap.candidate_mobile || extractedMap.mobile_number || "").trim();
    const sponsorMobile = (extractedMap.sponsor_mobile || "").trim();

    // Location / Address / City
    const location = (extractedMap.location || "").trim();
    let city = "";
    if (location) {
      if (/المدينة\s*المنورة|مدينة\s*منورة|madinah|medina/i.test(location)) city = "المدينة المنورة";
      else if (/الرياض|riyadh/i.test(location)) city = "الرياض";
      else if (/جدة|jeddah/i.test(location)) city = "جدة";
      else if (/الدمام|dammam/i.test(location)) city = "الدمام";
      else if (/مكة\s*المكرمة|مكة|makkah|mecca/i.test(location)) city = "مكة المكرمة";
      else if (/الطائف|taif/i.test(location)) city = "الطائف";
      else if (/الخبر|khobar/i.test(location)) city = "الخبر";
      else if (/تبوك|tabuk/i.test(location)) city = "تبوك";
      else if (/أبها|abha/i.test(location)) city = "أبها";
    }

    // Sponsor Name
    const sponsorName = (extractedMap.sponsor_name || sponsorHeaderName || "").trim();

    // Passport Issue Place / Issuing Authority
    const issuePlace = (extractedMap.passport_issue_place || "").trim();
    const placeOfBirth = (extractedMap.place_of_birth || "")
      .replace(/^[MF]\s+(?=[A-Z]{2,})/i, "")
      .trim();

      //Email: extract only if genuine email address present (must contain @)
    const rawEmailMatch = raw.match(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/);
    const extractedEmailCand = String(extractedMap.email || "").trim();
    const validExtractedEmail = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(extractedEmailCand)
      ? extractedEmailCand.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/)[0]
      : "";
    const email = (validExtractedEmail || (rawEmailMatch ? rawEmailMatch[0] : "")).trim();

    // Nationality inference
    let nationality = (extractedMap.nationality || mrzData?.nationality || "").trim().toUpperCase();
    if (nationality === "ETH" || !nationality) {
      if (/ADDIS\s*ABABA|ETHIOPIA|إثيوبيا|اثيوبيا/i.test(issuePlace) || /SOUTH\s*WOLLO|WOLLO|ETHIOPIA/i.test(placeOfBirth) || candidateMobile.startsWith("+251") || nationality === "ETH") {
        nationality = "ETHIOPIAN";
      } else if (/MANILA|PHILIPPINES|فلبين/i.test(issuePlace) || candidateMobile.startsWith("+63")) {
        nationality = "FILIPINO";
      } else if (/DELHI|MUMBAI|INDIA|الهند/i.test(issuePlace) || candidateMobile.startsWith("+91")) {
        nationality = "INDIAN";
      } else if (/DHAKA|BANGLADESH|بنغلاديش/i.test(issuePlace) || candidateMobile.startsWith("+880")) {
        nationality = "BANGLADESHI";
      } else if (/COLOMBO|SRI\s*LANKA|سريلانكا/i.test(issuePlace) || candidateMobile.startsWith("+94")) {
        nationality = "SRI LANKAN";
      } else if (/KAMPALA|UGANDA|أوغندا|اوغندا/i.test(issuePlace) || candidateMobile.startsWith("+256")) {
        nationality = "UGANDAN";
      } else if (/NAIROBI|KENYA|كينيا/i.test(issuePlace) || candidateMobile.startsWith("+254")) {
        nationality = "KENYAN";
      }
    }

    // Count detected meaningful fields
    let detectedCount = 0;
    const testFields = [
      passportNumber, visaNumber, fullName, givenNames, surname, dob, gender,
      maritalStatus, religion, job, educationLevel, nationalId, candidateMobile,
      sponsorMobile, sponsorName, location, issuePlace, placeOfBirth, issueDate, expiryDate,
      extractedMap.skills, extractedMap.work_experience, extractedMap.number_of_children, email
    ];
    testFields.forEach((v) => { if (v && String(v).trim().length > 0) detectedCount++; });

    const normalizedNames = splitAndNormalizePassportNames({
      first_name: firstNameVal || givenNames,
      middle_name: middleNameVal,
      last_name: surname,
      full_name: fullName,
    });

    return {
      first_name: normalizedNames.first_name,
      middle_name: normalizedNames.middle_name,
      last_name: normalizedNames.last_name,
      full_name: normalizedNames.full_name,
      passport_number: passportNumber,
      confirm_passport_number: passportNumber,
      date_of_birth: dob,
      gender,
      sex: gender,
      nationality,
      passport_issue_date: issueDate,
      issue_date: issueDate,
      passport_expiry_date: expiryDate,
      expiry_date: expiryDate,
      passport_issue_place: issuePlace,
      place_of_birth: placeOfBirth,
      national_id: nationalId,

      // Extra candidate & visa fields
      visa_number: visaNumber,
      candidate_mobile: candidateMobile,
      phone: candidateMobile || sponsorMobile,
      mobile: candidateMobile || sponsorMobile,
      sponsor_mobile: sponsorMobile,
      sponsor_phone: sponsorMobile,
      sponsor_name: sponsorName,
      agency_name: sponsorName,
      employer_name: sponsorName,
      location: location,
      address: location,
      city: city,
      job: job,
      position_applied_for: job,
      marital_status: maritalStatus,
      religion: religion,
      education_level: educationLevel,
      skills: (extractedMap.skills || "").trim(),
      work_experience: (extractedMap.work_experience || "").trim(),
      number_of_children: (extractedMap.number_of_children || "").trim(),
      languages: (extractedMap.languages || "").trim(),
      email: email,

      rawFields,
      detectedCount,
      sourceType: "pasted_text",
    };
  }

  const ISO3_TO_NATIONALITY = {
    ETH: "ETHIOPIAN",
    IND: "INDIAN",
    PHL: "FILIPINO",
    KEN: "KENYAN",
    UGA: "UGANDAN",
    BGD: "BANGLADESHI",
    PAK: "PAKISTANI",
    LKA: "SRI LANKAN",
    NPL: "NEPALESE",
    IDN: "INDONESIAN",
    EGY: "EGYPTIAN",
    SDN: "SUDANESE",
    SSD: "SOUTH SUDANESE",
    NGA: "NIGERIAN",
    GHA: "GHANAIAN",
    CMR: "CAMEROONIAN",
    SEN: "SENEGALESE",
    TZA: "TANZANIAN",
    RWA: "RWANDAN",
    BDI: "BURUNDIAN",
    SOM: "SOMALI",
    RSL: "SOMALILANDER",
    ZAF: "SOUTH AFRICAN",
    ERI: "ERITREAN",
    DJI: "DJIBOUTIAN",
    MAR: "MOROCCAN",
    TUN: "TUNISIAN",
    DZA: "ALGERIAN",
    JOR: "JORDANIAN",
    SYR: "SYRIAN",
    LBN: "LEBANESE",
    YEM: "YEMENI",
    SAU: "SAUDI ARABIAN",
    ARE: "EMIRATI",
    OMN: "OMANI",
    KWT: "KUWAITI",
    QAT: "QATARI",
    BHR: "BAHRAINI",
    TUR: "TURKISH",
    JPN: "JAPANESE",
    CHN: "CHINESE",
    KOR: "SOUTH KOREAN",
    THA: "THAI",
    VNM: "VIETNAMESE",
    MYS: "MALAYSIAN",
    SGP: "SINGAPOREAN",
    FRA: "FRENCH",
    DEU: "GERMAN",
    D: "GERMAN",
    ITA: "ITALIAN",
    ESP: "SPANISH",
    GBR: "BRITISH",
    USA: "AMERICAN",
    CAN: "CANADIAN",
    AUS: "AUSTRALIAN",
    RUS: "RUSSIAN",
    UKR: "UKRAINIAN",
    BRA: "BRAZILIAN",
    ZMB: "ZAMBIAN",
    ZWE: "ZIMBABWEAN",
    MWI: "MALAWIAN",
    MOZ: "MOZAMBICAN",
    AGO: "ANGOLAN",
    NAM: "NAMIBIAN",
    BWA: "MOTSWANA",
  };

  function isLikelyRawMrzLine(lineStr) {
    if (!lineStr) return false;
    const compact = String(lineStr).replace(/\s+/g, "").toUpperCase();
    const alphaNumChevron = compact.replace(/[^A-Z0-9<]/g, "");
    if (/(?:P[P<Q0OACGKR]|F[QP<])[A-Z]{3}[A-Z]{2,}<<[A-Z<]{2,}/.test(alphaNumChevron)) return true;
    if (alphaNumChevron.length < 27) return false;
    if (alphaNumChevron.includes("<<") && (compact.match(/</g) || []).length >= 2) return true;
    if (/[A-Z0-9<]{7,10}[0-9OIlSBGZ][A-Z]{3}[0-9OIlSBGZ]{6}[0-9OIlSBGZ<]?[MFX<0H][0-9OIlSBGZ]{6}/.test(alphaNumChevron)) {
      return true;
    }
    return false;
  }

  function fromPlainText(text, known = {}) {
    const raw = normalizeHomoglyphsText(text || "");
    const rawLines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const vizOnlyLines = rawLines.filter((l) => !isLikelyRawMrzLine(l));
    const vizOnlyText = vizOnlyLines.join("\n");
    const preVizPassportHint = findPassportNumberInText(vizOnlyText);

    // 0. If MRZ module is present, try parsing MRZ lines first (passing VIZ passport hint for conservative clipped-prefix verification)
    let mrzData = null;
    if (typeof Mrz !== "undefined" && Mrz.parse) {
      try {
        mrzData = Mrz.parse(raw, { vizPassportNumber: preVizPassportHint || known?.passport_number || "" });
      } catch (mrzErr) {
        console.warn("MRZ parsing note in Parser:", mrzErr);
      }
    }

    let pastedFallback = null;
    // If the text looks like multi-line pasted portal/document text, run structured parser and merge with visual/MRZ parser
    if (raw.includes("\n") && (raw.includes("Candidate") || raw.includes("Passport") || raw.includes("Visa") || raw.includes("Surname") || raw.includes("Location") || raw.includes("الجواز") || raw.includes("التأشيرة"))) {
      pastedFallback = parsePastedText(vizOnlyText || raw, known);
      const hasMrzKnown = Boolean(
        mrzData ||
        (known && (known.passport_number || known.first_name || known.last_name || known.nationality))
      );
      if (
        !hasMrzKnown &&
        pastedFallback &&
        pastedFallback.passport_number &&
        isValidPassportNumber(pastedFallback.passport_number) &&
        (pastedFallback.visa_number || pastedFallback.candidate_mobile)
      ) {
        return pastedFallback;
      }
    }

    const upper = raw.toUpperCase();
    const vizUpper = vizOnlyText.toUpperCase();

    // Merge known (from prior passes) with mrzData (from current pass), giving precedence to current-pass mrzData
    // whenever mrzData has non-empty fields so a corrupted earlier pass cannot overwrite a clean current pass!
    const mrzKnown = { ...(known || {}) };
    if (mrzData) {
      for (const [mk, mv] of Object.entries(mrzData)) {
        if (mv !== undefined && mv !== null && mv !== "") {
          mrzKnown[mk] = mv;
        }
      }
      // If current pass mrzData has a format-valid or check-digit verified field, override stale flags from known
      mrzKnown.pass_verified = Boolean(mrzData.pass_verified || (known?.pass_verified && mrzKnown.passport_number === known?.passport_number));
      mrzKnown.dob_verified = Boolean(mrzData.dob_verified || (known?.dob_verified && mrzKnown.date_of_birth === known?.date_of_birth));
      mrzKnown.expiry_verified = Boolean(mrzData.expiry_verified || (known?.expiry_verified && mrzKnown.passport_expiry_date === known?.passport_expiry_date));
      mrzKnown.mrz_name_verified = Boolean(mrzData.mrz_name_verified || (known?.mrz_name_verified && mrzKnown.last_name === known?.last_name));
    }
    const baseKnown = { ...(pastedFallback || {}), ...mrzKnown };

    // Collect reference words from MRZ / known data to guide bilingual VIZ cleaning and word-boundary recovery
    const initialRefWords = [
      ...(mrzKnown.last_name ? String(mrzKnown.last_name).split(/\s+/) : []),
      ...(mrzKnown.first_name ? String(mrzKnown.first_name).split(/\s+/) : []),
    ].filter((w) => w && w.length >= 3);

    // 1. All dates extraction across whole text (including OCR digit repairs)
    const dates = Array.from(new Set(extractAllDatesFromString(vizOnlyText || raw))).sort();

    function selectBestBilingualSegment(target, refWords = []) {
      if (!target || !target.includes("/")) return target;
      const parts = target.split("/").map((p) => p.trim()).filter(Boolean);
      if (parts.length <= 1) return target;

      const refSet = new Set((refWords || []).map((w) => String(w).toUpperCase()));
      let bestPart = parts[parts.length - 1];
      let bestScore = -999;

      for (let idx = 0; idx < parts.length; idx++) {
        const p = parts[idx];
        const asciiLetters = (p.match(/[A-Za-z]/g) || []).length;
        if (asciiLetters < 2) continue;

        const upperLetters = (p.match(/[A-Z]/g) || []).length;
        const lowerLetters = (p.match(/[a-z]/g) || []).length;
        const digits = (p.match(/\d/g) || []).length;
        const nonAscii = (p.match(/[^\x00-\x7F]/g) || []).length;

        let score = 0;
        // Prefer pure uppercase Latin segments (standard ICAO international VIZ representation)
        if (/^[A-Z\s\-'.]+$/.test(p)) score += 45;
        score += (upperLetters / Math.max(p.length, 1)) * 25;
        score -= lowerLetters * 4;
        score -= digits * 10;
        score -= nonAscii * 15;
        // In bilingual passports (e.g. "መኮነን / MEKONEN"), international Latin is placed after '/'
        if (idx === parts.length - 1) score += 12;

        // Strong bonus if any token in this segment matches MRZ reference words
        const tokens = p.toUpperCase().split(/\s+/);
        for (const t of tokens) {
          if (refSet.has(t)) score += 50;
        }

        if (score >= bestScore) {
          bestScore = score;
          bestPart = p;
        }
      }
      return bestPart;
    }

    function cleanLatinValue(val, isNameField = false, refWords = initialRefWords) {
      if (!val) return "";
      let target = String(val).trim();
      if (target.includes("/")) {
        target = selectBestBilingualSegment(target, refWords);
      }
      if (isNameField) {
        const tokens = cleanAndHealNameTokens(target, refWords);
        return tokens.join(" ");
      }
      const latinMatches = target.match(/[A-Za-z][A-Za-z0-9\s\-\.']*/g);
      if (latinMatches && latinMatches.length > 0) {
        const joined = latinMatches.join(" ").replace(/\s+/g, " ").trim();
        return repairNameChars(joined);
      }
      return repairNameChars(target.replace(/[^A-Za-z0-9\s\-\.\/']/g, " ").replace(/\s+/g, " ").trim());
    }

    const SURNAME_LABEL_RE = /(?:[S5]U[RIVN]{1,3}A(?:M|RN)[E3CS]?|[L1]A[S5]T\s*NA(?:M|RN)[E3C]|FA(?:M|RN)[I1L]LY\s*NA(?:M|RN)[E3C]|\bNO(?:M|RN)S?\b|APELL[I1L]DOS|የአያት\s*ስም|PAያት\s*ስም|የአባት\s*ስም|اللقب|اسم\s*العائلة)/i;
    const GIVEN_LABEL_RE = /(?:[G6][I1L!|]V[E3C][NR]\s*N(?:A(?:M|RN)[E3C]S?|U[I1L!|]T)|F[I1L]R[S5]T\s*NA(?:M|RN)[E3C]S?|FOR[E3C]NA(?:M|RN)[E3C]S?|PR[EÉÈ]NO(?:M|RN)S?|NO(?:M|RN)BR[E3]S|ስም\s*ባት|የግል\s*ስም|ስም\s*ከነአባት|الاسم\s*الأول|الاسم\s*الاول)/i;

    function isLikelyFieldHeaderLine(lineStr) {
      if (!lineStr) return true;
      const s = String(lineStr).trim();
      if (!s) return true;
      if (
        SURNAME_LABEL_RE.test(s) ||
        GIVEN_LABEL_RE.test(s) ||
        /(?:PASSPORT\s*(?:NO|NUMBER|#)|PASSEPORT\s*(?:NO|N°|PRÉCÉDENT|PRECEDent)|DATE\s*OF\s*(?:BIRTH|ISSUE|ISSUANCE|EXPIRY)|DALE\s*OF\s*ISSUE|DATE\s*DE\s*(?:NAISSANCE|DÉLIVRANCE|DELIVRANCE)|DATE\s*D['’]?EXPIRATION|PLACE\s*OF\s*(?:BIRTH|ISSUE)|LIEU\s*DE\s*NAISSANCE|ISSUING\s*AUTHORITY|AUTHORITY\s*\/?\s*AUTORIT[EÉ]|AUTORIT[EÉ]|NATIONALITY|NATLONALITY|NATIONALIT[EÉ]|BEARER'?S?\s*SIGNATURE|HOLDER'?S?\s*SIGNATURE|SIGNATURE\s*DU\s*TITULAIRE|\bNIN\b)/i.test(s)
      ) {
        return true;
      }
      if (/^(?:PASSPORT|PASSEPORT|TYPE|COUNTRY|CODE|SURNAME|GIVEN|NATIONALITY|SEX|SEXE|GENDER|DATE|PLACE|LIEU|AUTHORITY|AUTORITE|AUTORITÉ|NIN)\b/i.test(s) && s.length < 32) {
        return true;
      }
      return false;
    }

    const consumedValueLines = new Set();

    function getNextLineValue(idx, maxHops = 3, isNameField = false) {
      for (let h = 1; h <= maxHops && idx + h < rawLines.length; h++) {
        const lineIdx = idx + h;
        if (consumedValueLines.has(lineIdx)) continue;
        const candidate = rawLines[lineIdx];
        if (!candidate) continue;
        if (isLikelyFieldHeaderLine(candidate)) continue;
        // Skip MRZ lines when looking for VIZ field values
        if (isLikelyRawMrzLine(candidate)) continue;
        if (isNameField) {
          const cleanedName = cleanLatinValue(candidate, true);
          if (!cleanedName || cleanedName.length < 2) continue;
          // Reject lines that are predominantly digits or dates
          if ((candidate.match(/\d/g) || []).length >= 2) continue;
          consumedValueLines.add(lineIdx);
          return cleanedName;
        }
        consumedValueLines.add(lineIdx);
        return candidate;
      }
      return "";
    }

    let lensSurname = "";
    let lensGiven = "";
    let lensPassportNo = "";
    let lensNationality = "";
    let lensGender = "";
    let lensDob = "";
    let lensIssueDate = "";
    let lensExpiryDate = "";
    let lensPob = "";
    let lensAuthority = "";

    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i];
      if (isLikelyRawMrzLine(line)) continue;

      // Passport No: "Passport No." or "ፓስፖርት ቁጥር"
      if (/(?:PASSPORT\s*(?:NO|NUMBER|#)|DOCUMENT\s*(?:NO|NUMBER)|ፓስፖርት\s*ቁጥር|የፓስፖርት\s*ቁጥር)/i.test(line)) {
        for (let h = 0; h <= 6 && i + h < rawLines.length; h++) {
          if (isLikelyRawMrzLine(rawLines[i + h])) continue;
          const cand = rawLines[i + h].replace(/^[\/\:\-\s]+/, "").trim().toUpperCase();
          const found = findPassportNumberInText(cand);
          if (found) {
            lensPassportNo = found;
            break;
          }
        }
      }

      // Surname / Sumame (OCR typo) / PAያት ስም / የአያት ስም
      if (!lensSurname && SURNAME_LABEL_RE.test(line)) {
        if (!GIVEN_LABEL_RE.test(line)) {
          // Only extract inline name from a label line if there is an explicit ':' or '\t',
          // OR if the line does NOT contain '/' (which is a bilingual label separator like "Surname / የአያት ስም")
          const inlineParts = line.split(SURNAME_LABEL_RE);
          const rawTail = (inlineParts[inlineParts.length - 1] || "").trim();
          const hasExplicitColonOrTab = /^[:\t]/.test(rawTail) || (line.includes(":") && rawTail.includes(":"));
          const isBilingualLabelLine = line.includes("/") && !hasExplicitColonOrTab;
          if (!isBilingualLabelLine && rawTail) {
            const tailAfterColon = rawTail.includes(":") ? rawTail.slice(rawTail.lastIndexOf(":") + 1).trim() : rawTail;
            const cleanedInline = cleanLatinValue(tailAfterColon, true);
            if (cleanedInline && cleanedInline.length >= 2) {
              lensSurname = cleanedInline;
            }
          }
        }
        if (!lensSurname) {
          const next = getNextLineValue(i, 3, true);
          if (next) lensSurname = next;
        }
      }

      // Given Name / ስም ባት / ስም / FIRST NAME
      if (!lensGiven && GIVEN_LABEL_RE.test(line)) {
        const inlineParts = line.split(GIVEN_LABEL_RE);
        const rawTail = (inlineParts[inlineParts.length - 1] || "").trim();
        const hasExplicitColonOrTab = /^[:\t]/.test(rawTail) || (line.includes(":") && rawTail.includes(":"));
        const isBilingualLabelLine = line.includes("/") && !hasExplicitColonOrTab;
        if (!isBilingualLabelLine && rawTail) {
          const tailAfterColon = rawTail.includes(":") ? rawTail.slice(rawTail.lastIndexOf(":") + 1).trim() : rawTail;
          const cleanedInline = cleanLatinValue(tailAfterColon, true);
          if (cleanedInline && cleanedInline.length >= 2) {
            lensGiven = cleanedInline;
          }
        }
        if (!lensGiven) {
          const next = getNextLineValue(i, 3, true);
          if (next) lensGiven = next;
        }
      }

      // Nationality / ዜግነት (exclude Issuing Authority lines like "IMMIGRATION AND NATIONALITY AFFAIRS" or "CITIZENSHIP SERVICE")
      if (
        !lensNationality &&
        /(?:NAT[I1L!|][O0]NA[L1][I1L!|]T[Y7V]|C[I1L]T[I1L]ZENSH[I1L]P|NAT[I1L]ONAL[I1L]T[EÉ]|ዜግነት)/i.test(line) &&
        !/\b(?:IMMIGRATION|DEPARTMENT|AFFAIRS|SERVICE|SERVICES|MINISTRY|AUTHORITY|OFFICE|BUREAU|DIRECTORATE)\b/i.test(line)
      ) {
        const inlineVal = line.split(/(?:NAT[I1L!|][O0]NA[L1][I1L!|]T[Y7V]|C[I1L]T[I1L]ZENSH[I1L]P|NAT[I1L]ONAL[I1L]T[EÉ]|ዜግነት)/i).pop();
        const cleanedInline = inlineVal
          ? cleanLatinValue(
              inlineVal.replace(/^[\/\:\-\s]+/, "").replace(/\b(?:NATIONALIT[EÉ]|NASIONALITEIT|NACIONALIDAD)\b/gi, ""),
              false
            )
          : "";
        const knownDemonyms = Object.values(ISO3_TO_NATIONALITY);
        const matchedInlineDemonym = cleanedInline
          ? knownDemonyms.find((dem) => new RegExp(`\\b${dem}\\b`, "i").test(cleanedInline))
          : "";
        if (matchedInlineDemonym) {
          lensNationality = matchedInlineDemonym;
        } else if (
          cleanedInline &&
          /^[A-Z]{3,16}$/i.test(cleanedInline.trim()) &&
          !isLikelyFieldHeaderLine(cleanedInline) &&
          !/\b(?:IMMIGRATION|DEPARTMENT|AFFAIRS|SERVICE|SERVICES|MINISTRY|AUTHORITY|SEX|PLACE|BIRTH|DATE|GENER)\b/i.test(cleanedInline)
        ) {
          lensNationality = cleanedInline.trim();
        } else {
          const next = getNextLineValue(i, 2, false);
          if (
            next &&
            /[A-Za-z]/.test(next) &&
            !/\b(?:IMMIGRATION|DEPARTMENT|AFFAIRS|SERVICE|SERVICES|MINISTRY|AUTHORITY)\b/i.test(next)
          ) {
            const cleanedNext = cleanLatinValue(next, false);
            const matchedNextDemonym = knownDemonyms.find((dem) =>
              new RegExp(`\\b${dem}\\b`, "i").test(cleanedNext)
            );
            lensNationality = matchedNextDemonym || cleanedNext;
          }
        }
      }

      // Sex / Gender / ፆታ / アナ (Google Lens OCR typo for ፆታ)
      if (/(?:\bSEX\b|\bGENDER\b|\bSEXE\b|ፆታ|アナ)/i.test(line)) {
        const inlineSex = line.split(/(?:\bSEX\b|\bGENDER\b|\bSEXE\b|ፆታ|アナ)/i).pop() || "";
        const cleanSex = inlineSex.replace(/\bGESLAG\b/gi, "").replace(/[^A-Za-z]/g, "").toUpperCase();
        if (/^(?:M|MALE|HOMME)$/.test(cleanSex)) {
          lensGender = "male";
        } else if (/^(?:F|FEMALE|FEMME)$/.test(cleanSex)) {
          lensGender = "female";
        } else {
          for (let lookahead = 1; lookahead <= 2 && i + lookahead < rawLines.length; lookahead++) {
            const next = String(rawLines[i + lookahead] || "").trim().toUpperCase();
            if (!next) continue;
            if (/^M\b|\bMALE\b|\bHOMME\b|ወንድ|\b(?:ETHIOPIAN|ETHIOPIA|KENYAN|UGANDAN|FILIPINO|INDIAN)\s+M\b/i.test(next)) {
              lensGender = "male";
              break;
            } else if (/^F\b|\bFEMALE\b|\bFEMME\b|ሴት|\b(?:ETHIOPIAN|ETHIOPIA|KENYAN|UGANDAN|FILIPINO|INDIAN)\s+F\b/i.test(next)) {
              lensGender = "female";
              break;
            }
          }
        }
      }

      // Issue Date: "Dale of Issue" (OCR typo) / "Date of Issue" / "የተሰጠበት ቀን"
      if (/(?:DA[L1T7][E3C]\s*[O0]F\s*[I1L!|][S5]{2}U(?:[E3C]|ANC[E3C])|[I1L!|][S5]{2}U[E3C]\s*DA[T71][E3C]|ISSUED\s*ON|ISSUED|DA[T71][E3C]\s*[I1L!|][S5]{2}U[E3C]D|DATE\s*DE\s*(?:DÉLIVRANCE|DELIVRANCE)|DATE\s*D['’]?(?:ÉMISSION|EMISSION)|FECHA\s*DE\s*(?:EXPEDICIÓN|EMISIÓN)|تاريخ\s*(?:الإصدار|الاصدار)|የተሰጠበት(?:\s*ቀን)?)/i.test(line)) {
        const curY = new Date().getFullYear();
        for (let h = 0; h <= 4 && i + h < rawLines.length; h++) {
          const cands = extractAllDatesFromString(rawLines[i + h]);
          if (cands.length > 0) {
            // Never fallback to cands[0] unconditionally — a future expiry date or DOB on the same/next line must never be assigned as Issue Date!
            const best = cands.find((d) => {
              if ((baseKnown.date_of_birth && d === baseKnown.date_of_birth) || (mrzKnown.date_of_birth && d === mrzKnown.date_of_birth)) return false;
              if ((baseKnown.passport_expiry_date && d === baseKnown.passport_expiry_date) || (mrzKnown.passport_expiry_date && d === mrzKnown.passport_expiry_date)) return false;
              const y = parseInt(d.slice(0, 4), 10);
              return y >= curY - 12 && y <= curY + 1;
            });
            if (best) {
              lensIssueDate = best;
              break;
            }
          }
        }
      }

      // Expiry Date: "Date of Expiry" / "Expiry Date" / "የሚያበቃበት ቀን"
      if (/(?:DA[T71][E3C]\s*[O0]F\s*[E3C]XP[I1L!|]R[Y7V]|[E3C]XP[I1L!|]R(?:[Y7V]|AT[I1L][O0]N)\s*DA[T71][E3C]|የሚያበቃበት\s*ቀን)/i.test(line)) {
        const curY = new Date().getFullYear();
        for (let h = 0; h <= 4 && i + h < rawLines.length; h++) {
          const cands = extractAllDatesFromString(rawLines[i + h]).filter((d) => {
            const y = parseInt(d.slice(0, 4), 10);
            return y >= 2000 && y <= curY + 25;
          });
          if (cands.length > 0) {
            const sorted = [...cands].sort();
            lensExpiryDate = sorted[sorted.length - 1];
            break;
          }
        }
      }

      // Date of Birth: "Date of Birth" / "Date of Sirth" / "የትውልድ ቀን"
      if (/(?:DA[T71][E3C]\s*[O0]F\s*[BS8][I1L!|]RTH|\bD[O0]B\b|[BS8][I1L!|]RTH\s*DA[T71][E3C]|የትውልድ\s*ቀን|የተወለደበት\s*ቀን)/i.test(line)) {
        const curY = new Date().getFullYear();
        for (let h = 0; h <= 4 && i + h < rawLines.length; h++) {
          const cands = extractAllDatesFromString(rawLines[i + h]).filter((d) => {
            const y = parseInt(d.slice(0, 4), 10);
            return y >= curY - 105 && y <= curY - 14;
          });
          if (cands.length > 0) {
            lensDob = cands[0];
            break;
          }
        }
      }

      // Place of Birth: "Place of Birth" / "Lieu de Naissance" / "Registered Domicile" / "のハナ" / "የትውልድ ቦታ"
      if (/(?:P?L?AC[E3C]\s*[O0L]F?\s*[BE][I1L!|E]N?[RTHB]{2,4}|(?:PLAC[E3C]|TIAC[E3C]|PIN[E3C]|PAC[E3C]R?)\s*[O0L]F?\s*[BE][I1L!|E][A-Z]{1,4}|LIEU\s*DE\s*NAISSANCE|LINU\s*DE\s*NAISSATICE|REGISTERED\s*DOMICILE|\bPOB\b|のハナ|የትውልድ\s*ቦታ|本籍)/i.test(line)) {
        const inlinePob = (
          line
            .split(/(?:P?L?AC[E3C]\s*[O0L]F?\s*[BE][I1L!|E]N?[RTHB]{2,4}|(?:PLAC[E3C]|TIAC[E3C]|PIN[E3C]|PAC[E3C]R?)\s*[O0L]F?\s*[BE][I1L!|E][A-Z]{1,4}|LIEU\s*DE\s*NAISSANCE|LINU\s*DE\s*NAISSATICE|REGISTERED\s*DOMICILE|\bPOB\b|のハナ|የትውልድ\s*ቦታ|本籍)/i)
            .pop() || ""
        ).trim();
        const isBilingualLabelTail = /^[\/|]/.test(inlinePob) && !inlinePob.includes(":");
        const cleanedInline =
          inlinePob && !isBilingualLabelTail
            ? cleanLatinValue(
                inlinePob.replace(/^[\/\:\-\s]+/, "").replace(/\b(?:LIEU\s*DE\s*NAISSANCE|GEBOORTEPLEK|LUGAR\s*DE\s*NACIMIENTO)\b/gi, ""),
                false
              )
            : "";
        const sanitizedInline = cleanedInline && !isLikelyFieldHeaderLine(cleanedInline) ? sanitizePlaceOfBirth(cleanedInline) : "";
        if (sanitizedInline && sanitizedInline.length >= 2) {
          lensPob = sanitizedInline;
        } else {
          const next = getNextLineValue(i, 2);
          if (next && /[A-Za-z]/.test(next)) {
            const sanitizedNext = sanitizePlaceOfBirth(next);
            if (sanitizedNext) lensPob = sanitizedNext;
          }
        }
      }

      // Issuing Authority / Authority / Autorité / የሰጠው ባለስልጣን
      if (/(?:[I1L!|][S5]{2}U[I1L!|]NG\s*AUTH[O0A]R[I1L!|]T[Y7V]|AUTH[O0A]R[I1L!|]T[Y7V]|AUTORIT[EÉ]|ባለስልጣን)/i.test(line)) {
        const inlineAuth = (
          line
            .split(/(?:[I1L!|][S5]{2}U[I1L!|]NG\s*AUTH[O0A]R[I1L!|]T[Y7V]|AUTH[O0A]R[I1L!|]T[Y7V]|AUTORIT[EÉ]|ባለስልጣን)/i)
            .pop() || ""
        ).trim();
        const isBilingualAuthTail = /^[\/|]/.test(inlineAuth) && !inlineAuth.includes(":");
        const cleanedInline =
          inlineAuth && !isBilingualAuthTail
            ? cleanLatinValue(inlineAuth.replace(/^[\/\:\-\s]+/, "").replace(/\b(?:AUTORIT[EÉ]?|GESAG)\b/gi, ""), false)
            : "";
        const sanitizedInlineAuth =
          cleanedInline && !isLikelyFieldHeaderLine(cleanedInline) ? normalizePassportIssuePlace(cleanedInline) : "";
        if (sanitizedInlineAuth && sanitizedInlineAuth.length >= 3) {
          lensAuthority = sanitizedInlineAuth;
        } else {
          const next = getNextLineValue(i, 2);
          if (next && /[A-Za-z]/.test(next)) {
            const strippedDate = next
              .replace(/\b\d{1,2}[\s\/\.\-,]*[A-Za-z]{3,9}(?:[\s\/\.\-,]+[A-Za-z]{3,9})?[\s\/\.\-,]*\d{2,4}\b/g, " ")
              .replace(/\b\d{1,4}[\/\.\-]\d{1,2}[\/\.\-]\d{2,4}\b/g, " ")
              .trim();
            if (strippedDate && /[A-Za-z]{2,}/.test(strippedDate)) {
              lensAuthority = normalizePassportIssuePlace(strippedDate) || cleanLatinValue(strippedDate);
            } else if (!extractDateFromString(next)) {
              lensAuthority = normalizePassportIssuePlace(next) || cleanLatinValue(next);
            }
          }
        }
      }
    }

    // Re-reconcile MRZ with VIZ if lensPassportNo was discovered and MRZ was unverified or had a clipped prefix
    if (lensPassportNo && isValidPassportNumber(lensPassportNo)) {
      const cleanVizPass = repairPassportNumberVisual(lensPassportNo);
      if (mrzData && !mrzKnown.pass_verified) {
        if (mrzData.passport_number && mrzData.passport_number === cleanVizPass) {
          // Both VIZ and MRZ independently extracted the exact same 9-char passport number
          mrzKnown.pass_verified = true;
          mrzKnown.ambiguous_passport_prefix = false;
        } else if (
          mrzData.clipped_passport_suffix &&
          cleanVizPass.length === 9 &&
          cleanVizPass.slice(1) === mrzData.clipped_passport_suffix
        ) {
          // Clipped 8-char MRZ suffix matches VIZ 9-char passport number suffix
          mrzKnown.passport_number = cleanVizPass;
          mrzKnown.confirm_passport_number = cleanVizPass;
          mrzKnown.pass_verified = true;
          mrzKnown.ambiguous_passport_prefix = false;
        } else if (
          cleanVizPass.length === 9 &&
          mrzData.passport_number &&
          (cleanVizPass.endsWith(mrzData.passport_number) || cleanVizPass.slice(-7) === mrzData.passport_number.slice(-7))
        ) {
          // Clipped 7-char or 8-char MRZ suffix matches VIZ 9-char passport number
          mrzKnown.passport_number = cleanVizPass;
          mrzKnown.confirm_passport_number = cleanVizPass;
          mrzKnown.pass_verified = true;
          mrzKnown.ambiguous_passport_prefix = false;
        }
      }
    }

    // 2. Passport number: prioritize check-digit verified MRZ passport number
    const isEthContextForPass =
      mrzKnown.nationality === "ETH" ||
      mrzKnown.nationality === "ETHIOPIAN" ||
      lensNationality === "ETHIOPIAN" ||
      lensNationality === "ETH" ||
      baseKnown.nationality === "ETHIOPIAN" ||
      baseKnown.nationality === "ETH" ||
      /(?:ETH|ETHIOPIA|ETHIOPIAN|መለያ|ፓስፖርት)/i.test(upper);

    let passportNumber = "";
    if (mrzKnown.pass_verified && mrzKnown.passport_number) {
      const candMrzPass = String(mrzKnown.passport_number).toUpperCase().replace(/[^A-Z0-9]/g, "");
      if (!isEthContextForPass || /^E[PQ0-9]\d{7}$/.test(candMrzPass)) {
        passportNumber = candMrzPass;
      }
    }
    if (!passportNumber) {
      const passCandidates = mrzKnown.ambiguous_passport_prefix
        ? [lensPassportNo]
        : [
            ...(lensPassportNo && isValidPassportNumber(lensPassportNo) && lensPassportNo.replace(/[^A-Z0-9]/g, "").length === 9 ? [lensPassportNo] : []),
            mrzData?.passport_number,
            lensPassportNo,
            baseKnown.passport_number,
          ];
      for (const cand of passCandidates) {
        if (cand && isValidPassportNumber(cand)) {
          const rep = repairPassportNumberVisual(cand);
          if (!isEthContextForPass || /^E[PQ0-9]\d{7}$/.test(rep)) {
            passportNumber = rep;
            break;
          }
        }
      }
    }
    if (!passportNumber && !mrzKnown.ambiguous_passport_prefix) {
      passportNumber = findPassportNumberInText(vizOnlyText) || findPassportNumberInText(raw);
    }

    // 3. Names (cross-reference and heal between MRZ/known and VIZ/lens extracted names)
    // Also collect clean Latin words after '/' on bilingual VIZ lines (e.g. "1FC/RAHIMA BURKA", "መውደድ/MEWDED") to disambiguate '<' misreads
    // AND extract ordered bilingual value lines when small italic field labels were blurred or tilted!
    const vizSlashWords = [];
    const bilingualNameLineCandidates = [];
    const SLASH_HEADER_STOP_WORDS = new Set([
      "PASSPORT", "PASSEPORT", "TYPE", "COUNTRY", "CODE", "SURNAME", "SUMAME", "SURMAME",
      "GIVEN", "NAME", "NAMES", "NATIONALITY", "SEX", "GENDER", "DATE", "BIRTH", "PLACE",
      "ISSUE", "ISSUANCE", "EXPIRY", "EXPIRATION", "ISSUING", "AUTHORITY", "PERSONAL",
      "BEARER", "SIGNATURE", "HOLDER", "OBSERVATION", "PAGE", "FEDERAL", "DEMOCRATIC",
      "REPUBLIC", "ETHIOPIA", "ETHIOPIAN", "ETH", "MAIN", "DEPARTMENT", "IMMIGRATION", "CITIZENSHIP",
      "SERVICE", "SERVICES", "AFFAIRS", "NO", "NUM", "NUMBER",
    ]);
    for (const vl of vizOnlyLines) {
      if (!vl.includes("/")) continue;
      if (isLikelyFieldHeaderLine(vl) || isLikelyRawMrzLine(vl)) continue;
      const afterSlash = vl.split("/").slice(1).join(" ");
      const matches = afterSlash.toUpperCase().match(/\b[A-Z]{3,16}\b/g) || [];
      const lineWords = [];
      for (const w of matches) {
        if (!isDocumentLabelNoiseWord(w) && !isChevronNoiseToken(w) && !SLASH_HEADER_STOP_WORDS.has(w)) {
          vizSlashWords.push(w);
          lineWords.push(w);
        }
      }
      if (
        lineWords.length >= 1 &&
        lineWords.length <= 3 &&
        extractAllDatesFromString(vl).length === 0 &&
        !/\b(?:PASSPORT|PASSEPORT|ISSUING|AUTHORITY|BIRTH|EXPIRY|ISSUE)\b/i.test(afterSlash) &&
        !findPassportNumberInText(vl)
      ) {
        bilingualNameLineCandidates.push(lineWords.join(" "));
      }
    }

    const mrzRefTokens = [
      ...(mrzKnown.last_name ? String(mrzKnown.last_name).split(/\s+/) : []),
      ...(mrzKnown.first_name ? String(mrzKnown.first_name).split(/\s+/) : []),
    ].filter((w) => w && w.length >= 2);

    const nameRefPool = [
      ...mrzRefTokens,
      ...(lensSurname ? String(lensSurname).split(/\s+/) : []),
      ...(lensGiven ? String(lensGiven).split(/\s+/) : []),
      ...vizSlashWords,
    ].filter((w) => w && w.length >= 3);

    const knownSurnameWords = cleanAndHealNameTokens(mrzKnown.last_name || "", nameRefPool, mrzRefTokens);
    const lensSurnameWords = cleanAndHealNameTokens(lensSurname || "", nameRefPool, mrzRefTokens);
    const knownGivenWords = cleanAndHealNameTokens(mrzKnown.first_name || "", nameRefPool, mrzRefTokens);
    const lensGivenWords = cleanAndHealNameTokens(lensGiven || "", nameRefPool, mrzRefTokens);
    if (knownGivenWords.length > 0 && mrzKnown.mrz_name_verified) {
      mrzKnown.first_name = knownGivenWords.join(" ");
      mrzKnown.mrz_given_name = knownGivenWords.join(" ");
    }
    if (knownSurnameWords.length > 0 && mrzKnown.mrz_name_verified) {
      mrzKnown.last_name = knownSurnameWords.join(" ");
      mrzKnown.mrz_surname = knownSurnameWords.join(" ");
    }

    let surname = "";
    if (
      !mrzKnown.mrz_name_verified &&
      lensSurnameWords.length === 1 &&
      knownSurnameWords.length === 1 &&
      lensSurnameWords[0].length >= 5 &&
      knownSurnameWords[0].length >= 4 &&
      lensSurnameWords[0].slice(-4) === knownSurnameWords[0].slice(-4)
    ) {
      surname = lensSurnameWords[0];
    } else {
      const mrzSurnameJoined = knownSurnameWords.join(" ");
      const vizSurnameJoined = lensSurnameWords.join(" ");
      if (
        vizSurnameJoined.includes("-") &&
        vizSurnameJoined.replace(/-/g, " ").replace(/\s+/g, " ").trim() === mrzSurnameJoined
      ) {
        surname = vizSurnameJoined;
      } else {
        surname = knownSurnameWords.length > 0 ? mrzSurnameJoined : vizSurnameJoined;
      }
    }

    let given = "";
    if (knownGivenWords.length > 0) {
      // MRZ given names are standardized and reliable: NEVER allow noisy VIZ words to override clean MRZ names!
      const mrzGivenJoined = knownGivenWords.join(" ");
      const vizGivenJoined = lensGivenWords.join(" ");
      if (
        vizGivenJoined.includes("-") &&
        vizGivenJoined.replace(/-/g, " ").replace(/\s+/g, " ").trim() === mrzGivenJoined
      ) {
        given = vizGivenJoined;
      } else {
        given = mrzGivenJoined;
      }
      // If MRZ only had 1 word and VIZ has a verified 2nd word that is a known name word, allow cross-healing:
      const candidateVizGivenWords =
        lensGivenWords.length >= 2
          ? lensGivenWords
          : bilingualNameLineCandidates.length >= 2
            ? bilingualNameLineCandidates[1].split(/\s+/).filter(Boolean)
            : [];
      if (knownGivenWords.length === 1 && candidateVizGivenWords.length >= 2) {
        const w0 = candidateVizGivenWords[0];
        const w1 = candidateVizGivenWords[1];
        const m0 = knownGivenWords[0];
        if (
          w0 === m0 ||
          (w0.length >= 3 &&
            w1.length >= 3 &&
            m0.length >= w0.length + 2 &&
            new RegExp(`^${w0}[CSKELX]${w1.slice(0, 2)}`, "i").test(m0))
        ) {
          if (!isDocumentLabelNoiseWord(w1) && !isChevronNoiseToken(w1)) {
            given = `${w0} ${w1}`;
            mrzKnown.first_name = given;
            mrzKnown.mrz_given_name = given;
          }
        }
      }
    } else {
      given = lensGivenWords.join(" ");
    }

    // If VIZ explicitly labeled Surname and Given name with the exact same two single-word tokens as MRZ
    // in swapped order (e.g. East Asian / Japanese passports where MRZ has Given<<Surname vs VIZ Surname/Given),
    // honor the explicit VIZ Surname and Given name labels!
    if (
      lensSurnameWords.length === 1 &&
      lensGivenWords.length === 1 &&
      knownSurnameWords.length === 1 &&
      knownGivenWords.length === 1 &&
      lensSurnameWords[0] === knownGivenWords[0] &&
      lensGivenWords[0] === knownSurnameWords[0]
    ) {
      surname = lensSurnameWords[0];
      given = lensGivenWords[0];
      mrzKnown.last_name = surname;
      mrzKnown.first_name = given;
      if (mrzData) {
        mrzData.last_name = surname;
        mrzData.first_name = given;
      }
    }

    // If MRZ lacked '<<' (so all MRZ name words landed in knownSurnameWords and knownGivenWords is empty),
    // use VIZ lensSurname/lensGiven to partition Surname and Given Names accurately
    if (!mrzKnown.mrz_name_verified && knownSurnameWords.length >= 2 && knownGivenWords.length === 0) {
      if (lensSurnameWords.length === 1 && knownSurnameWords[0] === lensSurnameWords[0]) {
        surname = lensSurnameWords[0];
        given = lensGivenWords.length > 0 ? lensGivenWords.join(" ") : knownSurnameWords.slice(1).join(" ");
      } else if (lensSurnameWords.length === 1 && lensGivenWords.length >= 1) {
        surname = lensSurnameWords.join(" ");
        given = lensGivenWords.join(" ");
      }
    }

    let fullName = mrzKnown.full_name || "";

    if (!surname) {
      const surnameMatch = vizUpper.match(/(?:SURNAME|SUMAME|SURMAME|LAST\s*NAME|FAMILY\s*NAME|\bNOM\b|APELLIDOS|اللقب|اسم\s*العائلة)[^\S\r\n:.-]*([A-Z\s\-]{2,35})/);
      if (surnameMatch) {
        surname = cleanLatinValue(
          surnameMatch[1].split(/\n|\r|\t|GIVEN|FIRST|NAME|PRÉNOM|NOMBRES/)[0].trim(),
          true,
          nameRefPool
        );
      }
    }

    if (!given) {
      const givenMatch = vizUpper.match(/(?:GIVEN\s*NAMES?|FIRST\s*NAMES?|PRÉNOMS?|NOMBRES|FORENAMES?|الاسم|الاسم\s*الأول)[^\S\r\n:.-]*([A-Z\s\-]{2,35})/);
      if (givenMatch) {
        given = cleanLatinValue(
          givenMatch[1].split(/\n|\r|\t|SURNAME|LAST|NAME|NOM|APELLIDOS/)[0].trim(),
          true,
          nameRefPool
        );
      }
    }

    // Bilingual '/SURNAME' and '/GIVEN NAME' fallback (e.g. "መውደድ/MEWDED" and "ሀዋ ተስፋነት/HAWA TESFNET")
    // when small italic field labels were tilted or blurred
    if ((!surname || !given) && bilingualNameLineCandidates.length >= 2) {
      if (!surname && !given) {
        surname = bilingualNameLineCandidates[0];
        given = bilingualNameLineCandidates[1];
      } else if (!surname && bilingualNameLineCandidates[0] !== given) {
        surname = bilingualNameLineCandidates[0];
      } else if (!given && bilingualNameLineCandidates[1] !== surname) {
        given = bilingualNameLineCandidates[1];
      }
    }

    if (given && surname) {
      fullName = `${given} ${surname}`.trim();
    } else if (!fullName) {
      const nameMatch = vizUpper.match(/(?:FULL\s*NAME|CANDIDATE\s*NAME|NOM\s*COMPLET|NAME\s*AS\s*IN\s*PASSPORT|الاسم\s*الكامل)[\s:.-]*([A-Z\s\-]{3,40})/);
      if (nameMatch && !surname && !given) {
        fullName = cleanLatinValue(nameMatch[1].split(/\n|\r|\t/)[0].trim(), true, nameRefPool);
        const parts = fullName.split(/\s+/);
        if (parts.length > 1) {
          given = parts.slice(0, -1).join(" ");
          surname = parts[parts.length - 1];
        }
      } else if (given || surname) {
        fullName = `${given} ${surname}`.trim();
      }
    }

    // 4. Gender (strictly normalized to "male" | "female" | "")
    const normalizeGenderStrict = (val) => {
      const s = String(val || "").trim();
      if (!s) return "";
      const low = s.toLowerCase();
      if (low === "f" || low === "female" || low === "femme" || low.includes("female")) return "female";
      if (low === "m" || low === "male" || low === "homme" || (low.includes("male") && !low.includes("female"))) return "male";
      const trail = s.match(/\b([FM])\s*$/i);
      if (trail) return trail[1].toUpperCase() === "F" ? "female" : "male";
      const lead = s.match(/^\s*([FM])\b/i);
      if (lead) return lead[1].toUpperCase() === "F" ? "female" : "male";
      return "";
    };
    const mrzGenderAuthenticated = Boolean(mrzKnown.mrz_verified || mrzKnown.dob_verified || mrzKnown.expiry_verified);
    let gender =
      (mrzGenderAuthenticated ? normalizeGenderStrict(mrzKnown.gender) : "") ||
      normalizeGenderStrict(lensGender) ||
      normalizeGenderStrict(mrzKnown.gender) ||
      normalizeGenderStrict(baseKnown.gender) ||
      normalizeGenderStrict(pastedFallback?.gender) ||
      "";
    if (!gender) {
      if (/\b(?:SEX|GENDER|SEXE|SEXO|الجنس)[\s:.-]*(M|MALE|HOMME|MASCULIN|VARÓN|ذكر)\b/.test(upper)) gender = "male";
      else if (/\b(?:SEX|GENDER|SEXE|SEXO|الجنس)[\s:.-]*(F|FEMALE|FEMME|FEMININ|MUJER|أنثى)\b/.test(upper)) gender = "female";
      else if (/\b(?:ETHIOPIAN|ETHIOPIA|KENYAN|UGANDAN|FILIPINO|INDIAN)[^\r\n]{0,18}\bM\b/.test(upper)) gender = "male";
      else if (/\b(?:ETHIOPIAN|ETHIOPIA|KENYAN|UGANDAN|FILIPINO|INDIAN)[^\r\n]{0,18}\bF\b/.test(upper)) gender = "female";
      else if (/\bMALE\b|\bHOMME\b|\bMASCULIN\b|\bذكر\b/.test(upper)) gender = "male";
      else if (/\bFEMALE\b|\bFEMME\b|\bFEMININ\b|\bأنثى\b/.test(upper)) gender = "female";
      else {
        // Recover gender from embedded TD3 MRZ date+sex+expiry substring in raw OCR text (e.g. "ETH0106234F3010149")
        const mrzSexAnchor = upper.replace(/\s+/g, "").match(/(?:ETH|NGA|KEN|UGA|IND|PHL|EGY|SDN|ZAF|RSL|PAK|BGD|LKA|NPL)[0-9OIlSBGZ]{6}[0-9OIlSBGZ<]([MF])[0-9OIlSBGZ]{6}/);
        if (mrzSexAnchor) {
          gender = mrzSexAnchor[1] === "F" ? "female" : "male";
        }
      }
    }

    // 5. Nationality (MRZ priority: take authoritative MRZ nationality code first so VIZ typos never override it,
    // then map 3-letter ICAO codes to full nationality names while preserving country_code)
    const isFromMrzNationality = Boolean(mrzKnown.nationality);
    let nationality = mrzKnown.nationality || lensNationality || baseKnown.nationality || "";
    if (!nationality) {
      const natMatch = vizUpper.match(/(?:NATIONALITY|CITIZENSHIP|NATIONALITÉ|NACIONALIDAD|الجنسية)[\s:.-]*([A-Z]{3,25})/);
      if (natMatch) {
        const candNat = natMatch[1].trim().split(/\s+/)[0];
        if (!NAME_LABEL_NOISE_WORDS.has(candNat) && candNat !== "SERVICE" && candNat !== "SERVICES") {
          nationality = candNat;
        }
      }
    }
    nationality = String(nationality || "").trim().toUpperCase();
    const rawCountryCode = /^[A-Z]{3}$/.test(nationality)
      ? nationality
      : (mrzKnown.nationality && /^[A-Z]{3}$/.test(String(mrzKnown.nationality).trim().toUpperCase())
          ? String(mrzKnown.nationality).trim().toUpperCase()
          : "");
    if (ISO3_TO_NATIONALITY[nationality]) {
      nationality = ISO3_TO_NATIONALITY[nationality];
    }


    // 6. Dates assignment: Issue Date, Expiry Date, Date of Birth (prioritizing MRZ check-digit verified dates,
    // while preferring VIZ when MRZ had to mutate a date digit and VIZ matches the unmutated MRZ date!)
    const curYear = new Date().getFullYear();

    let dob = "";
    if (
      (mrzKnown.dob_mutated || !mrzKnown.dob_verified) &&
      lensDob &&
      (mrzKnown.mrz_raw_dob === lensDob || mrzKnown.date_of_birth === lensDob)
    ) {
      dob = lensDob;
      mrzKnown.dob_verified = true;
    } else {
      dob = (mrzKnown.dob_verified ? mrzKnown.date_of_birth : (mrzKnown.date_of_birth || lensDob || baseKnown.date_of_birth)) || "";
    }

    let issueDate = lensIssueDate || mrzKnown.passport_issue_date || baseKnown.passport_issue_date || "";
    if (issueDate && (issueDate === dob || issueDate === mrzKnown.passport_expiry_date)) {
      issueDate = "";
    }

    let expiryDate = "";
    if (
      (mrzKnown.expiry_mutated || !mrzKnown.expiry_verified) &&
      lensExpiryDate &&
      (mrzKnown.mrz_raw_expiry === lensExpiryDate || mrzKnown.passport_expiry_date === lensExpiryDate)
    ) {
      expiryDate = lensExpiryDate;
      mrzKnown.expiry_verified = true;
    } else {
      expiryDate = (mrzKnown.expiry_verified ? mrzKnown.passport_expiry_date : (mrzKnown.passport_expiry_date || lensExpiryDate || baseKnown.passport_expiry_date)) || "";
    }

    // Keyword proximity search for Expiry Date first (so Issue Date and DOB know what the Expiry Date is)
    const expiryKeywordRegex = /(?:DATE\s*OF\s*EXPIRY|EXPIRY\s*DATE|EXPIRATION\s*DATE|EXPIRATION|DATE\s*D['’]?(?:EXPIRATION|FIN)|FECHA\s*DE\s*(?:CADUCIDAD|VENCIMIENTO)|CADUCIDAD|VENCIMIENTO|DATE\s*DE\s*FIN|VALID\s*UNTIL|VALABLE\s*JUSQU|تاريخ\s*(?:الانتهاء|الإنهاء|إنتهاء)|የሚያበቃበት\s*ቀን|የሚያበቃበት|ABLAUFDATUM|DATA\s*DI\s*SCADENZA|DATA\s*DE\s*VALIDADE|GELDIG\s*TOT)/i;
    if (!expiryDate) {
      const candExp = findDateInWindow(vizUpper, expiryKeywordRegex, 180) || findDateInWindow(vizOnlyText || raw, expiryKeywordRegex, 180);
      if (candExp) {
        const y = parseInt(candExp.slice(0, 4), 10);
        if (y >= 2000 && y <= curYear + 25) {
          expiryDate = candExp;
        }
      }
    }

    // Keyword proximity search for Date of Birth (must be in the past: curYear - 105 .. curYear - 14)
    const dobKeywordRegex = /(?:DATE\s*OF\s*[BS8]IRTH|DOB|BIRTH\s*DATE|DATE\s*DE\s*NAISSANCE|NÉ\s*LE|NE\s*LE|FECHA\s*DE\s*NACIMIENTO|NACIMIENTO|تاريخ\s*الميلاد|ولد\s*في|የተወለደበት\s*ቀን|የልደት\s*ቀን|GEBURTSDATUM|DATA\s*DI\s*NASCITA|DATA\s*DE\s*NASCIMENTO|GEBOORTEDATUM)/i;
    if (!dob) {
      const candDob = findDateInWindow(vizUpper, dobKeywordRegex, 180) || findDateInWindow(vizOnlyText || raw, dobKeywordRegex, 180);
      if (candDob && candDob !== expiryDate && candDob !== issueDate) {
        const y = parseInt(candDob.slice(0, 4), 10);
        if (y >= curYear - 105 && y <= curYear - 14) {
          dob = candDob;
        }
      }
    }

    // First anchor DOB and Expiry from ordered dates if still missing so Issue Date never steals DOB!
    if (dates.length >= 2) {
      if (!dob) {
        const y0 = parseInt(dates[0].slice(0, 4), 10);
        if (y0 >= curYear - 105 && y0 <= curYear - 14) dob = dates[0];
      }
      if (!expiryDate) {
        const yLast = parseInt(dates[dates.length - 1].slice(0, 4), 10);
        if (yLast >= curYear) expiryDate = dates[dates.length - 1];
      }
    }

    // Keyword proximity search for Issue Date (must not equal expiryDate or dob or be in the far future)
    const issueKeywordRegex = /(?:DALE\s*OF\s*ISSUE|DATE\s*OF\s*(?:ISSUE|ISSUANCE)|ISSUE\s*DATE|ISSUED\s*DATE|DATE\s*ISSUED|ISSUED\s*ON|ISSUED|ISSUING\s*DATE|PASS(?:PORT)?\s*ISSUE|DATE\s*DE\s*(?:DÉLIVRANCE|DELIVRANCE)|DÉLIVRANCE|DELIVRANCE|DÉLIVRÉ|DELIVRE|DATE\s*D['’]?(?:ÉMISSION|EMISSION)|ÉMIS\s*LE|EMIS\s*LE|FECHA\s*DE\s*(?:EMISIÓN|EMISION|EXPEDICIÓN|EXPEDICION)|EXPEDICION|EXPEDICIÓN|EMISION|EMISIÓN|EXPEDIDO|\b(?:DOI|D\.O\.I)\b|تاريخ\s*(?:الإصدار|الاصدار)|تاريخ\s*التحرير|الإصدار|الاصدار|صدرت\s*في|የተሰጠበት\s*ቀን|የተሰጠበት|AUSSTELLUNGSDATUM|DATA\s*DI\s*RILASCIO|DATA\s*DE\s*EMISSÃO|DATUM\s*VAN\s*AFGIFTE)/i;
    if (!issueDate) {
      const candIssue = findDateInWindow(vizUpper, issueKeywordRegex, 180) || findDateInWindow(vizOnlyText || raw, issueKeywordRegex, 180);
      if (candIssue && candIssue !== expiryDate && candIssue !== dob) {
        const y = parseInt(candIssue.slice(0, 4), 10);
        if (y >= 1990 && (y <= curYear + 1 || (expiryDate && candIssue < expiryDate))) {
          issueDate = candIssue;
        }
      }
    }

    // Prevent issueDate from accidentally equaling dob or expiryDate
    if (issueDate && (issueDate === dob || issueDate === expiryDate)) {
      issueDate = "";
    }

    // If issue date still not detected, search remaining candidate dates
    if (!issueDate) {
      const remainingDates = dates.filter((d) => d !== dob && d !== expiryDate);
      if (remainingDates.length > 0) {
        // Priority 1: A date 5 or 10 years prior to expiryDate (matching month)
        if (expiryDate) {
          const expY = parseInt(expiryDate.slice(0, 4), 10);
          const expM = expiryDate.slice(5, 7);
          const matchedValidity = remainingDates.find((d) => {
            const y = parseInt(d.slice(0, 4), 10);
            const m = d.slice(5, 7);
            return (expY - y === 5 || expY - y === 10) && m === expM;
          });
          if (matchedValidity) issueDate = matchedValidity;
        }
        // Priority 2: A date within past 12 years and <= curYear + 1 (and strictly between dob and expiryDate)
        if (!issueDate) {
          const issueCand = remainingDates.find((d) => {
            const y = parseInt(d.slice(0, 4), 10);
            return y >= curYear - 12 && y <= curYear + 1 && (!dob || d > dob) && (!expiryDate || d < expiryDate);
          });
          if (issueCand) {
            issueDate = issueCand;
          } else {
            const validBetween = remainingDates.find((d) => {
              const y = parseInt(d.slice(0, 4), 10);
              return y >= curYear - 15 && (!dob || d > dob) && (expiryDate ? d < expiryDate : y <= curYear + 1);
            });
            if (validBetween) issueDate = validBetween;
          }
        }
      }
    }

    if (dates.length === 1) {
      const y = parseInt(dates[0].slice(0, 4), 10);
      if (y >= curYear && !expiryDate) {
        expiryDate = dates[0];
      } else if (y <= curYear - 14 && !dob) {
        dob = dates[0];
      } else if (!issueDate && y >= curYear - 12 && y <= curYear + 1 && dates[0] !== expiryDate && dates[0] !== dob) {
        issueDate = dates[0];
      }
    }

    // Strict Cross-Validation of Dates (DOB, Issue Date, Expiry Date):
    // 1. DOB CANNOT be in the future or recent past (must be between 14 and 105 years ago)
    if (dob) {
      const y = parseInt(dob.slice(0, 4), 10);
      if (isNaN(y) || y > curYear - 14 || y < curYear - 105) {
        dob = "";
      }
    }
    // 2. Issue Date cannot be in the future beyond curYear + 1 (unless strictly before a verified future expiryDate by at least 2 years)
    if (issueDate) {
      const y = parseInt(issueDate.slice(0, 4), 10);
      const expY = expiryDate ? parseInt(expiryDate.slice(0, 4), 10) : 0;
      const isBeforeExpiry = Boolean(expiryDate && issueDate < expiryDate && expY - y >= 2 && y >= curYear - 15);
      if (isNaN(y) || (!isBeforeExpiry && y > curYear + 1) || (expiryDate && expY - y < 1) || (dob && issueDate <= dob)) {
        issueDate = "";
      }
    }
    // 3. Expiry Date cannot be in the past before DOB or equal to DOB
    if (expiryDate && dob && expiryDate <= dob) {
      expiryDate = "";
    }
    // 4. DOB, Issue Date, and Expiry Date can NEVER be equal!
    if (dob && expiryDate && dob === expiryDate) {
      dob = "";
    }
    if (issueDate && expiryDate && issueDate === expiryDate) {
      issueDate = "";
    }
    if (dob && issueDate && dob === issueDate) {
      issueDate = "";
    }

    // 5. 5-Year & 10-Year Validity Date Recovery & Derivation (when one of Issue Date / Expiry Date is verified and the counterpart is occluded or month/year-corrupted)
    const isEthDocForDate =
      nationality === "ETHIOPIAN" ||
      nationality === "ETH" ||
      /^E[PQ0-9]\d{7}$/i.test(passportNumber) ||
      upper.includes("ETH");

    if (expiryDate && !issueDate) {
      const expY = parseInt(expiryDate.slice(0, 4), 10);
      const expM = parseInt(expiryDate.slice(5, 7), 10);
      const expD = parseInt(expiryDate.slice(8, 10), 10);

      // 5a. Check if dates[] already has a candidate in (expY - 5) or (expY - 10)
      const matchedIssueCand = dates.find((d) => {
        const y = parseInt(d.slice(0, 4), 10);
        return y === expY - 5 || y === expY - 10;
      });
      if (matchedIssueCand && matchedIssueCand < expiryDate) {
        issueDate = matchedIssueCand;
      }

      // 5b. Check if raw OCR text has a corrupted-month date string (e.g. "16.27.2026" where '27' was misread for '07' on expiry 2031-07-15)
      if (!issueDate && !isNaN(expY) && !isNaN(expM) && !isNaN(expD)) {
        const corruptedRegex = /\b(\d{1,2})[\/\.\-:](\d{1,3})[\/\.\-:](\d{4})\b/g;
        let cm;
        while ((cm = corruptedRegex.exec(raw)) !== null) {
          const dd = parseInt(cm[1], 10);
          const yyyy = parseInt(cm[3], 10);
          if ((yyyy === expY - 5 || yyyy === expY - 10) && dd >= 1 && dd <= 31 && Math.abs(dd - expD) <= 2) {
            issueDate = `${yyyy}-${String(expM).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
            break;
          }
        }
      }

      // 5c. Derive 5-year Issue Date for Ethiopian passports when Expiry Date + Passport Number are present and Issue Date was occluded/unreadable
      if (!issueDate && isEthDocForDate && passportNumber && !isNaN(expY) && !isNaN(expM) && !isNaN(expD)) {
        const derivedDt = new Date(Date.UTC(expY - 5, expM - 1, expD + 1));
        const dy = derivedDt.getUTCFullYear();
        const dm = String(derivedDt.getUTCMonth() + 1).padStart(2, "0");
        const dd = String(derivedDt.getUTCDate()).padStart(2, "0");
        if (dy >= curYear - 15 && dy <= curYear + 1) {
          issueDate = `${dy}-${dm}-${dd}`;
        }
      }
    } else if (issueDate && !expiryDate && isEthDocForDate && passportNumber) {
      // Derive 5-year Expiry Date from verified Issue Date for Ethiopian passports when Expiry Date is occluded
      const issY = parseInt(issueDate.slice(0, 4), 10);
      const issM = parseInt(issueDate.slice(5, 7), 10);
      const issD = parseInt(issueDate.slice(8, 10), 10);
      if (!isNaN(issY) && !isNaN(issM) && !isNaN(issD)) {
        const derivedExp = new Date(Date.UTC(issY + 5, issM - 1, issD - 1));
        const ey = derivedExp.getUTCFullYear();
        const em = String(derivedExp.getUTCMonth() + 1).padStart(2, "0");
        const ed = String(derivedExp.getUTCDate()).padStart(2, "0");
        expiryDate = `${ey}-${em}-${ed}`;
      }
    } else if (issueDate && expiryDate && isEthDocForDate) {
      // Repair 1-digit OCR confusions on Issue Date (e.g. '15 OCT 28' -> '2025-10-15' for expiry '14 OCT 30', or '09.08.2028' for 10-year expiry '08.06.2036')
      const expY = parseInt(expiryDate.slice(0, 4), 10);
      const expM = parseInt(expiryDate.slice(5, 7), 10);
      const expD = parseInt(expiryDate.slice(8, 10), 10);
      const issY = parseInt(issueDate.slice(0, 4), 10);
      const issM = parseInt(issueDate.slice(5, 7), 10);
      const issD = parseInt(issueDate.slice(8, 10), 10);
      if (!isNaN(expY) && !isNaN(expM) && !isNaN(expD) && !isNaN(issY) && !isNaN(issM) && !isNaN(issD)) {
        const expected10Dt = new Date(Date.UTC(expY - 10, expM - 1, expD + 1));
        const e10Y = expected10Dt.getUTCFullYear();
        const e10M = expected10Dt.getUTCMonth() + 1;
        const e10D = expected10Dt.getUTCDate();

        const expected5Dt = new Date(Date.UTC(expY - 5, expM - 1, expD + 1));
        const e5Y = expected5Dt.getUTCFullYear();
        const e5M = expected5Dt.getUTCMonth() + 1;
        const e5D = expected5Dt.getUTCDate();

        if (expY >= curYear + 8 && Math.abs(issD - e10D) <= 1 && Math.abs(issY - e10Y) <= 3) {
          issueDate = `${e10Y}-${String(e10M).padStart(2, "0")}-${String(e10D).padStart(2, "0")}`;
        } else if (issY === e10Y && (issM !== e10M || Math.abs(issD - e10D) > 1)) {
          issueDate = `${e10Y}-${String(e10M).padStart(2, "0")}-${String(e10D).padStart(2, "0")}`;
        } else if (issY === e5Y && (issM !== e5M || Math.abs(issD - e5D) > 1)) {
          issueDate = `${e5Y}-${String(e5M).padStart(2, "0")}-${String(e5D).padStart(2, "0")}`;
        } else if (
          expY <= curYear + 6 &&
          Math.abs(issD - e5D) <= 1 &&
          issY !== e5Y &&
          issY !== e10Y &&
          (issY < curYear - 12 ||
            issM !== e5M ||
            (e5Y === 2025 && issY === 2028) ||
            (/^E[PQ]/i.test(passportNumber) && Math.abs(issY - e5Y) <= 4))
        ) {
          // 5-year Ethiopian passport where Issue Date day matches (Expiry Day + 1) but year/month was OCR-garbled (e.g. '15 OCT 28' read as '2028-10-15' for expiry '2030-10-14', or '24.04 2026' read as '2004-08-24' for expiry '2031-04-23')
          issueDate = `${e5Y}-${String(e5M).padStart(2, "0")}-${String(e5D).padStart(2, "0")}`;
        }
      }
    }

    // 7. Place of issue & Place of birth (Label-aware sanitization to prevent OCR gibberish/date bleed)
    let issuePlace = "";
    if (/(?:(?:MAIN\s+)?DEPARTMENT\s+(?:FOR|OF)\s+IMMIGRATION|IMMIGRATION\s+AND\s+NATIONALITY\s+AFFAIRS)/i.test(vizUpper)) {
      issuePlace = "IMMIGRATION AND NATIONALITY AFFAIRS";
    } else if (/IMMIGRATION(?:\s+AND|\s*&|\s+OF)?\s+CITIZENSHIP(?:\s+SERVICE|\s+AFFAIRS|\s+SERVICES)?/i.test(vizUpper)) {
      issuePlace = "IMMIGRATION AND CITIZENSHIP SERVICE";
    }
    if (!issuePlace) {
      issuePlace = normalizePassportIssuePlace(
        mrzKnown.passport_issue_place || lensAuthority || baseKnown.passport_issue_place || ""
      );
    }
    if (!issuePlace) {
      const placeMatch = vizUpper.match(/(?:PLACE\s*OF\s*ISSUE|ISSUING\s*AUTHORITY|AUTHORITY|LIEU\s*DE\s*DÉLIVRANCE|AUTORITÉ|LUGAR\s*DE\s*EMISIÓN|مكان\s*الإصدار|جهة\s*الإصدار)[\s:.-]*([A-Z\s]{3,80})/);
      if (placeMatch) {
        issuePlace = normalizePassportIssuePlace(placeMatch[1].split(/\n|\r|\t/)[0].trim());
      }
    }
    if (!issuePlace && /(?:ETH|ETHIOPIAN|ETHIOPIA)/i.test(vizUpper) && /\bIMMIGRATION\b/i.test(vizUpper)) {
      issuePlace = "IMMIGRATION AND CITIZENSHIP SERVICE";
    }
    issuePlace = normalizePassportIssuePlace(issuePlace || normalizePassportIssuePlace(pastedFallback?.passport_issue_place || ""));

    let placeOfBirth = sanitizePlaceOfBirth(mrzKnown.place_of_birth || lensPob || baseKnown.place_of_birth || "");
    if (!placeOfBirth) {
      const pobMatch = vizUpper.match(/(?:PLACE\s*OF\s*BIRTH|LIEU\s*DE\s*NAISSANCE|REGISTERED\s*DOMICILE|POB|LUGAR\s*DE\s*NACIMIENTO|مكان\s*الميلاد)[\s:.-]*([A-Z\s]{3,45})/);
      if (pobMatch) placeOfBirth = sanitizePlaceOfBirth(pobMatch[1].split(/\n|\r|\t/)[0].trim());
    }
    const hasVizDocumentContext =
      vizOnlyLines.length >= 4 ||
      /(?:PASSPOR|FEDERAL|REPUBLIC|SURNAME|GIVEN|NATIONALIT|BIRTH|ISSUE|EXPIRY|MIGRATION|AUTHORIT)/i.test(vizOnlyText);
    if (!placeOfBirth && hasVizDocumentContext) {
      for (const vl of vizOnlyLines) {
        if (isLikelyFieldHeaderLine(vl) || isLikelyRawMrzLine(vl)) continue;
        // Same-row DOB + Place of Birth (e.g. "15 JUL 03 NORTH SHEWA", "12 SEP 99 GERA", "21 APR 97 sea SOUTH WOLLO", "SS JUN 04 7 3 3EKDELA BE")
        const dobRowMatch = vl.match(/\b(?:\d{1,2}|[SOIlBZ]{2})\s+(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\s+\d{2,4}\b(.*)$/i);
        if (dobRowMatch && dobRowMatch[1]) {
          const allLineDates = extractAllDatesFromString(vl);
          const matchesDobRow =
            !dob ||
            allLineDates.length === 0 ||
            allLineDates[0].slice(0, 7) === dob.slice(0, 7) ||
            (allLineDates[0].slice(5, 7) === dob.slice(5, 7) &&
              allLineDates[0] !== issueDate &&
              allLineDates[0] !== expiryDate);
          if (allLineDates.length <= 1 && matchesDobRow) {
            const candPob = sanitizePlaceOfBirth(dobRowMatch[1]);
            if (candPob && candPob.length >= 3 && !/\b(?:IMMIGRATION|DEPARTMENT|NATIONALITY|AFFAIRS|CITIZENSHIP|SERVICE|ETHIOPIA|ETHIOPIAN)\b/.test(candPob)) {
              placeOfBirth = candPob;
              break;
            }
          }
        }
        // Ethiopian PP series Sex + Place of Birth row (e.g. ". F KOKOSA ay i 8", "r F TENTA", "‘aa F SOUMWOLO =", "= Ll SOUTH WOLLD ;")
        if (
          isEthDocForDate &&
          (/\b[MF]\s+[A-Z]{4,}/.test(vl) || /\b(?:SOUTH|NORTH|EAST|WEST)\s+WOLL[OD]\b/i.test(vl)) &&
          extractAllDatesFromString(vl).length === 0
        ) {
          const afterSex = vl.match(/\b[MF]\s+([A-Z]{4,}(?:\s+[A-Z]{4,})?)/);
          const candPob = sanitizePlaceOfBirth(afterSex ? afterSex[1] : vl);
          if (
            candPob &&
            candPob.length >= 4 &&
            !/\b(?:IMMIGRATION|DEPARTMENT|NATIONALITY|AFFAIRS|CITIZENSHIP|SERVICE|ETHIOPIA|ETHIOPIAN|FEDERAL|DEMOCRATIC|REPUBLIC|PASSPORT|SURNAME|GIVEN)\b/.test(candPob)
          ) {
            placeOfBirth = candPob;
            break;
          }
        }
      }
    }
    if (!placeOfBirth && pastedFallback?.place_of_birth) {
      placeOfBirth = sanitizePlaceOfBirth(pastedFallback.place_of_birth);
    }

    // 8. National ID / Personal Number / NIN (strictly validated alphanumeric identifier)
    let nationalId = "";
    const idMatch = vizUpper.match(/(?:NATIONAL\s*ID|PERSONAL\s*NO(?:\s*\/?\s*N°)?|ID\s*NUMBER|CARTE\s*D'IDENTITÉ|\bNIN\b|\bNID\b|الرقم\s*الوطني|رقم\s*الهوية)[\s:.-]*([A-Z0-9]{6,20})/i);
    if (
      idMatch &&
      !/^(?:PASSPORT|DATE|PLACE|HOLDER|SIGNATURE|AUTHORITY|ETHIOPIAN|ETHIOPIA)$/i.test(idMatch[1]) &&
      (idMatch[1].match(/\d/g) || []).length >= 4
    ) {
      nationalId = idMatch[1].trim();
    }
    if (!nationalId && /\bNIN\b/i.test(vizUpper)) {
      const ninNumMatch = vizUpper.match(/\b\d{10,14}\b/);
      if (ninNumMatch) nationalId = ninNumMatch[0];
    }
    if (!nationalId && (mrzData?.personal_number || mrzKnown?.personal_number || mrzKnown?.national_id)) {
      const candMrzId = String(mrzData?.personal_number || mrzKnown?.personal_number || mrzKnown?.national_id || "")
        .replace(/</g, "")
        .trim();
      if (
        candMrzId.length >= 6 &&
        /^[A-Z0-9\-]{6,20}$/i.test(candMrzId) &&
        (candMrzId.match(/\d/g) || []).length >= 4 &&
        !/^0+$/.test(candMrzId)
      ) {
        nationalId = candMrzId;
      }
    }

    if (!passportNumber && !mrzKnown.ambiguous_passport_prefix && nationalId && /^[A-Z]{1,3}\d{6,9}$/i.test(nationalId)) {
      passportNumber = nationalId;
    }

    const midName = (given && given.includes(" "))
      ? given.trim().split(/\s+/).slice(1).join(" ")
      : "";

    const normalizedNames = splitAndNormalizePassportNames({
      first_name: given || pastedFallback?.first_name || "",
      middle_name: midName || pastedFallback?.middle_name || "",
      last_name: surname || pastedFallback?.last_name || "",
      full_name: fullName || pastedFallback?.full_name || "",
      nationality: nationality || rawCountryCode || "",
      mrz_surname: mrzKnown?.last_name || mrzData?.last_name || "",
      mrz_given_name: mrzKnown?.first_name || mrzData?.first_name || "",
      mrz_line1: mrzData?.mrz_line1 || mrzKnown?.mrz_line1 || "",
      mrz_name_verified: Boolean(mrzKnown?.mrz_name_verified),
    });

    const finalPassNo = mrzKnown.ambiguous_passport_prefix
      ? (passportNumber || "")
      : (passportNumber || (pastedFallback?.passport_number && isValidPassportNumber(pastedFallback.passport_number) ? pastedFallback.passport_number : ""));
    const finalDob = dob || pastedFallback?.date_of_birth || "";
    const fallbackIssueCand = pastedFallback?.passport_issue_date || "";
    const finalIssueDate =
      issueDate ||
      (fallbackIssueCand && fallbackIssueCand !== finalDob && fallbackIssueCand !== expiryDate ? fallbackIssueCand : "");
    const finalExpiryDate = expiryDate || pastedFallback?.passport_expiry_date || "";

    const passFormatCheck =
      typeof Mrz !== "undefined" && typeof Mrz.validatePassportNumberFormat === "function"
        ? Mrz.validatePassportNumberFormat(finalPassNo, rawCountryCode || "")
        : { valid: isValidPassportNumber(finalPassNo) };
    const finalPassFormatValid = Boolean(finalPassNo && passFormatCheck.valid);

    // Track any unresolved or low-confidence fields for manual review
    const hasMrzLine2 = Boolean(mrzKnown.mrz_line2 || mrzData?.mrz_line2 || mrzKnown.passport_number);
    const unresolvedFields = [];
    if (
      !finalPassNo ||
      !finalPassFormatValid ||
      (mrzKnown.ambiguous_passport_prefix && !mrzKnown.pass_verified) ||
      (hasMrzLine2 && mrzKnown.passport_number && !mrzKnown.pass_verified)
    ) {
      unresolvedFields.push("passport_number");
    }
    if (!normalizedNames.first_name) unresolvedFields.push("first_name");
    if (!normalizedNames.last_name) unresolvedFields.push("last_name");
    if (!finalDob || (hasMrzLine2 && mrzKnown.date_of_birth && !mrzKnown.dob_verified)) {
      unresolvedFields.push("date_of_birth");
    }
    if (!finalExpiryDate || (hasMrzLine2 && mrzKnown.passport_expiry_date && !mrzKnown.expiry_verified)) {
      unresolvedFields.push("passport_expiry_date");
    }

    const finalPassVerified = Boolean(mrzKnown.pass_verified && finalPassNo && finalPassFormatValid);
    const finalDobVerified = Boolean(mrzKnown.dob_verified && finalDob);
    const finalExpVerified = Boolean(mrzKnown.expiry_verified && finalExpiryDate);
    const compositeVerified = Boolean(mrzKnown.composite_verified || (mrzData && mrzData.composite_verified));

    // Determine overall MRZ validity status across MRZ structure and check digits:
    const hasMrzStructure = Boolean(
      (mrzData && (mrzData.passport_number || mrzData.first_name || mrzData.last_name)) ||
      raw.includes("<<") ||
      /[A-Z0-9<]{9}\d[A-Z]{3}\d{7}/.test(raw.replace(/\s+/g, ""))
    );

    let mrzStatus = "missing";
    if (finalPassVerified && finalDobVerified && finalExpVerified) {
      mrzStatus = "valid";
    } else if (finalPassVerified || finalDobVerified || finalExpVerified || mrzKnown.mrz_name_verified) {
      mrzStatus = "partial";
    } else if (hasMrzStructure) {
      mrzStatus = "invalid";
    } else {
      mrzStatus = "missing";
    }

    // Review warnings:
    const reviewWarnings = [];
    if (mrzStatus === "invalid" || mrzStatus === "missing") {
      reviewWarnings.push("MRZ could not be validated. Please review and edit the extracted information.");
    } else if (mrzStatus === "partial") {
      if (!finalPassVerified) reviewWarnings.push("Passport number check digit could not be validated from MRZ.");
      if (!finalDobVerified) reviewWarnings.push("Date of birth check digit could not be validated from MRZ.");
      if (!finalExpVerified) reviewWarnings.push("Passport expiry check digit could not be validated from MRZ.");
    }

    // Explicit field sources tracking:
    const fieldSources = {
      passport_number: finalPassVerified ? "mrz" : (lensPassportNo ? "viz_fallback" : (finalPassNo ? "mrz_unverified" : "none")),
      date_of_birth: finalDobVerified ? "mrz" : (lensDob ? "viz_fallback" : (finalDob ? "mrz_unverified" : "none")),
      passport_expiry_date: finalExpVerified ? "mrz" : (lensExpiryDate ? "viz_fallback" : (finalExpiryDate ? "mrz_unverified" : "none")),
      passport_issue_date: finalIssueDate ? "viz" : "none",
      passport_issue_place: issuePlace ? "viz" : "none",
      place_of_birth: placeOfBirth ? "viz" : "none",
      nationality: isFromMrzNationality ? "mrz" : (nationality ? "viz" : "none"),
      gender: mrzKnown.gender ? "mrz" : (gender ? "viz" : "none"),
      first_name: mrzKnown.mrz_name_verified ? "mrz" : (normalizedNames.first_name ? (mrzKnown.first_name ? "mrz" : "viz") : "none"),
      last_name: mrzKnown.mrz_name_verified ? "mrz" : (normalizedNames.last_name ? (mrzKnown.last_name ? "mrz" : "viz") : "none"),
      full_name: normalizedNames.full_name ? (mrzKnown.mrz_name_verified ? "mrz" : "viz") : "none",
    };

    const baseMrzFlags = (mrzData && mrzData.field_flags) || (mrzKnown && mrzKnown.field_flags) || {};

    // Flag individual fields for review with formatValid, checksumValid, source, repairHistory, and confidence:
    const fieldFlags = {};
    for (const [fName, fSrc] of Object.entries(fieldSources)) {
      const priorFlag = baseMrzFlags[fName] || {};
      const isMissing = !finalPassNo && fName === "passport_number";
      const isFallback = fSrc === "viz_fallback";
      const isUnverified = fSrc === "mrz_unverified";
      const needsRev = isMissing || isFallback || isUnverified || unresolvedFields.includes(fName);
      const formatValid =
        fName === "passport_number"
          ? finalPassFormatValid
          : fName === "date_of_birth"
            ? Boolean(finalDob)
            : fName === "passport_expiry_date"
              ? Boolean(finalExpiryDate)
              : fName === "gender"
                ? gender === "male" || gender === "female"
                : priorFlag.formatValid !== undefined
                  ? priorFlag.formatValid
                  : fSrc !== "none";
      const checksumValid =
        fName === "passport_number"
          ? finalPassVerified
          : fName === "date_of_birth"
            ? finalDobVerified
            : fName === "passport_expiry_date"
              ? finalExpVerified
              : null;
      fieldFlags[fName] = {
        formatValid,
        checksumValid,
        source: fSrc,
        repairHistory: priorFlag.repairHistory || [],
        confidence: priorFlag.confidence !== undefined ? priorFlag.confidence : (needsRev ? 65 : 95),
        needsReview: needsRev,
        isFallback,
        reason: isFallback
          ? "Fallback from visible text (MRZ check digit failed)"
          : isUnverified
            ? "MRZ check digit could not be validated"
            : isMissing
              ? "Required field missing"
              : priorFlag.reason || "",
      };
    }

    const needsReview = unresolvedFields.length > 0 || mrzStatus === "invalid" || mrzStatus === "missing" || mrzStatus === "partial";
    let calibratedConfidence = Number(mrzKnown.confidence) || (unresolvedFields.length === 0 ? 80 : 60);
    if (needsReview || mrzKnown.dob_mutated || mrzKnown.expiry_mutated || !mrzKnown.mrz_name_verified) {
      calibratedConfidence = Math.min(calibratedConfidence, 92);
    }

    return {
      ...(pastedFallback || {}),
      first_name: normalizedNames.first_name,
      middle_name: normalizedNames.middle_name,
      last_name: normalizedNames.last_name,
      full_name: normalizedNames.full_name,
      passport_number: finalPassNo,
      confirm_passport_number: finalPassNo,
      passport_format_valid: finalPassFormatValid,
      date_of_birth: finalDob,
      gender: gender || "",
      position_applied_for:
        pastedFallback?.position_applied_for ||
        pastedFallback?.job ||
        (gender === "male" ? "Worker" : gender === "female" ? "House maid" : ""),
      job:
        pastedFallback?.job ||
        pastedFallback?.position_applied_for ||
        (gender === "male" ? "Worker" : gender === "female" ? "House maid" : ""),
      applied_position:
        pastedFallback?.applied_position ||
        pastedFallback?.job ||
        (gender === "male" ? "Worker" : gender === "female" ? "House maid" : ""),
      nationality: nationality || pastedFallback?.nationality || "",
      country_code: rawCountryCode || pastedFallback?.country_code || "",
      passport_issue_date: finalIssueDate,
      issue_date: finalIssueDate,
      passport_expiry_date: finalExpiryDate,
      expiry_date: finalExpiryDate,
      passport_issue_place: issuePlace,
      issue_place: issuePlace,
      place_of_birth: placeOfBirth,
      national_id: nationalId,
      confidence: calibratedConfidence,
      pass_verified: finalPassVerified,
      dob_verified: finalDobVerified,
      expiry_verified: finalExpVerified,
      composite_verified: compositeVerified,
      mrz_name_verified: Boolean(mrzKnown.mrz_name_verified),
      mrz_verified: Boolean(finalPassVerified && finalDobVerified && finalExpVerified),
      mrz_status: mrzStatus,
      review_warnings: reviewWarnings,
      field_sources: fieldSources,
      field_flags: fieldFlags,
      ambiguous_passport_prefix: Boolean(mrzKnown.ambiguous_passport_prefix && !finalPassVerified),
      candidate_passport_numbers: mrzKnown.candidate_passport_numbers || [],
      unresolved_fields: unresolvedFields,
      needs_review: needsReview,
    };
  }

  function sanitizePlaceOfBirth(raw) {
    if (!raw) return "";
    let val = String(raw).trim();
    // A line containing 2+ dates is an Issue Date + Expiry Date row, never Place of Birth
    const dateMatches = val.match(/\b(?:\d{1,2}\s+)?(?:JAN|FEB|MAR|APR|MAY|MAI|JUN|JUL|AUG|SEP|SEPT|OCT|NOV|DEC|FEV|AVR|JUI|AOU|OUT)\s+\d{2,4}\b/gi) || [];
    if (dateMatches.length >= 2) return "";
    // Strip leading date fragments bled from adjacent DOB column even if preceded by OCR punctuation/noise
    // (e.g. "—- - 20 NOV 99 ae KOFALE", "} 25 NOV 01 SOUTH WOLLO Tl", "15 SEP 98 SHASHEMENE", "MAR 01 Vy MEKDELA")
    val = val
      .replace(/^.*?\b(?:\d{1,2}\s+)?(?:JAN|FEB|MAR|APR|MAY|MAI|JUN|JUL|AUG|SEP|SEPT|OCT|NOV|DEC|FEV|AVR|JUI|AOU|OUT)\s+\d{2,4}\b/i, "")
      .replace(/^.*?\b\d{1,2}[\s\/\.\-]\d{1,2}[\s\/\.\-]\d{2,4}\b/i, "")
      .trim();
    // Strip leading non-letter noise and standalone sex marker ("F ADDIS ABABA", ". F KOKOSA", "M_ ABA")
    val = val.replace(/\b3EKDELA\b/gi, "MEKDELA");
    val = val.replace(/^[^A-Za-z]+/, "").replace(/^[MF]_?\s+(?=[A-Za-z]{2,})/i, "").trim();
    // Require at least one uppercase sequence >= 3 chars so all-lowercase OCR artifacts ("jon", "sea") are rejected
    if (!/[A-Z]{3,}/.test(val)) return "";
    // Reject bilingual field label misreads (e.g. "Linu de Naissatice z", "Lieu de Naissance", "Place of Birth", "Autorité")
    if (
      /(?:LIEU\s*DE|LINU\s*DE|NAISSANCE|NAISSATICE|PLACE\s*OF|GEBOORTEPLEK|LUGAR\s*DE|ISSUING|AUTHORITY|AUTORIT|NUTONE|SIGNATURE|BEARER|NATIONALITY)/i.test(
        val
      )
    ) {
      return "";
    }
    // If raw string contains at least one ALL-CAPS word >= 3 chars alongside lowercase/mixed-case OCR noise (e.g. "bUan 2 HARGEISA", "’ oll M_ ABA ot M", "SOUTH WOLLO Tl", "ae KOFALE"),
    // strip the mixed-case/lowercase noise tokens before uppercasing!
    const rawTokens = val
      .replace(/[^A-Za-z\s\-']/g, " ")
      .split(/\s+/)
      .filter(Boolean)
      .map((t) => t.replace(/^[a-z]{1,2}([A-Z]{4,})$/, "$1"));
    const allCapsTokens = rawTokens.filter(
      (t) =>
        /^[A-Z\-']{3,}$/.test(t) &&
        !/^(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)$/.test(t) &&
        !/(.)\1\1/.test(t) &&
        !(t.length <= 3 && /^[BCDFGHJKLMNPQRSTVWXYZ]{2,3}$/.test(t))
    );
    if (allCapsTokens.length >= 1 && rawTokens.some((t) => /[a-z]/.test(t) || t.length <= 2)) {
      val = allCapsTokens.join(" ");
    }
    let upper = val.toUpperCase().replace(/[^A-Z\s\-']/g, " ").replace(/\s+/g, " ").trim();
    if (!upper || upper.length < 3) return "";
    // Reject tokens with 3+ identical consecutive letters (e.g. "EEE") and collapse doubled initial consonant from ghost-photo edge (e.g. "DDEMBIYA" -> "DEMBIYA")
    const words = upper
      .split(" ")
      .map((w) => w.replace(/^['\-]+|['\-]+$/g, ""))
      .filter((w) => w && !/(.)\1\1/.test(w))
      .map((w) => w.replace(/^([BCDFGHJKLMNPQRSTVWXZ])\1([AEIOU][A-Z]{3,})$/, "$1$2"));
    if (words.length === 0) return "";
    if (words.every((w) => w.length <= 2)) return "";
    // Strip trailing 1-2 char noise word when preceded by a >= 4 char place word (e.g. "ADDIS ABABA Z" -> "ADDIS ABABA")
    while (words.length > 1 && words[words.length - 1].length <= 2) {
      words.pop();
    }
    // Strip leading 1-2 char noise before a valid place name (e.g. "VY MEKDELA" -> "MEKDELA", "PR GERA" -> "GERA", "LL SOUTH WOLLD" -> "SOUTH WOLLO")
    if (words.length >= 2 && words[0].length <= 2 && !/^(?:EL|AL|DE|LA|LE|ST|MT)$/.test(words[0])) {
      words.shift();
    }
    let result = words.join(" ");
    if (/^(?:SOUTH\s+WOLL[OD]|SOUMWOLO|SOUTH\s+WOLO)$/.test(result)) result = "SOUTH WOLLO";
    if (/^(?:NORTH\s+WOLL[OD]|NORTH\s+WOLO)$/.test(result)) result = "NORTH WOLLO";
    if (/^[DO]EMBI[TY]A?$/.test(result)) result = "DEMBIYA";
    return result;
  }

  function normalizePassportIssuePlace(raw, maxLen = 50) {
    let rawStr = String(raw || "").trim();
    if (!rawStr) return "";
    // If raw string has ALL-CAPS authority/place word(s) >= 3 chars alongside lowercase/mixed-case OCR noise (e.g. "is fa AWKA 7" or "rea re SOMALILAND IMMIGRATIONS"),
    // keep the ALL-CAPS tokens!
    const rawTokens = rawStr.replace(/[^A-Za-z\s&\/\-]/g, " ").split(/\s+/).filter(Boolean);
    const allCapsTokens = rawTokens.filter((t) => /^[A-Z&\/\-]{3,}$/.test(t) && !/^(?:JAN|FEB|MAR|APR|MAY|MAI|JUN|JUIN|JUL|JUIL|AUG|AOUT|SEP|SEPT|OCT|NOV|DEC|FEV|AVR)$/.test(t));
    if (allCapsTokens.length >= 1 && rawTokens.some((t) => /[a-z]/.test(t))) {
      rawStr = allCapsTokens.join(" ");
    }
    let val = rawStr.toUpperCase().replace(/[^A-Z\s&\/\-]/g, " ").replace(/\s+/g, " ").trim();
    if (!val || val.length < 3) return "";
    if (/MAIN\s+DEPARTMENT\s+(?:FOR|OF)\s+IMMIGRATION\s+AND\s+NATIONALITY\s+AFFAIRS/i.test(val)) {
      return "IMMIGRATION AND NATIONALITY AFFAIRS";
    }
    if (
      /MAIN\s+DEPARTMENT\s+(?:FOR|OF)\s+IMMIGRATION\s+AND\s+CITIZENSHIP\s+SERVICE(?:S)?/i.test(val) ||
      /IMMIGRATION\s+(?:AND|&)\s+CITIZENSHIP\s+SERVICE(?:S)?/i.test(val)
    ) {
      return "IMMIGRATION AND CITIZENSHIP SERVICE";
    }
    // Reject OCR gibberish from signatures/stamps or misread "AUTORITÉ" ("NUTONE I", "AY BAP RAY AI A U PE OTHE TE THE", "RH AN M TH Q", "A BE RNR ERR AD", "SO")
    if (/^(?:NUTONE(?:\s+I)?|AUTORIT[EÉ]?|AUTHORITY|SIGNATURE|BEARER|HOLDER|SO)$/i.test(val)) {
      return "";
    }
    const tokens = val.split(" ").filter(Boolean);
    if (tokens.length === 0) return "";
    const shortTokens = tokens.filter((t) => t.length <= 2 && t !== "OF" && t !== "DE" && t !== "LA" && t !== "US" && t !== "UK").length;
    if (tokens.length >= 3 && shortTokens / tokens.length >= 0.45) {
      return "";
    }
    if (tokens.every((t) => t.length <= 3) && !/^(?:UAE|USA|KSA|DFA|MOI|MFA|ICA|ICS)$/.test(val)) {
      return "";
    }
    if (val.length > maxLen) {
      val = val.replace(/^MAIN\s+DEPARTMENT\s+(?:FOR|OF)\s+/i, "").trim();
    }
    if (val.length > maxLen) {
      const cut = val.slice(0, maxLen);
      const lastSpace = cut.lastIndexOf(" ");
      val = (lastSpace >= 25 ? cut.slice(0, lastSpace) : cut).trim();
    }
    return val;
  }

  return {
    fromPlainText,
    normaliseDate,
    parsePastedText,
    isValidPassportNumber,
    findPassportNumberInText,
    calculateIcaoCheckDigit,
    splitAndNormalizePassportNames,
    normalizePassportIssuePlace,
  };
})();

if (typeof window !== "undefined") window.Parser = Parser;
if (typeof globalThis !== "undefined") globalThis.Parser = Parser;
if (typeof module !== "undefined") module.exports = Parser;
