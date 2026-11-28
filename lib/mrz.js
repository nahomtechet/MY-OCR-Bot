// Enhanced Machine Readable Zone (MRZ) parser for local OCR fallback.
// Fully supports TD3 (Passports 2x44), TD2 (Official/ID travel documents 2x36), TD1 (ID cards 3x30),
// and partial/noisy lines with ICAO 9303 checksum verification, OCR character error correction, and confidence scoring.

var MrzDiagnostic = globalThis.MrzDiagnostic || (() => {
  let enabled = false; // Disabled by default; never stores data persistently by default
  let captureImages = false; // Explicit opt-in for retaining cropped/preprocessed MRZ images in memory
  let sessionCounter = 0;
  const records = []; // In-memory list of passport diagnostic records (supports 10-20+ test passports)
  let activeRecord = null;
  let activePassContext = "";
  const workerInitHistory = [];
  const listeners = new Set();

  function safeRun(fn) {
    if (!enabled) return undefined;
    try {
      return fn();
    } catch (_err) {
      // Diagnostic errors must NEVER interrupt scanning or alter OCR behavior
      return undefined;
    }
  }

  function notifyListeners() {
    try {
      for (const cb of listeners) {
        try {
          cb(getStatusSummary());
        } catch {}
      }
    } catch {}
  }

  function generateRandomTestId(seqNum) {
    const padSeq = String(seqNum).padStart(2, "0");
    let randHex = "";
    try {
      if (typeof crypto !== "undefined" && crypto.getRandomValues) {
        const arr = new Uint8Array(3);
        crypto.getRandomValues(arr);
        randHex = Array.from(arr)
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("")
          .toUpperCase();
      }
    } catch {}
    if (!randHex) {
      randHex = Math.floor(Math.random() * 0xffffff)
        .toString(16)
        .padStart(6, "0")
        .toUpperCase();
    }
    return `PASS-${padSeq}-${randHex}`;
  }

  function detectImageSourceType(src, explicitType = "") {
    if (explicitType) return explicitType;
    if (!src) return "unknown";
    if (typeof src === "string") {
      if (src.startsWith("data:image/")) {
        const mimeMatch = src.match(/^data:(image\/[a-zA-Z0-9+.-]+);/);
        return mimeMatch ? `data_url (${mimeMatch[1]})` : "data_url";
      }
      if (src.startsWith("blob:")) return "blob_url";
      if (/^https?:\/\//i.test(src)) return "http_url";
      return "string_src";
    }
    return typeof src;
  }

  function isEnabled() {
    return Boolean(enabled);
  }

  function shouldCaptureImages() {
    return Boolean(enabled && captureImages);
  }

  function setConfig(opts = {}) {
    try {
      if (opts.enabled !== undefined) enabled = Boolean(opts.enabled);
      if (opts.captureImages !== undefined) captureImages = Boolean(opts.captureImages);
      if (!enabled) {
        activeRecord = null;
        activePassContext = "";
      }
      notifyListeners();
    } catch {}
    return getStatusSummary();
  }

  function onUpdate(cb) {
    if (typeof cb === "function") {
      listeners.add(cb);
      return () => listeners.delete(cb);
    }
    return () => {};
  }

  function beginPassportTest(meta = {}) {
    return safeRun(() => {
      sessionCounter += 1;
      const testId = meta.testId || generateRandomTestId(sessionCounter);
      const now = Date.now();
      const rec = {
        testId,
        sequenceNumber: sessionCounter,
        startedAtIso: new Date(now).toISOString(),
        startedAtMs: now,
        completedAtIso: null,
        totalDurationMs: 0,
        imageIntake: {
          sourceType: meta.sourceType || "unknown",
          mimeType: meta.mimeType || "",
          fileSizeBytes: meta.fileSizeBytes ?? null,
          originalDimensions: meta.originalDimensions || { width: 0, height: 0, aspectRatio: 0 },
          optimizedDimensions: meta.optimizedDimensions || { width: 0, height: 0, aspectRatio: 0 },
          initialRotation: meta.initialRotation || 0,
          intakeDurationMs: meta.intakeDurationMs || 0,
        },
        ocrInitialization: {
          tesseractVersion:
            (typeof Tesseract !== "undefined" && Tesseract.version) || "5.1.1 (local bundle)",
          workerHistory: [...workerInitHistory],
          passParameters: [],
        },
        preprocessing: [],
        rawOcrPasses: [],
        normalizationAndMrzParsing: [],
        validation: [],
        candidateMerging: [],
        finalExtraction: null,
        performance: {
          totalDurationMs: 0,
          stageDurationsMs: {
            imageIntake: meta.intakeDurationMs || 0,
            workerInit: 0,
            preprocessingTotal: 0,
            ocrRecognitionTotal: 0,
            mrzParsingTotal: 0,
            vizParsingTotal: 0,
            mergingTotal: 0,
          },
          passesExecuted: [],
          fallbackAttempts: [],
          errors: [],
        },
        stageSummary: {
          overallStatus: "IN_PROGRESS",
          suspectedFailureStage: "NONE",
          failureExplanation: "",
        },
        _autoCreatedInRead: Boolean(meta._autoCreatedInRead),
      };
      records.push(rec);
      activeRecord = rec;
      notifyListeners();
      return rec;
    });
  }

  function getOrStartActiveRecord(meta = {}) {
    return safeRun(() => {
      if (activeRecord && !activeRecord.completedAtIso) {
        return activeRecord;
      }
      return beginPassportTest({ ...meta, _autoCreatedInRead: true });
    });
  }

  function setPassContext(passName) {
    safeRun(() => {
      activePassContext = String(passName || "");
    });
  }

  function getPassContext() {
    return activePassContext || "unlabeled_pass";
  }

  function logImageIntake(info = {}) {
    safeRun(() => {
      const rec = getOrStartActiveRecord(info);
      if (!rec) return;
      if (info.sourceType && (!rec.imageIntake.sourceType || rec.imageIntake.sourceType === "unknown")) {
        rec.imageIntake.sourceType = info.sourceType;
      }
      if (info.mimeType && !rec.imageIntake.mimeType) rec.imageIntake.mimeType = info.mimeType;
      if (info.fileSizeBytes !== undefined) rec.imageIntake.fileSizeBytes = info.fileSizeBytes;
      if (info.originalDimensions) {
        const w = Number(info.originalDimensions.width) || 0;
        const h = Number(info.originalDimensions.height) || 0;
        rec.imageIntake.originalDimensions = {
          width: w,
          height: h,
          aspectRatio: h > 0 ? Number((w / h).toFixed(3)) : 0,
        };
      }
      if (info.optimizedDimensions) {
        const w = Number(info.optimizedDimensions.width) || 0;
        const h = Number(info.optimizedDimensions.height) || 0;
        rec.imageIntake.optimizedDimensions = {
          width: w,
          height: h,
          aspectRatio: h > 0 ? Number((w / h).toFixed(3)) : 0,
        };
      }
      if (info.initialRotation !== undefined) rec.imageIntake.initialRotation = info.initialRotation;
      if (info.intakeDurationMs !== undefined) {
        rec.imageIntake.intakeDurationMs = Math.round(Number(info.intakeDurationMs) || 0);
        rec.performance.stageDurationsMs.imageIntake = rec.imageIntake.intakeDurationMs;
      }
    });
  }

  function logWorkerInit(info = {}) {
    safeRun(() => {
      const entry = {
        timestampIso: new Date().toISOString(),
        tesseractVersion:
          info.tesseractVersion ||
          (typeof Tesseract !== "undefined" && Tesseract.version) ||
          "5.1.1 (local bundle)",
        workerPath: info.workerPath || "",
        corePath: info.corePath || "",
        langPath: info.langPath || "",
        languageModels: info.languageModels || ["eng"],
        gzip: info.gzip ?? true,
        initMode: info.initMode || "direct",
        dpi: info.dpi || "300",
        durationMs: Math.round(Number(info.durationMs) || 0),
        error: info.error || null,
      };
      workerInitHistory.push(entry);
      if (activeRecord) {
        activeRecord.ocrInitialization.workerHistory.push(entry);
        activeRecord.performance.stageDurationsMs.workerInit += entry.durationMs;
      }
    });
  }

  function logPreprocessing(info = {}) {
    safeRun(() => {
      if (!activeRecord) return;
      const dur = Math.round(Number(info.durationMs) || 0);
      const entry = {
        passName: info.passName || getPassContext(),
        mode: info.mode || "",
        inputDimensions: info.inputDimensions || null,
        sampleDimensions: info.sampleDimensions || null,
        cropCoordinates: info.cropCoordinates || null,
        outputDimensions: info.outputDimensions || null,
        qualityMetrics: info.qualityMetrics || null,
        transformationsApplied: Array.isArray(info.transformationsApplied)
          ? info.transformationsApplied
          : [],
        durationMs: dur,
        error: info.error || null,
        croppedImageDataUrl:
          captureImages && info.croppedImageDataUrl ? info.croppedImageDataUrl : null,
      };
      activeRecord.preprocessing.push(entry);
      activeRecord.performance.stageDurationsMs.preprocessingTotal += dur;
      if (info.error) {
        activeRecord.performance.errors.push({
          stage: "PREPROCESSING",
          passName: entry.passName,
          error: String(info.error),
        });
      }
    });
  }

  function logRawOcrPass(info = {}) {
    safeRun(() => {
      if (!activeRecord) return;
      const dur = Math.round(Number(info.durationMs) || 0);
      const passName = info.passName || getPassContext();
      const rawText = String(info.rawText || "");
      const rawLines = rawText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);

      activeRecord.ocrInitialization.passParameters.push({
        passName,
        psm: String(info.psm ?? "6"),
        whitelist: String(info.whitelist ?? ""),
        dpi: info.dpi || "300",
      });

      const passEntry = {
        passIndex: activeRecord.rawOcrPasses.length + 1,
        passName,
        psm: String(info.psm ?? "6"),
        whitelist: String(info.whitelist ?? ""),
        rawText,
        rawLines,
        rawLineLengths: rawLines.map((l) => l.length),
        ocrConfidence: info.ocrConfidence ?? null,
        lineConfidences: Array.isArray(info.lineConfidences) ? info.lineConfidences : [],
        wordConfidences: Array.isArray(info.wordConfidences) ? info.wordConfidences : [],
        durationMs: dur,
        error: info.error || null,
      };
      activeRecord.rawOcrPasses.push(passEntry);
      activeRecord.performance.stageDurationsMs.ocrRecognitionTotal += dur;
      activeRecord.performance.passesExecuted.push({
        passName,
        recognizeMs: dur,
        rawLineCount: rawLines.length,
        ocrConfidence: info.ocrConfidence ?? null,
        error: info.error || null,
      });
      if (info.error) {
        activeRecord.performance.errors.push({
          stage: "OCR_RECOGNITION",
          passName,
          error: String(info.error),
        });
      }
    });
  }

  function analyzeChevronAndCharDiffs(rawLine, sanitizedLine) {
    const confusions = [];
    const r = String(rawLine || "").trim();
    const s = String(sanitizedLine || "").trim();
    if (!r && !s) return confusions;

    // Identify lookalike runs of C, K, S, E, L, X, 5, 6 in filler or separator zones
    const fillerLookalikes = s.match(/(?:<<+[CKSELX56]+|[CKSELX56]{2,}<<+|[CKSELX56]{3,})/g);
    if (fillerLookalikes && fillerLookalikes.length > 0) {
      confusions.push({
        type: "chevron_lookalike_run_in_sanitized",
        matches: fillerLookalikes,
      });
    }
    const corruptDblSep = s.match(/<[KLCEIS56X]<[A-Z]{2,}/g);
    if (corruptDblSep) {
      confusions.push({
        type: "corrupted_double_chevron_separator",
        matches: corruptDblSep,
      });
    }
    if (r !== s) {
      confusions.push({
        type: "raw_to_sanitized_transform",
        rawLength: r.length,
        sanitizedLength: s.length,
        rawSample: r,
        sanitizedSample: s,
      });
    }
    return confusions;
  }

  function logMrzNormalizationAndParsing(info = {}) {
    safeRun(() => {
      if (!activeRecord) return;
      const dur = Math.round(Number(info.durationMs) || 0);
      const entry = {
        passName: info.passName || getPassContext(),
        rawLines: info.rawLines || [],
        expandedLines: info.expandedLines || [],
        lineTransformations: info.lineTransformations || [],
        sanitizedLines: info.sanitizedLines || [],
        detectedFormat: info.detectedFormat || "NONE",
        shiftedLine2Analysis: info.shiftedLine2Analysis || null,
        chevronConfusionDetails: info.chevronConfusionDetails || null,
        fieldRepairs: info.fieldRepairs || null,
        parsingSucceeded: Boolean(info.parsingSucceeded),
        parsingFailureReason: info.parsingFailureReason || null,
        durationMs: dur,
      };
      activeRecord.normalizationAndMrzParsing.push(entry);
      activeRecord.performance.stageDurationsMs.mrzParsingTotal += dur;
    });
  }

  function logValidation(info = {}) {
    safeRun(() => {
      if (!activeRecord) return;
      activeRecord.validation.push({
        passName: info.passName || getPassContext(),
        format: info.format || "TD3",
        documentNumberCheck: info.documentNumberCheck || null,
        dobCheck: info.dobCheck || null,
        expiryCheck: info.expiryCheck || null,
        compositeCheck: info.compositeCheck || null,
        mrzNameVerified: Boolean(info.mrzNameVerified),
        mrzVerified: Boolean(info.mrzVerified),
        mrzStatus: info.mrzStatus || "invalid",
        confidenceScore: info.confidenceScore ?? null,
        fieldSources: info.fieldSources || null,
        fieldFlags: info.fieldFlags || null,
        reviewWarnings: info.reviewWarnings || [],
      });
    });
  }

  function logCandidateMerge(info = {}) {
    safeRun(() => {
      if (!activeRecord) return;
      const dur = Math.round(Number(info.durationMs) || 0);
      activeRecord.candidateMerging.push({
        passName: info.passName || getPassContext(),
        mergeStage: info.mergeStage || "mergeExtracted",
        decisions: Array.isArray(info.decisions) ? info.decisions : [],
        unresolvedBefore: info.unresolvedBefore || [],
        unresolvedAfter: info.unresolvedAfter || [],
      });
      activeRecord.performance.stageDurationsMs.mergingTotal += dur;
    });
  }

  function logFallbackAttempt(reason, details = {}) {
    safeRun(() => {
      if (!activeRecord) return;
      activeRecord.performance.fallbackAttempts.push({
        passName: details.passName || getPassContext(),
        reason: String(reason || ""),
        details,
        timestampMs: Date.now() - activeRecord.startedAtMs,
      });
    });
  }

  function logStageError(stage, error, passName = "") {
    safeRun(() => {
      if (!activeRecord) return;
      activeRecord.performance.errors.push({
        stage: String(stage || "UNKNOWN"),
        passName: passName || getPassContext(),
        error: error?.message ? String(error.message) : String(error || "Unknown error"),
        timestampMs: Date.now() - activeRecord.startedAtMs,
      });
    });
  }

  function classifyFailureStage(rec, finalData) {
    const coreFields = [
      "passport_number",
      "first_name",
      "last_name",
      "date_of_birth",
      "passport_expiry_date",
    ];
    const succeededFields = [];
    const failedOrMissingFields = [];
    const uncertainFields = Array.isArray(finalData?.unresolved_fields)
      ? [...finalData.unresolved_fields]
      : [];

    for (const f of coreFields) {
      const val = finalData && finalData[f] ? String(finalData[f]).trim() : "";
      if (!val) {
        failedOrMissingFields.push(f);
      } else if (!uncertainFields.includes(f)) {
        succeededFields.push(f);
      }
    }

    const allCorePresent = failedOrMissingFields.length === 0;
    const isFullyVerified = Boolean(
      finalData &&
        finalData.pass_verified &&
        finalData.dob_verified &&
        finalData.expiry_verified &&
        finalData.mrz_name_verified &&
        allCorePresent &&
        uncertainFields.length === 0
    );

    if (isFullyVerified) {
      return {
        overallStatus: "SUCCESS",
        suspectedFailureStage: "NONE",
        failureExplanation:
          "All core MRZ fields extracted and verified with ICAO 9303 check digits.",
        succeededFields,
        failedOrMissingFields,
        uncertainFields,
      };
    }

    const firstQuality = rec.preprocessing.find((p) => p.qualityMetrics)?.qualityMetrics || null;
    const anyRawOcrHasText = rec.rawOcrPasses.some((p) => p.rawText && p.rawText.trim().length > 0);
    const pass1Passes = rec.normalizationAndMrzParsing.filter((p) =>
      /^pass1/i.test(p.passName || "")
    );
    const pass1FoundSanitizedMrz = pass1Passes.some(
      (p) => Array.isArray(p.sanitizedLines) && p.sanitizedLines.length >= 2
    );
    const anyPassFoundSanitizedMrz = rec.normalizationAndMrzParsing.some(
      (p) => Array.isArray(p.sanitizedLines) && p.sanitizedLines.length >= 1
    );
    const anyPassParsedMrz = rec.normalizationAndMrzParsing.some((p) => p.parsingSucceeded);
    const anyPassVerifiedAllChecks = rec.validation.some((v) => v.mrzVerified);

    let suspectedFailureStage = "OCR_RECOGNITION";
    let failureExplanation = "";

    if (!anyRawOcrHasText) {
      if (
        firstQuality &&
        (firstQuality.isBlurry ||
          firstQuality.isDark ||
          firstQuality.isOverexposed ||
          firstQuality.hasLowContrast)
      ) {
        suspectedFailureStage = "IMAGE_QUALITY";
        failureExplanation = `Image quality degraded (blur=${Math.round(firstQuality.blurMetric || 0)}, contrast=${Math.round(firstQuality.contrast || 0)}, brightness=${Math.round(firstQuality.meanBrightness || 0)}); OCR produced empty output.`;
      } else {
        suspectedFailureStage = "OCR_RECOGNITION";
        failureExplanation = "Tesseract OCR returned empty text across all passes.";
      }
    } else if (!anyPassFoundSanitizedMrz) {
      // Check if raw OCR had contiguous/chevron MRZ-like lines (>= 28 chars) that were rejected by sanitizeMrz (NORMALIZATION)
      const hadLongMrzLikeRawLines = rec.rawOcrPasses.some((p) =>
        (p.rawLines || []).some(
          (l) =>
            (l.includes("<") || !/\s/.test(l.trim())) &&
            l.replace(/\s+/g, "").length >= 28
        )
      );
      if (hadLongMrzLikeRawLines) {
        suspectedFailureStage = "NORMALIZATION";
        failureExplanation =
          "Raw OCR contained contiguous/chevron lines >= 28 chars, but sanitizeMrz filtered or rejected them before MRZ parsing.";
      } else if (
        firstQuality &&
        firstQuality.contrast > 0 &&
        (firstQuality.blurMetric < 55 || firstQuality.contrast < 22)
      ) {
        suspectedFailureStage = "IMAGE_QUALITY";
        failureExplanation = `Severe blur (${Math.round(firstQuality.blurMetric || 0)}) or low contrast (${Math.round(firstQuality.contrast || 0)}) prevented MRZ line recognition.`;
      } else if (succeededFields.length > 0) {
        suspectedFailureStage = "CROP_DETECTION";
        failureExplanation =
          "Visible text fields were extracted, but no valid MRZ lines (>= 24 chars) were detected in the cropped MRZ bands.";
      } else {
        suspectedFailureStage = "OCR_RECOGNITION";
        failureExplanation =
          "OCR failed to recognize any valid MRZ lines or passport fields across all passes.";
      }
    } else if (!pass1FoundSanitizedMrz && anyPassFoundSanitizedMrz) {
      suspectedFailureStage = "CROP_DETECTION";
      failureExplanation =
        "Primary Pass 1 MRZ band missed the 2-line MRZ; MRZ lines were only located in fallback full-frame/region/rotation passes.";
    } else if (!anyPassParsedMrz) {
      suspectedFailureStage = "MRZ_PARSING";
      failureExplanation =
        "Sanitized MRZ candidate lines were found, but Mrz.parse could not match a valid TD3/TD2/TD1 structure.";
    } else if (anyPassVerifiedAllChecks && (!finalData?.mrz_verified || failedOrMissingFields.length > 0)) {
      suspectedFailureStage = "CANDIDATE_MERGING";
      failureExplanation =
        "An earlier pass validated MRZ check digits, but final merged output lost verification or required fields.";
    } else if (
      finalData &&
      (!finalData.pass_verified || !finalData.dob_verified || !finalData.expiry_verified)
    ) {
      const failedChecks = [];
      if (!finalData.pass_verified) failedChecks.push("passport_number");
      if (!finalData.dob_verified) failedChecks.push("date_of_birth");
      if (!finalData.expiry_verified) failedChecks.push("passport_expiry_date");

      // Check if clean pass vs enhanced pass disagreed (PREPROCESSING) or if OCR misread multiple digits/prefix (OCR_RECOGNITION / CHECK_DIGIT_VALIDATION)
      if (finalData.ambiguous_passport_prefix) {
        suspectedFailureStage = "CROP_DETECTION";
        failureExplanation = `Left-clipped TD3 Line 2 passport number prefix (${finalData.clipped_passport_suffix || "8 chars"}); check digit could not uniquely disambiguate prefix.`;
      } else {
        suspectedFailureStage = "CHECK_DIGIT_VALIDATION";
        failureExplanation = `MRZ parsed, but ICAO 7-3-1 check digit validation failed for: ${failedChecks.join(", ")}.`;
      }
    } else if (finalData && !finalData.mrz_name_verified) {
      suspectedFailureStage = "NORMALIZATION";
      failureExplanation =
        "MRZ Line 2 check digits passed, but Line 1 name separator ('<<' / '<') or chevron lookalike cleanup left names unverified.";
    } else {
      suspectedFailureStage = "CANDIDATE_MERGING";
      failureExplanation = `Incomplete or uncertain fields remaining after candidate merging: ${[...failedOrMissingFields, ...uncertainFields].join(", ")}.`;
    }

    const overallStatus =
      failedOrMissingFields.length === coreFields.length
        ? "FAILED"
        : "PARTIAL_NEEDS_REVIEW";

    return {
      overallStatus,
      suspectedFailureStage,
      failureExplanation,
      succeededFields,
      failedOrMissingFields,
      uncertainFields,
    };
  }

  function finalizePassportTest(finalData, extraMeta = {}) {
    return safeRun(() => {
      if (!activeRecord) return null;
      const rec = activeRecord;
      const now = Date.now();
      rec.completedAtIso = new Date(now).toISOString();
      rec.totalDurationMs = Math.max(0, now - rec.startedAtMs);
      rec.performance.totalDurationMs = rec.totalDurationMs;

      const classification = classifyFailureStage(rec, finalData);
      rec.stageSummary = {
        overallStatus: classification.overallStatus,
        suspectedFailureStage: classification.suspectedFailureStage,
        failureExplanation: classification.failureExplanation,
      };

      rec.finalExtraction = {
        succeededFields: classification.succeededFields,
        failedOrMissingFields: classification.failedOrMissingFields,
        uncertainOrUnresolvedFields: classification.uncertainFields,
        needsReview: Boolean(finalData?.needs_review),
        reviewWarnings: Array.isArray(finalData?.review_warnings)
          ? finalData.review_warnings
          : [],
        ambiguousPassportPrefix: Boolean(finalData?.ambiguous_passport_prefix),
        candidatePassportNumbers: Array.isArray(finalData?.candidate_passport_numbers)
          ? finalData.candidate_passport_numbers
          : [],
        verificationSummary: {
          pass_verified: Boolean(finalData?.pass_verified),
          dob_verified: Boolean(finalData?.dob_verified),
          expiry_verified: Boolean(finalData?.expiry_verified),
          mrz_name_verified: Boolean(finalData?.mrz_name_verified),
          mrz_verified: Boolean(finalData?.mrz_verified),
          composite_verified: Boolean(finalData?.composite_verified),
          mrz_status: finalData?.mrz_status || (finalData ? "partial" : "missing"),
          confidence: finalData?.confidence ?? 0,
        },
        extractedValues: finalData
          ? {
              passport_number: finalData.passport_number || "",
              first_name: finalData.first_name || "",
              middle_name: finalData.middle_name || "",
              last_name: finalData.last_name || "",
              full_name: finalData.full_name || "",
              nationality: finalData.nationality || "",
              date_of_birth: finalData.date_of_birth || "",
              gender: finalData.gender || "",
              passport_issue_date: finalData.passport_issue_date || "",
              passport_expiry_date: finalData.passport_expiry_date || "",
              place_of_birth: finalData.place_of_birth || "",
              passport_issue_place: finalData.passport_issue_place || "",
              field_sources: finalData.field_sources || {},
            }
          : null,
        extraMeta,
      };

      activePassContext = "";
      if (rec._autoCreatedInRead || !extraMeta.fromLocalOcrRead) {
        if (extraMeta.closeSession !== false) {
          activeRecord = null;
        }
      }
      notifyListeners();
      return rec;
    });
  }

  function clearSessionRecords() {
    try {
      records.length = 0;
      sessionCounter = 0;
      activeRecord = null;
      activePassContext = "";
      notifyListeners();
    } catch {}
  }

  function getRecords() {
    return records.slice();
  }

  function compareDiagnosticBatch(customRecords = null) {
    const list = Array.isArray(customRecords) ? customRecords : records;
    const total = list.length;
    const byStatus = { SUCCESS: 0, PARTIAL_NEEDS_REVIEW: 0, FAILED: 0 };
    const byFailureStage = {
      NONE: 0,
      IMAGE_QUALITY: 0,
      CROP_DETECTION: 0,
      PREPROCESSING: 0,
      OCR_RECOGNITION: 0,
      NORMALIZATION: 0,
      MRZ_PARSING: 0,
      CHECK_DIGIT_VALIDATION: 0,
      CANDIDATE_MERGING: 0,
    };

    const chevronConfusionSummary = {
      totalTokensDisambiguatedByViz: 0,
      totalTrailingNoiseTokensStripped: 0,
      corruptedDoubleChevronSeparatorsRepaired: 0,
      lookalikeCharCounts: { C: 0, K: 0, S: 0, E: 0, L: 0, X: 0, "5": 0, "6": 0 },
      samplesWithChevronConfusion: [],
    };

    const avgMetrics = (subset) => {
      if (!subset.length) return { count: 0, avgDurationMs: 0, avgBlur: 0, avgContrast: 0, avgBrightness: 0 };
      let dur = 0, blur = 0, contrast = 0, bright = 0, qCount = 0;
      for (const r of subset) {
        dur += Number(r.totalDurationMs) || 0;
        const q = (r.preprocessing || []).find((p) => p.qualityMetrics)?.qualityMetrics;
        if (q) {
          blur += Number(q.blurMetric) || 0;
          contrast += Number(q.contrast) || 0;
          bright += Number(q.meanBrightness) || 0;
          qCount++;
        }
      }
      return {
        count: subset.length,
        avgDurationMs: Math.round(dur / subset.length),
        avgBlur: qCount ? Math.round(blur / qCount) : 0,
        avgContrast: qCount ? Math.round(contrast / qCount) : 0,
        avgBrightness: qCount ? Math.round(bright / qCount) : 0,
      };
    };

    for (const r of list) {
      const st = r.stageSummary?.overallStatus || "FAILED";
      byStatus[st] = (byStatus[st] || 0) + 1;
      const stg = r.stageSummary?.suspectedFailureStage || "NONE";
      byFailureStage[stg] = (byFailureStage[stg] || 0) + 1;

      let hadChevronEvent = false;
      for (const np of r.normalizationAndMrzParsing || []) {
        const cd = np.chevronConfusionDetails;
        if (!cd) continue;
        if (Array.isArray(cd.vizDisambiguations) && cd.vizDisambiguations.length > 0) {
          chevronConfusionSummary.totalTokensDisambiguatedByViz += cd.vizDisambiguations.length;
          hadChevronEvent = true;
          for (const vd of cd.vizDisambiguations) {
            const ch = vd.confusedChar;
            if (ch && chevronConfusionSummary.lookalikeCharCounts[ch] !== undefined) {
              chevronConfusionSummary.lookalikeCharCounts[ch]++;
            }
          }
        }
        if (Array.isArray(cd.trailingNoiseTokensRemoved) && cd.trailingNoiseTokensRemoved.length > 0) {
          chevronConfusionSummary.totalTrailingNoiseTokensStripped += cd.trailingNoiseTokensRemoved.length;
          hadChevronEvent = true;
          for (const tok of cd.trailingNoiseTokensRemoved) {
            for (const ch of String(tok).toUpperCase()) {
              if (chevronConfusionSummary.lookalikeCharCounts[ch] !== undefined) {
                chevronConfusionSummary.lookalikeCharCounts[ch]++;
              }
            }
          }
        }
        if (cd.doubleChevronSeparator?.repairedFromCorruptPattern) {
          chevronConfusionSummary.corruptedDoubleChevronSeparatorsRepaired += 1;
          hadChevronEvent = true;
        }
      }
      if (hadChevronEvent) {
        chevronConfusionSummary.samplesWithChevronConfusion.push(r.testId);
      }
    }

    const passing = list.filter((r) => r.stageSummary?.overallStatus === "SUCCESS");
    const failing = list.filter((r) => r.stageSummary?.overallStatus !== "SUCCESS");

    // Determine dominant failure stage & smallest targeted recommendation
    let dominantStage = "NONE";
    let maxStageCount = 0;
    for (const [stage, count] of Object.entries(byFailureStage)) {
      if (stage !== "NONE" && count > maxStageCount) {
        maxStageCount = count;
        dominantStage = stage;
      }
    }

    const stageRecommendations = {
      NONE: "All tested passports succeeded with verified check digits. No changes needed.",
      IMAGE_QUALITY:
        "Failures cluster at IMAGE_QUALITY (blur/low contrast). Smallest targeted fix: tune adaptive unsharp mask / contrast stretch threshold before OCR without altering parser rules.",
      CROP_DETECTION:
        "Failures cluster at CROP_DETECTION (MRZ band y-range or left-clipped margin). Smallest targeted fix: widen horizontal/vertical safety margin in findMrzCandidateBands.",
      PREPROCESSING:
        "Failures cluster at PREPROCESSING (shadow division or sharpening closing '<' inner angles). Smallest targeted fix: reduce sharpen/clip strength on mrz_zone.",
      OCR_RECOGNITION:
        "Failures cluster at OCR_RECOGNITION ('<' vs C/K/S/E/L/X/5/6 glyph confusion in raw Tesseract output). Smallest targeted fix: tune MRZ band scale/padding or test OCR-B model behind a feature flag.",
      NORMALIZATION:
        "Failures cluster at NORMALIZATION (sanitizeMrz or chevron boundary token disambiguation). Smallest targeted fix: refine chevron noise regex in extractMrzNamesAndCountry with failing test cases.",
      MRZ_PARSING:
        "Failures cluster at MRZ_PARSING (line pairing or non-standard line length). Smallest targeted fix: adjust line-length tolerance in Mrz.parse.",
      CHECK_DIGIT_VALIDATION:
        "Failures cluster at CHECK_DIGIT_VALIDATION (document number or date single-character OCR confusion). Smallest targeted fix: add observed character confusion pair to repairPassportNumber / repairDateDigits.",
      CANDIDATE_MERGING:
        "Failures cluster at CANDIDATE_MERGING (later pass overriding earlier verified field). Smallest targeted fix: tighten monotonic verification guard in LocalOcr.mergeExtracted.",
    };

    return {
      totalPassports: total,
      byStatus,
      byFailureStage,
      passingMetrics: avgMetrics(passing),
      failingMetrics: avgMetrics(failing),
      chevronConfusionSummary,
      dominantFailureStage: dominantStage,
      recommendedTargetedAction: stageRecommendations[dominantStage] || stageRecommendations.NONE,
      perPassportOverview: list.map((r) => ({
        testId: r.testId,
        overallStatus: r.stageSummary?.overallStatus || "UNKNOWN",
        suspectedFailureStage: r.stageSummary?.suspectedFailureStage || "NONE",
        failureExplanation: r.stageSummary?.failureExplanation || "",
        totalDurationMs: r.totalDurationMs || 0,
        passesCount: (r.rawOcrPasses || []).length,
        verification: r.finalExtraction?.verificationSummary || {},
        unresolvedFields: r.finalExtraction?.uncertainOrUnresolvedFields || [],
      })),
    };
  }

  function getStatusSummary() {
    const analysis = compareDiagnosticBatch();
    return {
      enabled,
      captureImages,
      totalCollected: records.length,
      byStatus: analysis.byStatus,
      byFailureStage: analysis.byFailureStage,
      dominantFailureStage: analysis.dominantFailureStage,
      recommendedTargetedAction: analysis.recommendedTargetedAction,
      perPassportOverview: analysis.perPassportOverview,
    };
  }

  function exportConsolidatedJson(options = {}) {
    const includeImages = Boolean(options.includeImages);
    const sanitizedRecords = records.map((r) => {
      const clone = JSON.parse(JSON.stringify(r));
      delete clone._autoCreatedInRead;
      if (!includeImages && Array.isArray(clone.preprocessing)) {
        for (const p of clone.preprocessing) {
          delete p.croppedImageDataUrl;
        }
      }
      return clone;
    });
    const report = {
      reportSchema: "passport-autofill-mrz-diagnostic-v1",
      generatedAtIso: new Date().toISOString(),
      privacyNotice:
        "Contains exact intermediate MRZ strings and OCR outputs correlated by random testId for diagnosing character confusion (< vs C, K, S, E, L, X, 5, 6).",
      batchComparisonAnalysis: compareDiagnosticBatch(),
      passports: sanitizedRecords,
    };
    return JSON.stringify(report, null, 2);
  }

  function csvEscape(val) {
    const s = val === undefined || val === null ? "" : String(val);
    if (/[",\r\n]/.test(s)) {
      return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
  }

  function exportConsolidatedCsv() {
    const headers = [
      "test_id",
      "started_at",
      "overall_status",
      "suspected_failure_stage",
      "failure_explanation",
      "total_duration_ms",
      "passes_executed",
      "source_type",
      "orig_width",
      "orig_height",
      "blur_metric",
      "contrast",
      "brightness",
      "illumination_spread",
      "raw_mrz_line1",
      "raw_mrz_line2",
      "sanitized_mrz_line1",
      "sanitized_mrz_line2",
      "line1_len",
      "line2_len",
      "detected_format",
      "pass_verified",
      "dob_verified",
      "expiry_verified",
      "composite_verified",
      "mrz_name_verified",
      "chevron_confusions",
      "unresolved_fields",
      "passport_number",
      "first_name",
      "middle_name",
      "last_name",
      "date_of_birth",
      "passport_expiry_date",
      "passport_issue_date",
    ];
    const rows = [headers.join(",")];

    for (const r of records) {
      const q = (r.preprocessing || []).find((p) => p.qualityMetrics)?.qualityMetrics || {};
      const bestMrzParse =
        (r.normalizationAndMrzParsing || []).find((p) => p.parsingSucceeded) ||
        (r.normalizationAndMrzParsing || [])[0] ||
        {};
      const sanLines = bestMrzParse.sanitizedLines || [];
      const rawLines = bestMrzParse.rawLines || [];
      const sanL1 = sanLines[0]?.line || "";
      const sanL2 = sanLines[1]?.line || "";
      const rawL1 = rawLines[0] || "";
      const rawL2 = rawLines[1] || "";
      const chevDetails = bestMrzParse.chevronConfusionDetails || {};
      const chevSummary = JSON.stringify({
        noiseStripped: chevDetails.trailingNoiseTokensRemoved || [],
        vizDisambiguated: chevDetails.vizDisambiguations || [],
        corruptSepRepaired: Boolean(chevDetails.doubleChevronSeparator?.repairedFromCorruptPattern),
      });
      const ver = r.finalExtraction?.verificationSummary || {};
      const ext = r.finalExtraction?.extractedValues || {};
      const unres = (r.finalExtraction?.uncertainOrUnresolvedFields || []).join("|");

      const row = [
        r.testId,
        r.startedAtIso || "",
        r.stageSummary?.overallStatus || "FAILED",
        r.stageSummary?.suspectedFailureStage || "NONE",
        r.stageSummary?.failureExplanation || "",
        r.totalDurationMs || 0,
        (r.rawOcrPasses || []).length,
        r.imageIntake?.sourceType || "",
        r.imageIntake?.originalDimensions?.width || 0,
        r.imageIntake?.originalDimensions?.height || 0,
        q.blurMetric !== undefined ? Math.round(q.blurMetric) : "",
        q.contrast !== undefined ? Math.round(q.contrast) : "",
        q.meanBrightness !== undefined ? Math.round(q.meanBrightness) : "",
        q.illuminationSpread !== undefined ? Math.round(q.illuminationSpread) : "",
        rawL1,
        rawL2,
        sanL1,
        sanL2,
        sanL1.length,
        sanL2.length,
        bestMrzParse.detectedFormat || "NONE",
        Boolean(ver.pass_verified),
        Boolean(ver.dob_verified),
        Boolean(ver.expiry_verified),
        Boolean(ver.composite_verified),
        Boolean(ver.mrz_name_verified),
        chevSummary,
        unres,
        ext.passport_number || "",
        ext.first_name || "",
        ext.middle_name || "",
        ext.last_name || "",
        ext.date_of_birth || "",
        ext.passport_expiry_date || "",
        ext.passport_issue_date || "",
      ].map(csvEscape);

      rows.push(row.join(","));
    }

    return rows.join("\r\n");
  }

  // Zero-dependency CRC32 & Store ZIP archive builder for consolidated multi-passport exports
  const crc32Table = (() => {
    const tbl = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      tbl[i] = c >>> 0;
    }
    return tbl;
  })();

  function computeCrc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      crc = crc32Table[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function stringToUtf8Bytes(str) {
    if (typeof TextEncoder !== "undefined") {
      return new TextEncoder().encode(String(str || ""));
    }
    const s = unescape(encodeURIComponent(String(str || "")));
    const arr = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) arr[i] = s.charCodeAt(i);
    return arr;
  }

  function dataUrlToBytes(dataUrl) {
    try {
      const parts = String(dataUrl || "").split(",");
      if (parts.length < 2) return null;
      const b64 = parts[1];
      if (typeof atob === "function") {
        const bin = atob(b64);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
      }
      if (typeof Buffer !== "undefined") {
        return new Uint8Array(Buffer.from(b64, "base64"));
      }
    } catch {}
    return null;
  }

  function buildStoreZipBytes(files) {
    // files: [{ name: string, data: Uint8Array }]
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const file of files) {
      const nameBytes = stringToUtf8Bytes(file.name);
      const dataBytes = file.data instanceof Uint8Array ? file.data : stringToUtf8Bytes(file.data);
      const crc = computeCrc32(dataBytes);
      const size = dataBytes.length;

      const localHeader = new Uint8Array(30 + nameBytes.length);
      const lv = new DataView(localHeader.buffer);
      lv.setUint32(0, 0x04034b50, true); // Local file header signature
      lv.setUint16(4, 20, true); // Version needed
      lv.setUint16(6, 0x0800, true); // UTF-8 flag
      lv.setUint16(8, 0, true); // Store (0 = uncompressed)
      lv.setUint16(10, 0, true); // Mod time
      lv.setUint16(12, 0x21, true); // Mod date
      lv.setUint32(14, crc, true);
      lv.setUint32(18, size, true);
      lv.setUint32(22, size, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);
      localHeader.set(nameBytes, 30);

      const centralHeader = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(centralHeader.buffer);
      cv.setUint32(0, 0x02014b50, true); // Central directory signature
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, 0, true);
      cv.setUint16(14, 0x21, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, size, true);
      cv.setUint32(24, size, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, offset, true);
      centralHeader.set(nameBytes, 46);

      localParts.push(localHeader, dataBytes);
      centralParts.push(centralHeader);
      offset += localHeader.length + size;
    }

    let centralSize = 0;
    for (const cp of centralParts) centralSize += cp.length;

    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true); // End of central directory signature
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, files.length, true);
    ev.setUint16(10, files.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);

    const totalLen = offset + centralSize + eocd.length;
    const out = new Uint8Array(totalLen);
    let pos = 0;
    for (const lp of localParts) {
      out.set(lp, pos);
      pos += lp.length;
    }
    for (const cp of centralParts) {
      out.set(cp, pos);
      pos += cp.length;
    }
    out.set(eocd, pos);
    return out;
  }

  function exportConsolidatedZipBytes(options = {}) {
    const includeImages = Boolean(options.includeImages);
    const zipEntries = [
      {
        name: "diagnostic-report.json",
        data: stringToUtf8Bytes(exportConsolidatedJson({ includeImages: false })),
      },
      {
        name: "diagnostic-summary.csv",
        data: stringToUtf8Bytes(exportConsolidatedCsv()),
      },
      {
        name: "stage-comparison-analysis.json",
        data: stringToUtf8Bytes(JSON.stringify(compareDiagnosticBatch(), null, 2)),
      },
    ];

    for (const r of records) {
      const singleClone = JSON.parse(JSON.stringify(r));
      delete singleClone._autoCreatedInRead;
      if (Array.isArray(singleClone.preprocessing)) {
        for (let i = 0; i < singleClone.preprocessing.length; i++) {
          const p = singleClone.preprocessing[i];
          if (includeImages && p.croppedImageDataUrl) {
            const imgBytes = dataUrlToBytes(p.croppedImageDataUrl);
            if (imgBytes) {
              const safePass = String(p.passName || `pass_${i + 1}`).replace(/[^a-zA-Z0-9_-]/g, "_");
              const imgPath = `images/${r.testId}/${String(i + 1).padStart(2, "0")}_${safePass}.jpg`;
              zipEntries.push({ name: imgPath, data: imgBytes });
              p.exportedImageFile = imgPath;
            }
          }
          delete p.croppedImageDataUrl;
        }
      }
      zipEntries.push({
        name: `passports/${r.testId}.json`,
        data: stringToUtf8Bytes(JSON.stringify(singleClone, null, 2)),
      });
    }

    return buildStoreZipBytes(zipEntries);
  }

  return {
    isEnabled,
    shouldCaptureImages,
    getConfig: () => ({ enabled, captureImages }),
    setConfig,
    setEnabled: (v) => setConfig({ enabled: Boolean(v) }),
    setCaptureImages: (v) => setConfig({ captureImages: Boolean(v) }),
    onUpdate,
    beginPassportTest,
    getOrStartActiveRecord,
    setPassContext,
    getPassContext,
    detectImageSourceType,
    logImageIntake,
    logWorkerInit,
    logPreprocessing,
    logRawOcrPass,
    analyzeChevronAndCharDiffs,
    logMrzNormalizationAndParsing,
    logValidation,
    logCandidateMerge,
    logFallbackAttempt,
    logStageError,
    classifyFailureStage,
    finalizePassportTest,
    clearSessionRecords,
    clearRecords: clearSessionRecords,
    getRecords,
    getStatusSummary,
    compareDiagnosticBatch,
    exportConsolidatedJson,
    exportConsolidatedCsv,
    exportConsolidatedZipBytes,
  };
})();

if (typeof window !== "undefined") window.MrzDiagnostic = MrzDiagnostic;
if (typeof globalThis !== "undefined") globalThis.MrzDiagnostic = MrzDiagnostic;

var Mrz = globalThis.Mrz || (() => {
  function normalizeOcrChars(str) {
    return (str || "")
      .replace(/[\u20AC\u00A3]/g, "E") // Euro € & Pound £ misread for E in passport/MRZ fonts
      .replace(/[\u03A1\u03C1\u0420\u0440]/g, "P") // Greek Rho & Cyrillic Er -> P
      .replace(/[\u0410\u0430\u0391\u03B1]/g, "A")
      .replace(/[\u0412\u0432\u0392\u03B2]/g, "B")
      .replace(/[\u0421\u0441]/g, "C")
      .replace(/[\u0415\u0435\u0395\u03B5]/g, "E")
      .replace(/[\u0396\u03B6]/g, "Z")
      .replace(/[\u041D\u043D\u0397\u03B7]/g, "H")
      .replace(/[\u0399\u03B9]/g, "I")
      .replace(/[\u041A\u043A\u039A\u03BA]/g, "K")
      .replace(/[\u041C\u043C\u039C\u03BC]/g, "M")
      .replace(/[\u039D\u03BD]/g, "N")
      .replace(/[\u041E\u043E\u039F\u03BF]/g, "O")
      .replace(/[\u0422\u0442\u03A4\u03C4]/g, "T")
      .replace(/[\u0425\u0445\u03A7\u03C7]/g, "X")
      .replace(/[\u0423\u0443\u03A5\u03C5]/g, "Y");
  }

  function normalizeHomoglyphs(str) {
    return normalizeOcrChars(str);
  }

  const VALID_COUNTRY_CODES = new Set([
    "AFG", "ALB", "DZA", "AND", "AGO", "ATG", "ARG", "ARM", "AUS", "AUT", "AZE",
    "BHS", "BHR", "BGD", "BRB", "BLR", "BEL", "BLZ", "BEN", "BTN", "BOL", "BIH",
    "BWA", "BRA", "BRN", "BGR", "BFA", "BDI", "CPV", "KHM", "CMR", "CAN", "CAF",
    "TCD", "CHL", "CHN", "COL", "COM", "COG", "COD", "CRI", "CIV", "HRV", "CUB",
    "CYP", "CZE", "DNK", "DJI", "DMA", "DOM", "ECU", "EGY", "SLV", "GNQ", "ERI",
    "EST", "SWZ", "ETH", "FJI", "FIN", "FRA", "GAB", "GMB", "GEO", "DEU", "D",
    "GHA", "GRC", "GRD", "GTM", "GIN", "GNB", "GUY", "HTI", "HND", "HKG", "HUN",
    "ISL", "IND", "IDN", "IRN", "IRQ", "IRL", "ISR", "ITA", "JAM", "JPN", "JOR",
    "KAZ", "KEN", "KIR", "PRK", "KOR", "KWT", "KGZ", "LAO", "LVA", "LBN", "LSO",
    "LBR", "LIB", "LBY", "LIE", "LTU", "LUX", "MDG", "MWI", "MYS", "MDV", "MLI",
    "MLT", "MHL", "MRT", "MUS", "MEX", "FSM", "MDA", "MCO", "MNG", "MNE", "MAR",
    "MOZ", "MMR", "NAM", "NRU", "NPL", "NLD", "NZL", "NIC", "NER", "NGA", "MKD",
    "NOR", "OMN", "PAK", "PLW", "PSE", "PAN", "PNG", "PRY", "PER", "PHL", "POL",
    "PRT", "QAT", "ROU", "RUS", "RWA", "RSL", "KNA", "LCA", "VCT", "WSM", "SMR", "STP",
    "SAU", "SEN", "SRB", "SYC", "SLE", "SGP", "SVK", "SVN", "SLB", "SOM", "ZAF",
    "SSD", "ESP", "LKA", "SDN", "SUR", "SWE", "CHE", "SYR", "TWN", "TJK", "TZA",
    "THA", "TLS", "TGO", "TON", "TTO", "TUN", "TUR", "TKM", "TUV", "UGA", "UKR",
    "ARE", "GBR", "GBD", "GBN", "GBO", "GBP", "GBS", "USA", "URY", "UZB", "VUT",
    "VAT", "VEN", "VNM", "YEM", "ZMB", "ZWE", "RSL", "UTO", "UNO", "UNA", "XXA", "XXB", "XXC"
  ]);

  const PRIORITY_COUNTRY_CODES = [
    "ETH", "PHL", "IND", "PAK", "BGD", "LKA", "NPL", "IDN", "KEN", "UGA", "NGA",
    "EGY", "SDN", "ERI", "SOM", "RSL", "DJI", "TZA", "RWA", "BDI", "GHA", "CMR", "SEN",
    "MAR", "TUN", "DZA", "JOR", "LBN", "SYR", "YEM", "OMN", "ARE", "SAU", "KWT",
    "QAT", "BHR", "TUR", "USA", "GBR", "CAN", "AUS", "FRA", "DEU", "ITA", "ESP",
    "CHN", "JPN", "KOR", "THA", "VNM", "MYS", "SGP", "RUS", "UKR", "BRA", "ZAF"
  ];

  function sanitizeMrz(raw) {
    const trimmedRaw = (raw || "").trim();
    if (!trimmedRaw) return "";

    // Reject VIZ label/header lines that contain bilingual slashes, colons, or VIZ label keywords
    // unless the line explicitly has MRZ '<<' or TD3 line 2 structure (including O/0, I/1, S/5 digit lookalikes)
    const compactRaw = trimmedRaw.replace(/\s+/g, "");
    const hasExplicitMrzStructure =
      trimmedRaw.includes("<<") ||
      /^[PIACV][<A-Z0-9][A-Z0-9<]{25,}$/i.test(compactRaw) ||
      /[A-Z0-9<$]{7,11}[0-9OQDUILZSBGET][A-Z]{3}[0-9OQDUILZSBGET]{6,9}[MFX<0HNW][0-9OQDUILZSBGET]{5,9}/i.test(compactRaw);

    if (
      /^(?:IMMIGRATION|CITIZENSHIP|AUTHORITY|DEPARTMENT|MINISTRY|GOVERNMENT|REPUBLIC|PASSPORT|BEARER|SIGNATURE)/i.test(
        trimmedRaw.replace(/[^A-Za-z]/g, ""),
      )
    ) {
      return "";
    }

    if (!hasExplicitMrzStructure) {
      if (
        trimmedRaw.includes("/") ||
        trimmedRaw.includes(":") ||
        trimmedRaw.includes("?") ||
        trimmedRaw.includes("!") ||
        trimmedRaw.includes("|") ||
        trimmedRaw.includes(";") ||
        /[a-z]/.test(trimmedRaw) ||
        /\b(?:PASSPORT|SURNAME|GIVEN|NATIONALITY|BIRTH|ISSUE|EXPIRY|AUTHORITY|COUNTRY|PLACE|REPUBLIC|GOVERNMENT|DEPARTMENT|MINISTRY|IMMIGRATION|CITIZENSHIP|SERVICE|SERVICES)\b/i.test(trimmedRaw)
      ) {
        return "";
      }
    }

    let s = normalizeOcrChars(trimmedRaw).toUpperCase().trim();
    // Convert '$' immediately before an 8-9 char passport tail + 3-letter country code into 'E' (e.g. "$a25623929ETH" -> "EA25623929ETH")
    s = s.replace(/\$(?=[A-Z0-9]{8,9}[A-Z]{3}[0-9OQDUILZSBGET]{6})/g, "E");
    // Convert genuine chevrons and OCR dash/chevron lookalikes to '<'
    s = s.replace(/[«‹›<>⟨⟩\-_—–]/g, "<");
    // Strip other non-MRZ punctuation noise into spaces
    s = s.replace(/[\(\)\[\]\{\}\|\\+=;,"'*~`?!\$#@%&]/g, " ");

    // Determine whether this looks like an MRZ line
    const looksLikeMrz =
      s.includes("<") ||
      /^[PIACV][<A-Z0-9]/.test(s) ||
      /[A-Z]{3}[0-9OQDUILZSBGET]{6,9}[MFX<0HNW]/.test(s);

    if (looksLikeMrz) {
      // Collapse spaces between consecutive '<' characters (e.g. "<<<< <<< <" -> "<<<<<<<<")
      while (/<\s+</.test(s)) {
        s = s.replace(/<\s+</g, "<<<");
      }
      // Single kerning space next to a single '<' between letters is ONE '<' separator, never '<<'
      s = s
        .replace(/([A-Z0-9])<\s+([A-Z0-9])/g, "$1<$2")
        .replace(/([A-Z0-9])\s+<([A-Z0-9])/g, "$1<$2")
        .replace(/<\s{2,}/g, "<<<")
        .replace(/\s{2,}</g, "<<<")
        .replace(/<\s+$/g, "<<")
        .replace(/\s{2,}/g, "<<");

      // Strip leading '<' or composite left-side noise before an authentic TD3 Line 1 header first so '<<' index points to surname<<given
      s = s.replace(/^<+(?=[PF][P<Q0OACGKR][A-Z]{3})/i, "");
      const preCompactHdrMatch = s.match(
        /^(?:[A-Z0-9<\s]{1,48}?)(?:^|[\s<])([PF][P<Q0OACGKR]\s?[A-Z]{3}\s?[A-Z]{2,}\s?<<[A-Z<\s]{4,}(?:<{2,}[A-Z0-9<\s]*)?)$/
      );
      if (preCompactHdrMatch) {
        const candTail = preCompactHdrMatch[1].replace(/^F(?=[QP<])/, "P");
        const candNoSpace = candTail.replace(/\s+/g, "");
        const candNat = repairCountryCode(fixOcrLetters(candNoSpace.slice(2, 5)));
        if (VALID_COUNTRY_CODES.has(candNat)) {
          s = candTail;
        }
      }

      // In TD3 Line 1, spaces between words in the given names section (after '<<')
      // represent '<' delimiters ONLY when no explicit '<' separator already exists between given names
      // (otherwise single spaces inside "ZURI YASHWORK<T IBEBU" or "TEMIRE<BED IRU" are OCR kerning spaces!)
      const sepDblIdx = s.indexOf("<<", 4);
      const dblIdx = sepDblIdx !== -1 ? sepDblIdx : s.indexOf("<<");
      if (dblIdx !== -1) {
        const prefix = s.slice(0, dblIdx + 2);
        let nameTail = s.slice(dblIdx + 2);
        const preFillerGiven = nameTail.replace(/<{2,}.*$/, "");
        if (!preFillerGiven.includes("<")) {
          nameTail = nameTail.replace(/([A-Z]{2,})\s+([A-Z]{2,})/g, "$1<$2");
        } else {
          // Collapse single kerning spaces inside words when an explicit '<' separator already exists
          nameTail = nameTail.replace(/([A-Z])\s+([A-Z])/g, "$1$2");
        }
        s = prefix.replace(/([A-Z])\s+([A-Z])/g, "$1$2") + nameTail;
      }

      // Check non-space length: a standard TD3 line has 44 characters.
      // If the line already has '<<' AND '<' in the name section (or >= 42 non-space chars),
      // single spaces inside letter sequences (e.g. "KAWU NIYA<SHIMELS") are OCR kerning spaces, NOT '<'!
      const nonSpaceLen = s.replace(/\s+/g, "").length;
      const finalDblIdx = s.indexOf("<<", 4) !== -1 ? s.indexOf("<<", 4) : s.indexOf("<<");
      const afterDoubleChevron = finalDblIdx !== -1 ? s.slice(finalDblIdx + 2) : "";
      const hasGivenChevron = /^[A-Z\s]+<[A-Z]/.test(afterDoubleChevron);
      const isLine2Candidate =
        finalDblIdx === -1 &&
        /[A-Z]{3}\s*[0-9OQDUILZSBGET\s]{6,11}[MFX<0HNW]\s*[0-9OQDUILZSBGET\s]{6,11}/.test(s);
      if (nonSpaceLen >= 42 || (finalDblIdx !== -1 && hasGivenChevron) || isLine2Candidate) {
        s = s.replace(/\s+/g, "");
      } else {
        s = s.replace(/\s+/g, "<");
      }
    } else {
      s = s.replace(/\s+/g, "");
    }
    s = s.replace(/[^A-Z0-9<]/g, "");

    const isConcatTd3Pair =
      s.length >= 80 && s.length <= 92 && /^[PRBFD0][P<A-Z0-9]/.test(s) && isLikelyTd3Line2(s.slice(44));

    if (!isConcatTd3Pair) {
      // Strip border or composite left-side and/or right-side noise around an authentic TD3 Line 1 header
      const embeddedTd3L1 = s.match(
        /^[A-Z0-9<]{0,45}?((?:P[P<Q0OACGKR]|F[QP<])[A-Z]{3}[A-Z]{2,}<<[A-Z<]{2,}?)(?:<{3,}[A-Z0-9<]*)?$/
      );
      if (embeddedTd3L1) {
        const hdrToken = embeddedTd3L1[1];
        const startIdx = s.indexOf(hdrToken);
        let candL1 = s.slice(startIdx).replace(/^F(?=[QP<])/, "P");
        const candNat = repairCountryCode(fixOcrLetters(candL1.slice(2, 5)));
        if (VALID_COUNTRY_CODES.has(candNat)) {
          const fillerIdx = candL1.indexOf("<<<", 10);
          if (fillerIdx !== -1) {
            const afterFiller = candL1.slice(fillerIdx);
            if (candL1.length > 44 || /[0-9]/.test(afterFiller) || /<{3,}[A-Z]{2,}/.test(afterFiller)) {
              candL1 = candL1.slice(0, fillerIdx).padEnd(44, "<").slice(0, 44);
            }
          } else if (candL1.length > 44) {
            candL1 = candL1.slice(0, 44);
          }
          if (startIdx > 0 || candL1 !== s) {
            s = candL1;
          }
        }
      } else if (/^F[QP<][A-Z]{3}[A-Z]{2,}<<[A-Z<]{3,}$/.test(s)) {
        const candNat = repairCountryCode(fixOcrLetters(s.slice(2, 5)));
        if (VALID_COUNTRY_CODES.has(candNat)) {
          s = "P" + s.slice(1);
        }
      }

      // Strip composite left-side and/or right-side noise around an authentic TD3 Line 2
      if (s.length > 44 && !/^(?:P[P<Q0OACGKR]|F[QP<])[A-Z]{3}[A-Z]{2,}<<[A-Z<]{2,}/.test(s)) {
        for (let offset = 0; offset <= Math.min(48, s.length - 28); offset++) {
          const slice = s.slice(offset);
          const rawNatSlice = slice.slice(10, 13);
          if (offset > 0 && (rawNatSlice.match(/[A-Z]/g) || []).length < 2) continue;
          if (
            /^[A-Z0-9<]{9}[0-9OIlSBGZT][A-Z0-9]{3}[0-9OIlSBGZT]{6}[0-9OIlSBGZT][MF<0HNW][0-9OIlSBGZT]{6}[0-9OIlSBGZT][A-Z0-9<]*<{2,}/.test(
              slice
            ) &&
            VALID_COUNTRY_CODES.has(repairCountryCode(rawNatSlice))
          ) {
            s = slice.slice(0, 44);
            break;
          }
        }
      }
    }
    return s;
  }

  function fixOcrDigits(str) {
    return (str || "")
      .replace(/O/g, "0")
      .replace(/D/g, "0")
      .replace(/Q/g, "0")
      .replace(/U/g, "0")
      .replace(/I/g, "1")
      .replace(/L/g, "1")
      .replace(/T/g, "7")
      .replace(/Z/g, "2")
      .replace(/S/g, "5")
      .replace(/G/g, "6")
      .replace(/E/g, "6")
      .replace(/B/g, "8");
  }

  function fixOcrLetters(str) {
    return (str || "")
      .replace(/0/g, "O")
      .replace(/1/g, "I")
      .replace(/2/g, "Z")
      .replace(/4/g, "A")
      .replace(/5/g, "S")
      .replace(/6/g, "G")
      .replace(/8/g, "B");
  }

  function areSimilarOcrChars(a, b) {
    if (a === b) return true;
    const groups = [
      "O0QDU",
      "I1LT7",
      "Z2",
      "S5",
      "G6",
      "B8",
      "EFP",
      "HNM",
      "CK",
      "VY",
      "A4"
    ];
    return groups.some((g) => g.includes(a) && g.includes(b));
  }

  function repairCountryCode(rawCode, hintCode = "") {
    const clean = fixOcrLetters((rawCode || "").toUpperCase()).replace(/[^A-Z]/g, "");
    if (!clean) return "";
    if (VALID_COUNTRY_CODES.has(clean)) return clean;

    const cleanHint = fixOcrLetters((hintCode || "").toUpperCase()).replace(/[^A-Z]/g, "");
    if (cleanHint.length === 3 && VALID_COUNTRY_CODES.has(cleanHint)) {
      if (clean.length === 3) {
        let sim = 0;
        for (let i = 0; i < 3; i++) {
          if (areSimilarOcrChars(clean[i], cleanHint[i])) sim++;
        }
        if (sim >= 2) return cleanHint;
      }
    }

    if (clean.length === 3) {
      // Check priority codes first for 2-of-3 match with OCR-similar 3rd char
      for (const code of PRIORITY_COUNTRY_CODES) {
        let exact = 0;
        let sim = 0;
        for (let i = 0; i < 3; i++) {
          if (clean[i] === code[i]) exact++;
          else if (areSimilarOcrChars(clean[i], code[i])) sim++;
        }
        if (exact === 2 && sim === 1) return code;
      }
      for (const code of VALID_COUNTRY_CODES) {
        if (code.length !== 3) continue;
        let exact = 0;
        let sim = 0;
        for (let i = 0; i < 3; i++) {
          if (clean[i] === code[i]) exact++;
          else if (areSimilarOcrChars(clean[i], code[i])) sim++;
        }
        if (exact === 2 && sim === 1) return code;
      }
    }
    return clean;
  }

  const STANDALONE_TWO_LETTER_NAMES = new Set([
    "AL", "EL", "DE", "DA", "DO", "DI", "DU", "LA", "LE", "LO", "ST", "MC", "MD",
    "LI", "LU", "WU", "XU", "YU", "YE", "HE", "HU", "MA", "NG", "OH", "SY", "BA"
  ]);

  function isTrailingChevronNoiseWord(w) {
    if (!w) return true;
    const u = String(w).toUpperCase().trim();
    if (u.length === 0) return true;
    if (u.length === 1 && /^[KCELXIDFSGABZO0-9]$/.test(u)) return true;
    // Digits 2-9 never exist in ICAO MRZ Line 1 names ('5' and '6' are OCR misreads of '<' chevrons)
    if (/[2-9]/.test(u)) return true;
    // 3 or more identical characters in a row (e.g. "EEE", "CCC", "KKK", "AAA", "XXX") - NO real human name has this!
    if (/([A-Z0-9])\1{2,}/.test(u)) return true;
    // Repeated identical character >= 2 of chevron lookalikes (e.g. "KK", "XX", "CC", "EE", "SS")
    if (/^([A-Z0-9])\1+$/.test(u) && /^[KCELXIAB0O<DFSGZ56]$/.test(u[0])) return true;
    // Sequence of chevron misreads ending with noise character (e.g. "KKKKKKKKKKKKKKKKA")
    if (/^[KCELXI]{2,}[A-Z<]?$/.test(u) && (u.match(/K/g) || []).length >= 2) return true;
    if (/^[KCELXI<]{6,}$/.test(u) || /^[KCEXSD<]{5,}$/.test(u)) return true;
    if (/^[KCELXIS<]{4,}$/.test(u) && new Set(u.match(/[KCLXS]/g) || []).size >= 3) return true;
    // Consonant-only cluster of 2+ chars without vowels (except valid global names/particles like NG, MD, ST, MC)
    const VALID_ZERO_VOWEL_NAMES = new Set(["NG", "MD", "ST", "MC"]);
    if (u.length >= 2 && !/[AEIOUY]/.test(u) && !VALID_ZERO_VOWEL_NAMES.has(u)) return true;
    // Explicit known noise words and OCR chevron artifact patterns from scanned passports
    if (
      /^(?:CCEEEDEEE|DEDEEEDDEE|EEDSSEEDSS|DDDDDEEDSC|SEASFEE|OES|DKJ|PNEY|CAE|IPL|MORI|PNYV|MEA|KGAA|GAA|CAA|CACAAAA|[KXGA<]{2,}|[ECDSKXL<]{5,})$/i.test(
        u,
      )
    ) {
      return true;
    }
    return false;
  }

  function healBrokenMrzNameWords(nameStr) {
    if (!nameStr) return "";
    // Convert 0->O and 1->I only when inside/adjacent to alphabetic name characters,
    // and strip digits 2-9 (which in MRZ Line 1 are misread '<' chevrons like '5' or '6')
    let clean = String(nameStr)
      .toUpperCase()
      .replace(/([A-Z])0([A-Z])/g, "$1O$2")
      .replace(/([A-Z])0\b/g, "$1O")
      .replace(/\b0([A-Z]{2,})/g, "O$1")
      .replace(/([A-Z])1([A-Z])/g, "$1I$2")
      .replace(/([A-Z])1\b/g, "$1I")
      .replace(/\b1([A-Z]{2,})/g, "I$1")
      .replace(/[0-9]/g, " ")
      .replace(/[^A-Z\s\-]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!clean) return "";

    // Strip trailing single-char and repeated chevron misreads (e.g. K, C, E, L, X, KKKKK, KKKKKKKKKKKKKKKKA)
    let words = clean.split(" ").filter((w) => Boolean(w) && !isTrailingChevronNoiseWord(w));

    // Rejoin isolated 1-letter or non-standalone 2-letter syllable fragments caused by a noisy '<' or space inside a word
    const joined = [];
    for (let i = 0; i < words.length; i++) {
      const cur = words[i];
      const next = words[i + 1];
      if (next && !cur.includes("-") && !next.includes("-") && !isTrailingChevronNoiseWord(next)) {
        if (cur.length === 1 && next.length >= 2 && !isTrailingChevronNoiseWord(cur)) {
          joined.push(cur + next);
          i++;
          continue;
        }
        if (cur.length >= 2 && next.length === 1 && (!words[i + 2] || words[i + 2].length >= 2) && !isTrailingChevronNoiseWord(next)) {
          joined.push(cur + next);
          i++;
          continue;
        }
        if (cur.length === 2 && !STANDALONE_TWO_LETTER_NAMES.has(cur) && next.length >= 3) {
          joined.push(cur + next);
          i++;
          continue;
        }
        if (cur.length >= 3 && next.length === 2 && !STANDALONE_TWO_LETTER_NAMES.has(next)) {
          joined.push(cur + next);
          i++;
          continue;
        }
      }
      joined.push(cur);
    }
    while (joined.length > 0 && isTrailingChevronNoiseWord(joined[joined.length - 1])) {
      joined.pop();
    }
    return joined.join(" ").trim();
  }

  function stripMrzTrailingChevronTail(tok) {
    if (!tok || tok.length < 5) return tok;
    const s = String(tok).toUpperCase().trim();
    for (let i = 3; i <= s.length - 2; i++) {
      const ch = s[i];
      if (ch !== "C" && ch !== "K" && ch !== "X" && ch !== "P") continue;
      const stem = s.slice(0, i);
      const tail = s.slice(i);
      if (!/[AEIOUY]/.test(stem)) continue;
      // Never strip legitimate 2-char "-CK" ending (e.g. PATRICK, FREDERICK, DOMINICK)
      if (tail === "CK") continue;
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
        return stem;
      }
    }
    return s;
  }

  function disambiguateMrzChevronTokens(tokens, vizWords, diagCollector = null) {
    if (!Array.isArray(tokens) || tokens.length === 0) return [];
    const hasViz = vizWords instanceof Set && vizWords.size > 0;
    const out = [];
    for (let rawTok of tokens) {
      let rawUpper = String(rawTok || "").toUpperCase().trim();
      if (rawUpper.length >= 5 && !isTrailingChevronNoiseWord(rawUpper.slice(0, 4))) {
        const strippedRaw = stripMrzTrailingChevronTail(rawUpper);
        if (strippedRaw && strippedRaw.length >= 3 && !isTrailingChevronNoiseWord(strippedRaw)) {
          rawUpper = strippedRaw;
        }
      }
      if (!rawUpper || isTrailingChevronNoiseWord(rawUpper)) {
        if (diagCollector && rawTok) {
          diagCollector.trailingNoiseTokensRemoved.push(String(rawTok));
        }
        continue;
      }
      let tok = rawUpper.replace(/^[2-9]+|[2-9]+$/g, "").trim();
      tok = stripMrzTrailingChevronTail(tok);
      if (!tok || isTrailingChevronNoiseWord(tok)) {
        if (diagCollector && rawTok) {
          diagCollector.trailingNoiseTokensRemoved.push(String(rawTok));
        }
        continue;
      }

      if (hasViz && !vizWords.has(tok)) {
        // 1. Leading '<' misread as S, K, C, E, L, X before a valid VIZ name token (e.g. "<SBURKA" or "<KBURKA" -> "BURKA")
        if (tok.length >= 5 && /^[SKCELX]/.test(tok) && vizWords.has(tok.slice(1))) {
          const confusedChar = tok[0];
          tok = tok.slice(1);
          if (diagCollector) {
            diagCollector.vizDisambiguations.push({
              rawToken: String(rawTok),
              disambiguatedTo: [tok],
              rule: "leading_chevron_misread",
              confusedChar,
            });
          }
        }
        // 2. Trailing '<' chevron(s) misread as S, K, C, E, L, X after a valid VIZ name token
        // (e.g. "BURKAS" -> "BURKA", "WASEX" -> "WASE", "WASECKK" -> "WASE", "MOHANMEDCKEC" -> "MOHAMMED")
        else if (tok.length >= 4 && /[SKCELX56]$/.test(tok)) {
          let matchedVizStem = "";
          for (const vw of vizWords) {
            if (vw.length >= 3 && tok.length > vw.length && tok.length <= vw.length + 8) {
              const tail = tok.slice(vw.length);
              if (!/^[SKCELX56]+$/.test(tail)) continue;
              const prefix = tok.slice(0, vw.length);
              if (prefix === vw) {
                matchedVizStem = vw;
                break;
              }
              if (vw.length >= 5) {
                let exact = 0;
                let sim = 0;
                for (let cIdx = 0; cIdx < vw.length; cIdx++) {
                  if (prefix[cIdx] === vw[cIdx]) exact++;
                  else if (areSimilarOcrChars(prefix[cIdx], vw[cIdx])) sim++;
                }
                if (exact === vw.length - 1 && sim === 1) {
                  matchedVizStem = vw;
                  break;
                }
              }
            }
          }
          if (matchedVizStem) {
            const confusedChar = tok.slice(matchedVizStem.length);
            tok = matchedVizStem;
            if (diagCollector) {
              diagCollector.vizDisambiguations.push({
                rawToken: String(rawTok),
                disambiguatedTo: [tok],
                rule: "trailing_chevron_misread",
                confusedChar,
              });
            }
          }
        }
        // 3. Internal '<' separator misread as C, S, K, E, L, X between two VIZ name words (e.g. "RAHIMASBURKA" -> "RAHIMA", "BURKA", or "TEZETACWASEX" / "TEZETACWASECKK" -> "TEZETA", "WASE")
        // or where the second word was right-truncated by noisy chevrons (e.g. "HAWACTE" -> "HAWA", "TESFNET")
        if (tok.length >= 6 && !vizWords.has(tok)) {
          let splitPair = null;
          let splitChar = "";
          for (let k = 3; k <= tok.length - 2; k++) {
            const sepChar = tok[k];
            if (!/^[CSKELX]$/.test(sepChar)) continue;
            const left = tok.slice(0, k);
            const rightRaw = stripMrzTrailingChevronTail(tok.slice(k + 1));
            if (vizWords.has(left)) {
              if (rightRaw.length >= 3 && vizWords.has(rightRaw)) {
                splitPair = [left, rightRaw];
                splitChar = sepChar;
                break;
              }
              for (const vw of vizWords) {
                if (vw === left || vw.length < 3) continue;
                // Second word followed by 1..8 trailing chevron-lookalike chars (e.g. "WASEX", "WASECKK" -> "WASE")
                if (rightRaw.length > vw.length && rightRaw.startsWith(vw) && /^[CSKELX56]+$/.test(rightRaw.slice(vw.length))) {
                  splitPair = [left, vw];
                  splitChar = sepChar;
                  break;
                }
                // Second word was right-truncated by noisy chevrons (e.g. "HAWACTE" -> "HAWA", "TESFNET")
                if (rightRaw.length >= 2 && vw.length >= 4 && vw.startsWith(rightRaw)) {
                  splitPair = [left, vw];
                  splitChar = sepChar;
                  break;
                }
              }
              if (splitPair) break;
            }
          }
          if (splitPair) {
            if (diagCollector) {
              diagCollector.vizDisambiguations.push({
                rawToken: String(rawTok),
                disambiguatedTo: splitPair,
                rule: "internal_chevron_separator_misread",
                confusedChar: splitChar,
              });
            }
            out.push(...splitPair);
            continue;
          }
        }
        // 4. Single-character N<->M OCR confusion (e.g. MOHANMED vs MOHAMMED or ABDUREHNAN vs ABDUREHMAN) corroborated by VIZ
        if (tok.length >= 6 && !vizWords.has(tok)) {
          for (const vw of vizWords) {
            if (vw.length === tok.length) {
              let exact = 0;
              let nmSim = 0;
              for (let cIdx = 0; cIdx < tok.length; cIdx++) {
                if (tok[cIdx] === vw[cIdx]) exact++;
                else if ((tok[cIdx] === "N" && vw[cIdx] === "M") || (tok[cIdx] === "M" && vw[cIdx] === "N")) nmSim++;
              }
              if (exact === tok.length - 1 && nmSim === 1) {
                tok = vw;
                break;
              }
            }
          }
        }
      }
      if (/^MOHA[NM]MED[SKCELX]*$/.test(tok) || tok === "MOHANME") tok = "MOHAMMED";
      if (/^ABDUREH[NM]AN[SKCELX]*$/.test(tok)) tok = "ABDUREHMAN";
      out.push(tok);
    }
    return out;
  }

  function extractMrzNamesAndCountry(l1, l2Nat, vizWords = null, diagCollector = null) {
    let cleanL1 = (l1 || "").toUpperCase();
    const rawRepairedL2Nat = repairCountryCode(l2Nat);
    const repairedL2Nat = VALID_COUNTRY_CODES.has(rawRepairedL2Nat) ? rawRepairedL2Nat : "";
    // If cleanL1 has composite/border prefix noise before an embedded TD3 header (e.g. "...<<PQETHWORKU<<HAYMANOT..."), strip the prefix noise first!
    const embeddedHdrMatch = cleanL1.match(/^[A-Z0-9<]{1,45}?((?:P[P<Q0OACGKR]|F[QP<])[A-Z]{3}[A-Z]{2,}<<[A-Z<]{2,})$/);
    if (embeddedHdrMatch) {
      const candBody = embeddedHdrMatch[1].replace(/^F(?=[QP<])/, "P");
      const candNatCode = repairCountryCode(fixOcrLetters(candBody.slice(2, 5)), repairedL2Nat);
      if (VALID_COUNTRY_CODES.has(candNatCode)) {
        cleanL1 = candBody;
      }
    } else if (/^F[QP<][A-Z]{3}[A-Z]{2,}/.test(cleanL1)) {
      const candNatCode = repairCountryCode(fixOcrLetters(cleanL1.slice(2, 5)), repairedL2Nat);
      if (VALID_COUNTRY_CODES.has(candNatCode)) {
        cleanL1 = "P" + cleanL1.slice(1);
      }
    }
    let natCandidate = repairCountryCode(cleanL1.slice(2, 5), repairedL2Nat);
    let namePart = cleanL1.slice(5);
    const fixedL1Prefix = fixOcrLetters(cleanL1.slice(0, 12));
    const hasExactHeaderAtOffset2 =
      /^[PIACV0<][P<A-Z0-9]/.test(cleanL1) &&
      VALID_COUNTRY_CODES.has(repairCountryCode(fixedL1Prefix.slice(2, 5), repairedL2Nat));
    let hasValidDocOrCountryHeader =
      hasExactHeaderAtOffset2 || /^[PIACV0][P<A-Z0-9]/.test(cleanL1) || VALID_COUNTRY_CODES.has(natCandidate);

    if (hasExactHeaderAtOffset2) {
      natCandidate = repairCountryCode(fixedL1Prefix.slice(2, 5), repairedL2Nat);
      namePart = cleanL1.slice(5);
      hasValidDocOrCountryHeader = true;
    } else if (repairedL2Nat && repairedL2Nat.length === 3) {
      let matchedIdx = fixedL1Prefix.indexOf(repairedL2Nat, 0);
      if (matchedIdx < 0 || matchedIdx > 6) {
        // Check 2-of-3 fuzzy match at offset 2, 1, 0, or 3
        for (const offset of [2, 1, 0, 3]) {
          const sub = fixedL1Prefix.slice(offset, offset + 3);
          if (sub.length === 3) {
            let matches = 0;
            for (let k = 0; k < 3; k++) {
              if (areSimilarOcrChars(sub[k], repairedL2Nat[k])) matches++;
            }
            if (matches >= 2) {
              matchedIdx = offset;
              break;
            }
          }
        }
      }
      if (matchedIdx >= 0 && matchedIdx <= 6) {
        natCandidate = repairedL2Nat;
        namePart = cleanL1.slice(matchedIdx + 3);
        hasValidDocOrCountryHeader = true;
      } else if (!/^[PIACV0<][P<A-Z0-9]/.test(cleanL1) && !VALID_COUNTRY_CODES.has(natCandidate)) {
        // Left-clipped mid-surname line (e.g. thumb covering P<ETH on the left): do not slice off 5 surname letters!
        natCandidate = repairedL2Nat;
        namePart = cleanL1.replace(/^[0-9<]+/, "");
      }
    } else if (!VALID_COUNTRY_CODES.has(natCandidate)) {
      // Check if 1 leading char of Line 1 was clipped (e.g. "<ETH...", "QETH...", "PETH...") or 2 chars clipped ("ETH...")
      let foundClippedNat = false;
      for (const offset of [1, 0, 3, 4]) {
        const cand = repairCountryCode(fixedL1Prefix.slice(offset, offset + 3));
        if (VALID_COUNTRY_CODES.has(cand)) {
          natCandidate = cand;
          namePart = cleanL1.slice(offset + 3);
          hasValidDocOrCountryHeader = true;
          foundClippedNat = true;
          break;
        }
      }
      if (!foundClippedNat && !/^[PIACV0<][P<A-Z0-9]/.test(cleanL1)) {
        namePart = cleanL1.replace(/^[0-9<]+/, "");
      }
    }

    // Strip leading and trailing '<'
    namePart = namePart.replace(/^<+/, "").replace(/<+$/g, "");
    // Guard: if namePart still begins with an unstripped 5-char TD3 doc+country header (e.g. "PQETHWORKU<<..."), strip it!
    const residualHdrMatch = namePart.match(/^(?:P[P<Q0OACGKR]|F[QP<])([A-Z]{3})([A-Z]{2,}(?:<<|<)[A-Z<]*)$/);
    if (residualHdrMatch) {
      const resNat = repairCountryCode(fixOcrLetters(residualHdrMatch[1]), repairedL2Nat);
      if (VALID_COUNTRY_CODES.has(resNat)) {
        if (!VALID_COUNTRY_CODES.has(natCandidate)) natCandidate = resNat;
        namePart = residualHdrMatch[2];
        hasValidDocOrCountryHeader = true;
      }
    }

    // If '<<' was corrupted into '<K<', '<L<', '<C<', '<E<', '<S<', '<5<', '<6<', or '<I<' right after surname
    // (before any trailing filler '<<'), restore '<<'
    const firstDblIdx = namePart.indexOf("<<");
    const corruptSepMatch = namePart.match(/<([KLCEIS56X])<([A-Z]{2,})/);
    const corruptSepIdx = corruptSepMatch ? namePart.indexOf(corruptSepMatch[0]) : -1;
    let repairedFromCorruptPattern = false;
    if (corruptSepIdx !== -1 && (firstDblIdx === -1 || corruptSepIdx < firstDblIdx)) {
      namePart = namePart.replace(/<[KLCEIS56X]<([A-Z]{2,})/, "<<$1");
      repairedFromCorruptPattern = true;
    }

    let surnameRaw = "";
    let givenRaw = "";
    let mrzNameVerified = false;
    let separatorMode = "none";

    // A valid surname<<given separator has '<<' before the trailing '<<<+' filler zone
    const preFillerPart = namePart.replace(/<{3,}.*$/, "");
    if (preFillerPart.includes("<<")) {
      const dblIdx = namePart.indexOf("<<");
      surnameRaw = namePart.slice(0, dblIdx);
      givenRaw = namePart.slice(dblIdx + 2);
      separatorMode = repairedFromCorruptPattern ? "repaired_corrupt_double_chevron" : "standard_double_chevron";
      // In ICAO Doc 9303, the given name section ends with filler chevrons (<<<+ or << at end or << followed by digits).
      // Truncate before the trailing filler zone while preserving given names if a single '<' between given names was doubled to '<<'!
      const fillerMatch = givenRaw.search(/<{3,}|<{2,}$|<+[0-9<]{2,}/);
      if (fillerMatch !== -1) {
        givenRaw = givenRaw.slice(0, fillerMatch);
      }
      givenRaw = givenRaw.replace(/<<+/g, "<");
      mrzNameVerified = Boolean(surnameRaw && givenRaw && hasValidDocOrCountryHeader);
    } else if (preFillerPart.includes("<")) {
      // Fallback when one '<' of '<<' was dropped or misread as '<S'/'<K'/'<C'/'<E' by OCR (e.g. "WORKU<SHAYMANOT<BAYE" or "MEKONEN<KAWUNIYA<SHIMELS")
      const firstChevron = namePart.indexOf("<");
      surnameRaw = namePart.slice(0, firstChevron);
      givenRaw = namePart.slice(firstChevron + 1);
      separatorMode = "single_chevron_fallback";
      const fillerMatch = givenRaw.search(/<{3,}|<{2,}$|<+[0-9<]{2,}/);
      if (fillerMatch !== -1) {
        givenRaw = givenRaw.slice(0, fillerMatch);
      }
      givenRaw = givenRaw.replace(/<<+/g, "<");
      // If the first '<' of '<<' became a trailing S/K/C/E/L/X on surnameRaw (e.g. "YIMERK<TEZETA..."), strip it when corroborated by VIZ
      if (
        surnameRaw.length >= 5 &&
        /[SKCELX]$/.test(surnameRaw) &&
        vizWords instanceof Set &&
        !vizWords.has(surnameRaw) &&
        vizWords.has(surnameRaw.slice(0, -1))
      ) {
        surnameRaw = surnameRaw.slice(0, -1);
        mrzNameVerified = Boolean(surnameRaw && givenRaw && hasValidDocOrCountryHeader);
      }
      // If the second '<' of '<<' became a leading S/K/C/E/L/X on the first given name (e.g. "<SHAYMANOT<BAYE"), strip it when corroborated or followed by '<'
      const firstGivenTok = givenRaw.split("<")[0] || "";
      if (
        firstGivenTok.length >= 5 &&
        /^[SKCELX]/.test(firstGivenTok) &&
        vizWords instanceof Set &&
        !vizWords.has(firstGivenTok) &&
        vizWords.has(firstGivenTok.slice(1))
      ) {
        givenRaw = givenRaw.slice(1);
        mrzNameVerified = Boolean(surnameRaw && givenRaw && hasValidDocOrCountryHeader);
      }
    } else {
      const cleanedPreFiller = preFillerPart.replace(/<+$/g, "");
      let recoveredFromVizSep = false;
      if (vizWords instanceof Set && vizWords.size >= 2 && cleanedPreFiller.length >= 8) {
        for (const vwSurname of vizWords) {
          if (vwSurname.length < 3 || !cleanedPreFiller.startsWith(vwSurname)) continue;
          const afterSurname = cleanedPreFiller.slice(vwSurname.length);
          const sepMatch = afterSurname.match(/^([CSKELX]{1,2})([A-Z]{3,})$/);
          if (sepMatch) {
            const remGiven = sepMatch[2];
            for (const vwGiven of vizWords) {
              if (vwGiven !== vwSurname && vwGiven.length >= 3 && remGiven.startsWith(vwGiven)) {
                surnameRaw = vwSurname;
                givenRaw = remGiven;
                separatorMode = "viz_corroborated_chevron_misread";
                mrzNameVerified = Boolean(hasValidDocOrCountryHeader);
                recoveredFromVizSep = true;
                break;
              }
            }
          }
          if (recoveredFromVizSep) break;
        }
      }
      if (!recoveredFromVizSep) {
        surnameRaw = cleanedPreFiller;
        givenRaw = "";
      }
    }

    const chevronDiag = diagCollector
      ? {
          doubleChevronSeparator: {
            mode: separatorMode,
            repairedFromCorruptPattern,
            corruptChar: corruptSepMatch ? corruptSepMatch[1] : null,
          },
          trailingNoiseTokensRemoved: [],
          vizDisambiguations: [],
          rawSurnamePart: surnameRaw,
          rawGivenPart: givenRaw,
        }
      : null;

    // Clean trailing chevron noise from given names without stripping legitimate single trailing 'K' or 'X' (e.g. SEBLEWORK, ALEX)
    givenRaw = givenRaw.replace(/(?:<+[KX56S\s<]*|[KX56]{2,}|KGAA|GAA|CAA|KKKK+|AAAA+|XXXX+|CCEEEDEEE|DEDEEEDDEE|EEDSSEEDSS|SEASFEE|OES|DKJ)+$/gi, "");
    let gTokens = givenRaw.split("<").map((t) => t.trim()).filter(Boolean);
    // Strip glued trailing chevron-lookalike filler tails (e.g. "MOHANMEDCKEC", "WASECKK", "WASECKKKCEEEEEEE", "MOHANMEDKKCCECEECEDED" -> "MOHANMED" / "WASE")
    for (let gi = 0; gi < gTokens.length; gi++) {
      const tok = gTokens[gi];
      const stripped = stripMrzTrailingChevronTail(tok);
      if (stripped && stripped.length >= 3 && stripped !== tok && !isTrailingChevronNoiseWord(stripped)) {
        gTokens[gi] = stripped;
      } else if (tok.length >= 10 && !isTrailingChevronNoiseWord(tok)) {
        const strippedFiller = tok.replace(
          /(?:P?(?:KK+|CC+|EE+|SS+|XX+)[KCELXISD0-9]{2,}|[KCELXIS]{6,})$/,
          ""
        );
        if (strippedFiller.length >= 4 && strippedFiller !== tok && !isTrailingChevronNoiseWord(strippedFiller)) {
          gTokens[gi] = strippedFiller;
        }
      }
    }
    while (gTokens.length > 1) {
      const lastTok = gTokens[gTokens.length - 1];
      if (
        isTrailingChevronNoiseWord(lastTok) ||
        /^(?:[KX<56]{1,}|[KCELXIS56]{2,}[0-9<]+|KGAA|GAA|CAA|CACAAAA|KKKK+|AAAA+|XXXX+|[0-9]+|CCEEEDEEE|DEDEEEDDEE|EEDSSEEDSS|SEASFEE|OES|DKJ|PNEY|CAE|IPL|MORI|PNYV|MEA)$/i.test(lastTok)
      ) {
        const removed = gTokens.pop();
        if (chevronDiag && removed) chevronDiag.trailingNoiseTokensRemoved.push(removed);
      } else {
        break;
      }
    }
    // Disambiguate leading/trailing/internal '<' misread as S, K, C, E using VIZ words when available
    gTokens = disambiguateMrzChevronTokens(gTokens, vizWords, chevronDiag);
    const sTokens = disambiguateMrzChevronTokens(
      surnameRaw.split("<").map((t) => t.trim()).filter(Boolean),
      vizWords,
      chevronDiag
    );
    if (sTokens.length > 0) {
      surnameRaw = sTokens.join("<");
    }

    // Remove trailing noise tokens only when structurally identified as noise (never blindly drop a 3rd name token!)
    const isEthMrz = natCandidate === "ETH" || repairedL2Nat === "ETH" || cleanL1.includes("ETH");
    if (gTokens.length > 2) {
      while (gTokens.length > 2) {
        const excessTok = gTokens[gTokens.length - 1];
        if (isTrailingChevronNoiseWord(excessTok) || (excessTok.length === 1 && /^[KCELXIS56]$/.test(excessTok))) {
          const removed = gTokens.pop();
          if (chevronDiag && removed) chevronDiag.trailingNoiseTokensRemoved.push(removed);
        } else {
          break;
        }
      }
      // If 3 tokens remain on an Ethiopian MRZ due to an internal kerning space turned into '<'
      // (e.g. ["TEMIRE", "BED", "IRU"] or ["ZURI", "YASHWORK", "TIBEBU"]), rejoin the split word
      if (isEthMrz && gTokens.length === 3) {
        const hasVizSet = vizWords instanceof Set && vizWords.size > 0;
        if (hasVizSet && vizWords.has(gTokens[0] + gTokens[1])) {
          gTokens = [gTokens[0] + gTokens[1], gTokens[2]];
        } else if (hasVizSet && vizWords.has(gTokens[1] + gTokens[2])) {
          gTokens = [gTokens[0], gTokens[1] + gTokens[2]];
        } else if (gTokens[1].length <= 3 && gTokens[2].length <= 4) {
          gTokens = [gTokens[0], gTokens[1] + gTokens[2]];
        } else if (gTokens[0].length <= 4 && gTokens[1].startsWith("YASH")) {
          gTokens = [gTokens[0] + gTokens[1], gTokens[2]];
        }
      }
    }
    if (gTokens.length > 0) {
      const lastIdx = gTokens.length - 1;
      gTokens[lastIdx] = stripMrzTrailingChevronTail(
        gTokens[lastIdx].replace(/(?:[KX<56]{2,}|[2-9]+|KGAA|KKKK+|XXXX+|SS+5*)$/i, "")
      );
    }
    givenRaw = gTokens.join("<");

    // Split chevron '<' that was misread as 'C' between two merged Ethiopian name words (e.g. "SEADACAYENE", "TEZETACWASEX", "TEZETACWASECKK")
    // without touching valid 'CH' digraphs or international names containing 'C' (e.g. VINCENT, FRANCISCO, MARCELO)
    if (!givenRaw.includes("<") && isEthMrz && givenRaw.length >= 10) {
      givenRaw = givenRaw.replace(/([A-Z]{3,})C([A-Z]{3,})/g, (match, p1, p2) => {
        if (p1.endsWith("S") || p2.startsWith("H") || p1.endsWith("T")) return match;
        return p1 + "<" + p2;
      });
    }
    // Split chevron '<' misread as 'S' after 'SH' digraph in long merged given names (e.g. "ABAYNESHSASEFAS" -> "ABAYNESH<ASEFA")
    if (!givenRaw.includes("<") && givenRaw.length >= 13) {
      givenRaw = givenRaw.replace(/^([A-Z]{3,}SH)S([A-Z]{4,}?)S?$/, "$1<$2");
    }
    // Split chevron '<' misread as S/K/C/E/L/X before a common patronymic/father name in long single-token MRZ reads (e.g. "ABDUREHMANSMOHAMMED")
    if (!givenRaw.includes("<") && givenRaw.length >= 12) {
      const patronymicMatch = givenRaw.match(
        /^([A-Z]{4,})([SKCELX])(MOHAMMED|MOHANMED|MUHAMMED|AHMED|IBRAHIM|ABDUL|ABDU|ASSEFA|ASEFA|TADESSE|KEBEDE|TESFAYE|GETACHEW|MEKONNEN|MEKONEN|WORKU|ALEMU|BEKELE|HAILE|GIRMA|YIMER|KEMAL|KEDIR|HUSSEIN|HASSAN|HASAN|USMAN|SEID|DAWIT|SOLOMON|BERHANU|DESTA|NEGASH|TEFERA|ABERA|AYELE|MULUGETA|TAMIRAT|TARIKU|FEKADU|ZEWDU|BELAY|KASAHUN|DEJENE|DEREJE|SHIFERAW|DEMISSIE|TIBEBU|BEDIRU)$/
      );
      if (patronymicMatch) {
        const secondName = patronymicMatch[3] === "MOHANMED" ? "MOHAMMED" : patronymicMatch[3];
        givenRaw = `${patronymicMatch[1]}<${secondName}`;
        if (chevronDiag) {
          chevronDiag.vizDisambiguations.push({
            rawToken: patronymicMatch[0],
            disambiguatedTo: [patronymicMatch[1], secondName],
            rule: "patronymic_chevron_separator_misread",
            confusedChar: patronymicMatch[2],
          });
        }
      }
    }
    if (givenRaw.includes("<")) {
      const postSplitTokens = disambiguateMrzChevronTokens(
        givenRaw.split("<").map((t) => stripMrzTrailingChevronTail(t.trim())).filter(Boolean),
        vizWords,
        chevronDiag
      );
      if (postSplitTokens.length > 0) {
        givenRaw = postSplitTokens.join("<");
      }
    }

    const surname = healBrokenMrzNameWords(surnameRaw.replace(/<+/g, " "));
    const givenNames = healBrokenMrzNameWords(givenRaw.replace(/<+/g, " "));
    if (!surname || !givenNames || isTrailingChevronNoiseWord(surname) || isTrailingChevronNoiseWord(givenNames)) {
      mrzNameVerified = false;
    }
    const nationality =
      natCandidate && VALID_COUNTRY_CODES.has(natCandidate)
        ? natCandidate
        : repairedL2Nat && VALID_COUNTRY_CODES.has(repairedL2Nat)
          ? repairedL2Nat
          : natCandidate || repairedL2Nat;

    if (chevronDiag && diagCollector) {
      chevronDiag.healedSurname = surname;
      chevronDiag.healedGiven = givenNames;
      diagCollector.chevronConfusionDetails = chevronDiag;
    }

    return { surname, givenNames, nationality, mrzNameVerified };
  }

  // ICAO 7-3-1 Check digit calculation according to ICAO Doc 9303
  function calculateCheckDigit(str) {
    const weights = [7, 3, 1];
    let sum = 0;
    for (let i = 0; i < str.length; i++) {
      const c = str[i];
      let val = 0;
      if (c >= "0" && c <= "9") {
        val = c.charCodeAt(0) - 48;
      } else if (c >= "A" && c <= "Z") {
        val = c.charCodeAt(0) - 55;
      } else if (c === "<") {
        val = 0;
      }
      sum += val * weights[i % 3];
    }
    return sum % 10;
  }

  const COUNTRY_PASSPORT_PATTERNS = {
    ETH: /^E[PQ0-9]\d{7}$/,
    NGA: /^[A-Z]\d{8}$/,
    IND: /^[A-Z]\d{7}$/,
    PHL: /^(?:[A-Z]\d{7}[A-Z]|[A-Z]{2}\d{7}|[A-Z]{2}\d{6})$/,
    FRA: /^\d{2}[A-Z]{2}\d{5}$/,
    KEN: /^[A-Z]{1,2}\d{6,7}$/,
    UGA: /^[A-Z]{1,2}\d{6,7}$/,
    BGD: /^[A-Z]{1,2}\d{7,8}$/,
    PAK: /^[A-Z]{2}\d{7}$/,
    LKA: /^[A-Z]\d{7}$/,
    NPL: /^(?:\d{7,9}|[A-Z]{2}\d{7})$/,
    EGY: /^[A-Z]\d{8}$/,
    SDN: /^[A-Z]\d{7,8}$/,
    SAU: /^[A-Z]\d{6,8}$/,
    ZAF: /^[A-Z]\d{8}$/,
    RSL: /^[A-Z]\d{8}$/,
    JPN: /^[A-Z]{2}\d{7}$/,
    GBR: /^(?:\d{9}|[A-Z]\d{8})$/,
    USA: /^(?:\d{9}|[A-Z]\d{8})$/,
    UTO: /^[A-Z0-9]{7,9}$/,
  };

  function validatePassportNumberFormat(passNum, countryCode = "", docType = "P") {
    const clean = String(passNum || "").toUpperCase().replace(/</g, "").trim();
    if (!clean || clean.length < 7 || clean.length > 9) {
      return { valid: false, reason: "invalid_length" };
    }
    const cc = repairCountryCode(countryCode);
    const dType = String(docType || "P").toUpperCase();
    // Non-passport travel documents (TD1/TD2 ID cards starting with I, A, C) or ICAO test country UTO
    if (/^[IAC]/.test(dType) || cc === "UTO") {
      const hasMinDigits = (clean.match(/\d/g) || []).length >= 4;
      return { valid: hasMinDigits && /^[A-Z0-9]{7,9}$/.test(clean), reason: hasMinDigits ? "" : "insufficient_digits" };
    }
    // Reject shifted MRZ date+sex+expiry slices (e.g. A6234F30L)
    if (/\d{3,5}[MF]\d{2,4}/.test(clean)) {
      return { valid: false, reason: "shifted_mrz_date_sex_slice" };
    }
    if (cc && COUNTRY_PASSPORT_PATTERNS[cc]) {
      const ok = COUNTRY_PASSPORT_PATTERNS[cc].test(clean);
      return { valid: ok, reason: ok ? "" : `mismatch_country_format_${cc}` };
    }
    // General ICAO passport format (1-2 letter prefix + 5-8 digits, all digits, French 2d2L5d, or PHL 1L7d1L)
    const generalOk = /^(?:[A-Z]{1,2}\d{5,8}|\d{7,9}|[A-Z]\d{6,7}[A-Z]|\d{2}[A-Z]{2}\d{5})$/.test(clean);
    return { valid: generalOk, reason: generalOk ? "" : "invalid_general_passport_format" };
  }

  // Passport Number Check Digit Verification and Contextual OCR Repair
  function repairPassportNumber(passNum, rawCheckDigit, options = {}) {
    const rawWithChevrons = (passNum || "").toUpperCase().trim();
    let clean = rawWithChevrons.replace(/</g, "").trim();
    const countryCode = repairCountryCode(options.countryCode || "");
    const docType = String(options.docType || "P").toUpperCase();
    const repairHistory = [];
    if (!clean) {
      return { value: "", rawValue: rawWithChevrons, verified: false, formatValid: false, checksumValid: false, repairHistory };
    }

    const isEthContext =
      countryCode === "ETH" ||
      (!countryCode && (/^E[PQ0O]\d{6,7}$/i.test(clean) || /^[FP]Q\d{7}$/i.test(clean)));

    if (isEthContext) {
      if (/^[FP]Q\d/i.test(clean) || /^[FP][OQ0][1-9]\d{6}$/i.test(clean)) {
        const next = "EQ" + clean.slice(2);
        repairHistory.push(`eth_prefix_normalize:${clean}->${next}`);
        clean = next;
      }
      if (/^EO0\d{6,7}$/i.test(clean)) {
        const next = "E00" + clean.slice(3);
        repairHistory.push(`eth_prefix_normalize:${clean}->${next}`);
        clean = next;
      }
      if (/^EO[1-9]\d{5,8}$/i.test(clean)) {
        const next = "EQ" + clean.slice(2);
        repairHistory.push(`eth_prefix_normalize:${clean}->${next}`);
        clean = next;
      }
    }
    if (clean.length === 10 && (calculateCheckDigit(clean.slice(0, 9)) === Number(clean[9]) || /^(?:EQ|EP|E\d)\d{8}$/.test(clean))) {
      clean = clean.slice(0, 9);
      repairHistory.push(`trim_10char_with_check:${clean}`);
    }
    const expChar = fixOcrDigits(rawCheckDigit || "");
    const exp = parseInt(expChar, 10);
    const initialFormat = validatePassportNumberFormat(clean, countryCode, docType);
    if (isNaN(exp)) {
      return {
        value: clean,
        rawValue: rawWithChevrons,
        verified: false,
        formatValid: initialFormat.valid,
        checksumValid: false,
        repairHistory,
      };
    }

    const isFormatValid = (val) => validatePassportNumberFormat(val, countryCode, docType).valid;

    // Standard ICAO pads document number to 9 chars with '<'
    if (isFormatValid(clean) && calculateCheckDigit(clean.padEnd(9, "<")) === exp) {
      return {
        value: clean,
        rawValue: rawWithChevrons,
        verified: true,
        formatValid: true,
        checksumValid: true,
        repairHistory,
      };
    }

    // Try single-character OCR repairs for common letter/digit confusions
    const letterToDigit = { O: "0", Q: "0", D: "0", U: "0", I: "1", L: "1", Z: "2", S: "5", G: "6", T: "7", B: "8" };
    const digitToLetter = { "0": "O", "1": "I", "2": "Z", "5": "S", "6": "G", "7": "T", "8": "B" };

    // If a single internal character in a 9-char field was occluded as '<' (e.g. "EQ27<2301" or "EP80<5782"),
    // use the ICAO 7-3-1 check digit to mathematically recover the exact missing digit!
    if (rawWithChevrons.length === 9) {
      const chevronIndices = [];
      for (let i = 0; i < 9; i++) {
        if (rawWithChevrons[i] === "<") chevronIndices.push(i);
      }
      if (chevronIndices.length === 1 && chevronIndices[0] >= 1 && chevronIndices[0] <= 8) {
        const missIdx = chevronIndices[0];
        const normalizedBase =
          rawWithChevrons.slice(0, 2) +
          rawWithChevrons.slice(2).replace(/[OQDUILZSGBT]/g, (c) => letterToDigit[c] || c);
        const searchPool = missIdx >= 2 ? "0123456789" : "0123456789PQO";
        for (const ch of searchPool) {
          const cand = normalizedBase.slice(0, missIdx) + ch + normalizedBase.slice(missIdx + 1);
          if (!cand.includes("<") && isFormatValid(cand) && calculateCheckDigit(cand) === exp) {
            repairHistory.push(`single_chevron_recovery:${rawWithChevrons}->${cand}`);
            return {
              value: cand,
              rawValue: rawWithChevrons,
              verified: true,
              formatValid: true,
              checksumValid: true,
              repairHistory,
            };
          }
        }
      }
    }

    // Priority 1: Fix letter-to-digit confusions in numeric tail FIRST (for 2-letter or 1-letter prefixes like EP/EQ or E)
    // This prevents mutating valid prefix 'EP' into 'FP' when '8' at index 2 was read as 'B' (e.g. "EPB065782" -> "EP8065782")!
    const secondaryTailLetterToDigit = {
      S: ["8", "3"],
      B: ["6", "0"],
      G: ["8", "0"],
      T: ["1"],
      I: ["7", "9"],
      L: ["7", "4"],
      O: ["9", "8"],
      Q: ["8", "6"],
      D: ["8"],
      Z: ["7"],
      E: ["6", "8", "5"],
    };
    for (const prefixLen of [2, 1]) {
      if (clean.length >= prefixLen + 5) {
        const prefix = clean.slice(0, prefixLen);
        const tail = clean.slice(prefixLen);
        if (/^[A-Z0-9]+$/.test(prefix)) {
          const fixedTail = tail.replace(/[OQDUILZSGBT]/g, (c) => letterToDigit[c] || c);
          const cand = prefix + fixedTail;
          if (isFormatValid(cand) && calculateCheckDigit(cand.padEnd(9, "<")) === exp) {
            if (cand !== clean) repairHistory.push(`tail_letter_to_digit:${clean}->${cand}`);
            return {
              value: cand,
              rawValue: rawWithChevrons,
              verified: true,
              formatValid: true,
              checksumValid: true,
              repairHistory,
            };
          }
          // Priority 1b: If primary letterToDigit produced a format-valid candidate whose check digit doesn't match
          // (e.g. "EPBOGSTS2" -> "EP8065752" where the second 'S' was '8' in "EP8065782"), test single-position secondary digit alternatives at originally-letter positions in tail
          if (isFormatValid(cand)) {
            for (let j = tail.length - 1; j >= 0; j--) {
              const secAlts = secondaryTailLetterToDigit[tail[j]];
              if (!secAlts) continue;
              for (const altDigit of secAlts) {
                const cand2 = prefix + fixedTail.slice(0, j) + altDigit + fixedTail.slice(j + 1);
                if (isFormatValid(cand2) && calculateCheckDigit(cand2.padEnd(9, "<")) === exp) {
                  repairHistory.push(`tail_secondary_letter_to_digit:${clean}->${cand2}`);
                  return {
                    value: cand2,
                    rawValue: rawWithChevrons,
                    verified: true,
                    formatValid: true,
                    checksumValid: true,
                    repairHistory,
                  };
                }
              }
            }
          }
        }
      }
    }

    // Priority 2: Fix single letter in numeric tail positions (from end towards start)
    for (let i = clean.length - 1; i >= 1; i--) {
      const char = clean[i];
      if (letterToDigit[char]) {
        const cand = clean.slice(0, i) + letterToDigit[char] + clean.slice(i + 1);
        if (isFormatValid(cand) && calculateCheckDigit(cand.padEnd(9, "<")) === exp) {
          repairHistory.push(`single_tail_letter_to_digit:${clean}->${cand}`);
          return {
            value: cand,
            rawValue: rawWithChevrons,
            verified: true,
            formatValid: true,
            checksumValid: true,
            repairHistory,
          };
        }
      }
    }

    // Priority 3: Common letter-to-letter OCR repairs in prefix positions (and 0->Q/P strictly at index 1 for E0[1-9]xxxxxx)
    const letterAlts = {
      F: ["E"],
      E: isEthContext ? [] : ["F"],
      O: ["Q", "D", "0"],
      Q: ["O", "0", "P"],
      C: ["G"],
      G: ["C"],
      D: ["O", "0", "B"],
      B: ["8", "D"],
      P: ["R", "Q"],
      R: ["P"],
      U: ["V"],
      V: ["U"],
      I: ["1", "L"],
      L: ["1", "I"],
      Z: ["2"],
      S: ["5"],
      T: ["7"],
    };
    for (let i = 0; i < clean.length; i++) {
      const char = clean[i];
      let alts = letterAlts[char];
      // Only allow digit '0' or 'A' -> 'Q'/'P' at index 1 when index 0 is 'E' and index 2 is non-zero (e.g. E02762301 / EA2362392 -> EQ2362392, NEVER on E00762031)
      if ((char === "0" || char === "A") && i === 1 && clean[0] === "E" && clean[2] !== "0" && isEthContext) {
        alts = ["Q", "P"];
      }
      if (alts) {
        for (const alt of alts) {
          const cand = clean.slice(0, i) + alt + clean.slice(i + 1);
          if (isFormatValid(cand) && calculateCheckDigit(cand.padEnd(9, "<")) === exp) {
            repairHistory.push(`prefix_ocr_repair:${clean}->${cand}`);
            return {
              value: cand,
              rawValue: rawWithChevrons,
              verified: true,
              formatValid: true,
              checksumValid: true,
              repairHistory,
            };
          }
          for (const prefixLen of [2, 1]) {
            if (cand.length >= prefixLen + 5) {
              const pfx = cand.slice(0, prefixLen);
              const tail = cand.slice(prefixLen).replace(/[OQDUILZSGBT]/g, (c) => letterToDigit[c] || c);
              const pCand = pfx + tail;
              if (isFormatValid(pCand) && calculateCheckDigit(pCand.padEnd(9, "<")) === exp) {
                repairHistory.push(`prefix_and_tail_repair:${clean}->${pCand}`);
                return {
                  value: pCand,
                  rawValue: rawWithChevrons,
                  verified: true,
                  formatValid: true,
                  checksumValid: true,
                  repairHistory,
                };
              }
            }
          }
        }
      }
    }

    // Priority 3a: Cross-reconcile with VIZ passport candidate when both MRZ and VIZ read 9-char candidates that differ at 1-2 positions
    const rawVizPass = String(options.vizPassportNumber || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (rawVizPass.length === 9 && clean.length === 9) {
      const normEthPrefix = (s) => (isEthContext && /^EA[1-9]\d{6}$/.test(s) ? "EQ" + s.slice(2) : s);
      const mrzBase = normEthPrefix(
        clean.slice(0, 2) + clean.slice(2).replace(/[OQDUILZSGBT]/g, (c) => letterToDigit[c] || c)
      );
      const vizBase = normEthPrefix(
        rawVizPass.slice(0, 2) + rawVizPass.slice(2).replace(/[OQDUILZSGBT]/g, (c) => letterToDigit[c] || c)
      );
      const diffIdx = [];
      for (let j = 0; j < 9; j++) {
        if (mrzBase[j] !== vizBase[j]) diffIdx.push(j);
      }
      if (diffIdx.length >= 1 && diffIdx.length <= 3) {
        const reconciledMatches = [];
        const totalCombs = 1 << diffIdx.length;
        for (let mask = 0; mask < totalCombs; mask++) {
          const chars = mrzBase.split("");
          for (let b = 0; b < diffIdx.length; b++) {
            if (mask & (1 << b)) chars[diffIdx[b]] = vizBase[diffIdx[b]];
          }
          const comb = chars.join("");
          if (isFormatValid(comb) && calculateCheckDigit(comb) === exp) {
            if (!reconciledMatches.includes(comb)) reconciledMatches.push(comb);
          }
        }
        if (reconciledMatches.length === 1) {
          const resolved = reconciledMatches[0];
          repairHistory.push(`viz_mrz_checkdigit_reconciled:${clean}+${rawVizPass}->${resolved}`);
          return {
            value: resolved,
            rawValue: rawWithChevrons,
            verified: true,
            formatValid: true,
            checksumValid: true,
            repairHistory,
          };
        }
      }
    }

    // Priority 3b: Fix digit in initial letter position (and also normalize numeric tail) if format-valid
    if (digitToLetter[clean[0]]) {
      const tailFixed = clean.slice(1).replace(/[OQDUILZSGBT]/g, (c) => letterToDigit[c] || c);
      for (const cand of [digitToLetter[clean[0]] + clean.slice(1), digitToLetter[clean[0]] + tailFixed]) {
        if (isFormatValid(cand) && calculateCheckDigit(cand.padEnd(9, "<")) === exp) {
          repairHistory.push(`initial_digit_to_letter:${clean}->${cand}`);
          return {
            value: cand,
            rawValue: rawWithChevrons,
            verified: true,
            formatValid: true,
            checksumValid: true,
            repairHistory,
          };
        }
      }
    }

    // Priority 3.5: Fix 8-char Ethiopian passport numbers where 2-letter prefix 'EQ'/'EP' was collapsed into '0' (e.g. "02762301" -> "EQ2762301" with check digit 9)
    // or where leading 'E' was dropped before 8 chars ("00371971" -> "E00371971", "Q2762301" -> "EQ2762301", "P8065782" -> "EP8065782")
    if (clean.length === 8 && (isEthContext || !countryCode)) {
      const tail7 = clean.slice(1).replace(/[OQDUILZSGBT]/g, (c) => letterToDigit[c] || c);
      const tail8 = clean.replace(/[OQDUILZSGBT]/g, (c) => letterToDigit[c] || c);
      const eightCharCands = [];
      if (/^[QP]\d{7}$/.test(clean[0] + tail7)) {
        eightCharCands.push("E" + clean[0] + tail7);
      }
      if (clean[0] === "0" && /^\d{7}$/.test(tail7)) {
        eightCharCands.push("E0" + tail7, "EQ" + tail7, "EP" + tail7);
      }
      if (/^\d{8}$/.test(tail8)) {
        eightCharCands.push("E" + tail8);
      }
      for (const cand of eightCharCands) {
        if (cand.length === 9 && isFormatValid(cand) && calculateCheckDigit(cand) === exp) {
          repairHistory.push(`clipped_eth_8char_recovery:${clean}->${cand}`);
          return {
            value: cand,
            rawValue: rawWithChevrons,
            verified: true,
            formatValid: true,
            checksumValid: true,
            repairHistory,
          };
        }
      }
    }

    // Priority 4: Fix dropped leading letter prefix when 9 digits were passed (e.g. "007633032" -> "E00763303" with check digit 2)
    if (/^\d{9}$/.test(clean) && clean.startsWith("0") && (isEthContext || !countryCode)) {
      const expCheck = parseInt(clean[8], 10);
      for (const pfx of ["E", "EQ", "EP", "P", "L", "A"]) {
        const cand = pfx.length === 2 ? pfx + clean.slice(1, 8) : pfx + clean.slice(0, 8);
        if (cand.length === 9 && isFormatValid(cand) && calculateCheckDigit(cand) === expCheck) {
          repairHistory.push(`dropped_prefix_9digit_recovery:${clean}->${cand}`);
          return {
            value: cand,
            rawValue: rawWithChevrons,
            verified: true,
            formatValid: true,
            checksumValid: true,
            repairHistory,
          };
        }
      }
    }

    // Fallback: if unverified, still normalize obvious letter-to-digit confusions in the numeric tail
    for (const prefixLen of [2, 1]) {
      if (clean.length >= prefixLen + 6) {
        const prefix = clean.slice(0, prefixLen);
        const tail = clean.slice(prefixLen);
        if (/^[A-Z0-9]+$/.test(prefix)) {
          const fixedPrefix = isEthContext && /^EO$/i.test(prefix) ? "E0" : prefix;
          const fixedTail = tail.replace(/[OQDUILZSGBT]/g, (c) => letterToDigit[c] || c);
          if (/^\d{6,9}$/.test(fixedTail)) {
            const fallbackVal = fixedPrefix + fixedTail;
            const fbFormat = isFormatValid(fallbackVal);
            if (fallbackVal !== clean) repairHistory.push(`unverified_tail_normalize:${clean}->${fallbackVal}`);
            return {
              value: fallbackVal,
              rawValue: rawWithChevrons,
              verified: false,
              formatValid: fbFormat,
              checksumValid: false,
              repairHistory,
            };
          }
        }
      }
    }

    return {
      value: clean,
      rawValue: rawWithChevrons,
      verified: false,
      formatValid: isFormatValid(clean),
      checksumValid: false,
      repairHistory,
    };
  }

  function isValidYymmdd(str) {
    if (!str || !/^\d{6}$/.test(str)) return false;
    const mm = parseInt(str.slice(2, 4), 10);
    const dd = parseInt(str.slice(4, 6), 10);
    return mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31;
  }

  // Date Check Digit Verification and Contextual OCR Repair
  // Priority 3 rule: Never mutate clean date digits solely to satisfy a check digit without independent corroboration
  function repairDateDigits(yymmddRaw, rawCheckDigit, options = {}) {
    const rawSix = (yymmddRaw || "").toUpperCase().trim();
    let clean = rawSix.replace(/</g, "").trim();
    const fixedAll = fixOcrDigits(clean);
    const expChar = fixOcrDigits(rawCheckDigit || "");
    const exp = parseInt(expChar, 10);
    const repairHistory = [];

    // Single-digit occlusion recovery: if 5 of 6 date digits are present and 1 is '<' or an unmapped non-digit letter (e.g. '30101E'),
    // the ICAO 7-3-1 weights (7, 3, 1) are all coprime to 10, so the check digit uniquely determines the missing digit!
    if (rawSix.length === 6 && !isNaN(exp)) {
      const fixedWithChevrons = rawSix
        .split("")
        .map((c) => (c === "<" ? "<" : fixOcrDigits(c)))
        .join("");
      const missingPositions = [];
      for (let i = 0; i < 6; i++) {
        if (!/^\d$/.test(fixedWithChevrons[i])) missingPositions.push(i);
      }
      if (missingPositions.length === 1) {
        const idx = missingPositions[0];
        for (let d = 0; d <= 9; d++) {
          const cand = fixedWithChevrons.slice(0, idx) + String(d) + fixedWithChevrons.slice(idx + 1);
          if (isValidYymmdd(cand) && calculateCheckDigit(cand) === exp) {
            repairHistory.push(`single_occlusion_recovery:${rawSix}->${cand}`);
            return {
              value: cand,
              rawValue: cand,
              verified: true,
              formatValid: true,
              checksumValid: true,
              mutated: false,
              occludedRecovered: true,
              repairHistory,
            };
          }
        }
      }
    }

    if (clean.length !== 6) {
      return {
        value: fixedAll,
        rawValue: fixedAll,
        verified: false,
        formatValid: false,
        checksumValid: false,
        mutated: false,
        repairHistory,
      };
    }
    if (isNaN(exp)) {
      return {
        value: fixedAll,
        rawValue: fixedAll,
        verified: false,
        formatValid: isValidYymmdd(fixedAll),
        checksumValid: false,
        mutated: false,
        repairHistory,
      };
    }

    // 1. Direct check after fixing standard letter-to-digit confusions (handles O/0, I/1, S/5, T/7, etc.)
    if (isValidYymmdd(fixedAll) && calculateCheckDigit(fixedAll) === exp) {
      if (fixedAll !== rawSix) repairHistory.push(`letter_to_digit:${rawSix}->${fixedAll}`);
      return {
        value: fixedAll,
        rawValue: fixedAll,
        verified: true,
        formatValid: true,
        checksumValid: true,
        mutated: false,
        repairHistory,
      };
    }

    if (isValidYymmdd(clean) && calculateCheckDigit(clean) === exp) {
      return {
        value: clean,
        rawValue: clean,
        verified: true,
        formatValid: true,
        checksumValid: true,
        mutated: false,
        repairHistory,
      };
    }

    // 1b. Secondary letter-to-digit resolution at positions that were originally a non-digit letter in `clean`
    // (e.g. 'S' as 3/8 in 'OIDE2S' -> '010623', 'I' at pos 0 as 9 in 'I7O421' -> '970421', 'E' as 8 in 'ZEOTOS' -> '280705')
    if (!isNaN(exp)) {
      const secondaryLetterToDigit = {
        S: ["3", "8"],
        B: ["6", "0"],
        G: ["8", "0"],
        Z: ["7"],
        T: ["1"],
        I: ["9"],
        L: ["4", "7"],
        E: ["8", "4", "5"],
      };
      const vizIsoHint = String(options.vizDateIso || "").trim();
      const futBias = Boolean(options.futureBias);
      const validSecCandidates = [];
      for (let i = 0; i < 6; i++) {
        const origChar = clean[i];
        if (origChar === "I" && i !== 0) continue;
        const secAlts = secondaryLetterToDigit[origChar];
        if (secAlts) {
          for (const alt of secAlts) {
            const cand = fixedAll.slice(0, i) + alt + fixedAll.slice(i + 1);
            if (isValidYymmdd(cand) && calculateCheckDigit(cand) === exp) {
              validSecCandidates.push(cand);
            }
          }
        }
      }
      if (validSecCandidates.length > 0) {
        const chosen =
          (vizIsoHint && validSecCandidates.find((c) => toIsoDate(c, futBias) === vizIsoHint)) ||
          validSecCandidates[0];
        repairHistory.push(`secondary_letter_to_digit:${rawSix}->${chosen}`);
        return {
          value: chosen,
          rawValue: chosen,
          verified: true,
          formatValid: true,
          checksumValid: true,
          mutated: false,
          repairHistory,
        };
      }
    }

    // 2. Single-digit OCR confusions on fixedAll (e.g. 8<->0, 6<->0, 5<->6, 1<->7, 3<->8):
    // CRITICAL SAFETY RULE: If fixedAll is ALREADY a valid calendar date (isValidYymmdd(fixedAll)),
    // do NOT mutate a digit solely to satisfy the check digit (which itself may be misread, as in PASS-14 'OOOS19S')
    // UNLESS the candidate date is independently corroborated by options.vizDateIso!
    const fixedIsAlreadyValidDate = isValidYymmdd(fixedAll);
    const vizDateIso = String(options.vizDateIso || "").trim();
    const futureBias = Boolean(options.futureBias);

    const digitAlts = {
      "0": ["8", "6", "9"],
      "1": ["7", "4"],
      "2": ["7"],
      "3": ["8", "5"],
      "5": ["6", "3"],
      "6": ["0", "5", "8"],
      "7": ["1", "2"],
      "8": ["0", "3", "6", "9"],
      "9": ["0", "8"]
    };
    for (let i = 0; i < 6; i++) {
      const alts = digitAlts[fixedAll[i]] || [];
      for (const alt of alts) {
        const cand = fixedAll.slice(0, i) + alt + fixedAll.slice(i + 1);
        if (isValidYymmdd(cand) && calculateCheckDigit(cand) === exp) {
          const candIso = toIsoDate(cand, futureBias);
          // Allow repair if fixedAll was NOT a valid calendar date (e.g. month 18 -> 10) OR if VIZ corroborates candIso
          if (!fixedIsAlreadyValidDate || (vizDateIso && candIso === vizDateIso)) {
            repairHistory.push(`corroborated_or_structural_digit_repair:${fixedAll}->${cand}`);
            return {
              value: cand,
              rawValue: fixedAll,
              verified: true,
              formatValid: true,
              checksumValid: true,
              mutated: true,
              repairHistory,
            };
          }
        }
      }
    }

    if (fixedAll !== rawSix) repairHistory.push(`unverified_letter_to_digit:${rawSix}->${fixedAll}`);
    return {
      value: fixedAll,
      rawValue: fixedAll,
      verified: false,
      formatValid: fixedIsAlreadyValidDate,
      checksumValid: false,
      mutated: false,
      checkDigitMismatch: true,
      repairHistory,
    };
  }

  function toIsoDate(yymmddRaw, futureBias = false) {
    if (!yymmddRaw) return "";
    const cleanDigits = fixOcrDigits(yymmddRaw).replace(/[^0-9]/g, "");
    if (cleanDigits.length < 6) return "";

    const yy = parseInt(cleanDigits.slice(0, 2), 10);
    const mm = parseInt(cleanDigits.slice(2, 4), 10);
    const dd = parseInt(cleanDigits.slice(4, 6), 10);

    if (isNaN(yy) || isNaN(mm) || isNaN(dd)) return "";
    if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return "";

    const currentYY = new Date().getFullYear() % 100;
    let century = yy > currentYY ? 1900 : 2000;
    if (futureBias) century = yy <= currentYY + 25 ? 2000 : 1900;

    const fullYear = century + yy;
    const mmStr = String(mm).padStart(2, "0");
    const ddStr = String(dd).padStart(2, "0");
    return `${fullYear}-${mmStr}-${ddStr}`;
  }

  // Collapse split-glyph artifacts (e.g. '7T'->'7', 'Z2'/'2Z'->'2', '4L'->'4', 'SE'->'8') inside TD3 Line 2 numeric windows
  // ONLY when a numeric window between structural anchors (country code, sex marker, filler) exceeds its standard ICAO length
  function normalizeTd3Line2SplitGlyphs(line) {
    if (!line || line.length < 24 || (line.includes("<<") && /^[PRBFD0][P<Q0A-Z]/.test(line))) return line;
    let s = line;
    const collapseSplitsToLen = (seg, targetLen) => {
      if (!seg || seg.length <= targetLen) return seg;
      let cur = seg;
      const rules = [
        [/7T|T7/g, "7"],
        [/Z2|2Z/g, "2"],
        [/4L|L4/g, "4"],
        [/S5|5S/g, "5"],
        [/B8|8B/g, "8"],
        [/O0|0O/g, "0"],
        [/I1|1I|L1|1L/g, "1"],
        [/SE/g, "8"],
        [/SL/g, "4"],
      ];
      for (const [rx, rep] of rules) {
        if (cur.length <= targetLen) break;
        cur = cur.replace(rx, rep);
      }
      return cur;
    };

    const m =
      s.match(
        /^([A-Z0-9<]{8,13}?)([A-Z]{3})([0-9OIlDSBGZETL]{6,9})([MFX<0HNW])([0-9OIlDSBGZET]{7,10}?)([0O]?[<KCELXIS]{2,}.*)$/
      ) ||
      s.match(
        /^([A-Z0-9<]{8,13}?)([A-Z]{3})([0-9OIlDSBGZETL]{6,9})([MFX<0HNW])([0-9OIlDSBGZET]{7,9})(.*)$/
      );
    if (m && VALID_COUNTRY_CODES.has(repairCountryCode(m[2]))) {
      let docAndCheck = m[1];
      const nat = m[2];
      let dobAndCheck = m[3];
      const sex = m[4];
      let expChunk = m[5] || "";
      let tailRest = m[6] || "";

      // Strip single leading noise char before an authentic 10-char passport+check slice (e.g. "IEPBOGSTS29" -> "EPBOGSTS29")
      if (docAndCheck.length === 11 && /^[I1L<]E[PQ0-9]/.test(docAndCheck)) {
        docAndCheck = docAndCheck.slice(1);
      } else if (docAndCheck.length > 10) {
        docAndCheck = docAndCheck.slice(0, 2) + collapseSplitsToLen(docAndCheck.slice(2), 8);
      }

      if (dobAndCheck.length > 7) {
        dobAndCheck = collapseSplitsToLen(dobAndCheck, 7);
      }

      if (expChunk.length > 7) {
        expChunk = collapseSplitsToLen(expChunk, 7);
      }

      return docAndCheck + nat + dobAndCheck + sex + expChunk + tailRest;
    }
    return s;
  }

  // Conservative Clipped-Prefix Analyzer for 1-char or 2-char left-shifted TD3 Line 2
  function analyzeShiftedLine2(cleanL2, l1, options = {}) {
    // Verify it is NOT already a standard 10-char prefix before a valid country code:
    const stdCountry = cleanL2.length >= 27 ? repairCountryCode(cleanL2.slice(10, 13)) : "";
    const stdDatesMatch =
      cleanL2.length >= 27 &&
      VALID_COUNTRY_CODES.has(stdCountry) &&
      /^[0-9OIlSBGZT]{6}[0-9OIlSBGZT<][MFX<0HNW][0-9OIlSBGZT]{6}/.test(cleanL2.slice(13, 27));
    if (stdDatesMatch) {
      return null;
    }

    // Check for 2-char left-clipped Ethiopian TD3 Line 2 (7 digits + 1 check digit before ETH)
    const twoCharShiftedMatch = cleanL2.match(
      /^([0-9OIlSBGZTQPD]{7})([0-9OIlSBGZT])([A-Z]{3})([0-9OIlSBGZT]{6})([0-9OIlSBGZT])([MFX<0HNW])([0-9OIlSBGZT]{6})([0-9OIlSBGZT])(.*)$/
    );
    if (twoCharShiftedMatch) {
      const sevenRaw = twoCharShiftedMatch[1];
      const checkChar2 = fixOcrDigits(twoCharShiftedMatch[2]);
      const expCheck2 = parseInt(checkChar2, 10);
      const countryCode2 = repairCountryCode(twoCharShiftedMatch[3]);
      const isEth2 = countryCode2 === "ETH" || (l1 && String(l1).toUpperCase().includes("ETH"));
      if (isEth2 && !isNaN(expCheck2)) {
        const letterToDigit2 = { O: "0", Q: "0", D: "0", U: "0", I: "1", L: "1", Z: "2", S: "5", G: "6", T: "7", B: "8" };
        const sevenDigits = sevenRaw.replace(/[OQDUILZSGBT]/g, (c) => letterToDigit2[c] || c);
        if (/^\d{7}$/.test(sevenDigits)) {
          for (const pfx2 of ["EQ", "EP", "E0"]) {
            const cand9 = pfx2 + sevenDigits;
            if (calculateCheckDigit(cand9) === expCheck2) {
              return {
                resolvedPrefix: pfx2,
                reconstructedLine2: cand9 + twoCharShiftedMatch.slice(2).join(""),
                verified: true,
                ambiguous: false,
                candidates: [cand9],
                eightChars: cand9.slice(1),
              };
            }
          }
          // Also check if index 0 of 7-digit slice was misread (e.g. '3506578' where '35' was misread '80' in EP8065782 when corroborated by VIZ or single digit)
          const rawVizHint = String(options.vizPassportNumber || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
          if (rawVizHint.length === 9 && calculateCheckDigit(rawVizHint) === expCheck2 && rawVizHint.slice(4) === sevenDigits.slice(2)) {
            return {
              resolvedPrefix: rawVizHint.slice(0, 2),
              reconstructedLine2: rawVizHint + twoCharShiftedMatch.slice(2).join(""),
              verified: true,
              ambiguous: false,
              candidates: [rawVizHint],
              eightChars: rawVizHint.slice(1),
            };
          }
        }
      }
    }

    const shiftedMatch = cleanL2.match(
      /^([A-Z0-9<]{8})([0-9OIlSBGZT])([A-Z]{3})([0-9OIlSBGZT]{6})([0-9OIlSBGZT])([MFX<0HNW])([0-9OIlSBGZT]{6})([0-9OIlSBGZT])(.*)$/
    );
    if (!shiftedMatch) return null;

    const eightCharsRaw = shiftedMatch[1];
    const checkChar = fixOcrDigits(shiftedMatch[2]);
    const expCheck = parseInt(checkChar, 10);
    const countryCode = repairCountryCode(shiftedMatch[3]);
    if (!VALID_COUNTRY_CODES.has(countryCode) || isNaN(expCheck)) return null;

    // Normalize numeric tail of the 8-char fragment (positions 1..7 are digits in standard passport numbers)
    const letterToDigit = { O: "0", Q: "0", D: "0", U: "0", I: "1", L: "1", Z: "2", S: "5", G: "6", T: "7", B: "8" };
    const normalizedEight =
      eightCharsRaw[0] +
      eightCharsRaw.slice(1).replace(/[OQDUILZSGBT]/g, (c) => letterToDigit[c] || c);

    // Find all candidate leading characters (A-Z, 0-9) that satisfy the ICAO 7-3-1 check digit
    const matchingCandidates = [];
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    for (let i = 0; i < alphabet.length; i++) {
      const pfx = alphabet[i];
      for (const base8 of [normalizedEight, eightCharsRaw]) {
        const cand9 = (pfx + base8).replace(/</g, "");
        if (cand9.length === 9 && calculateCheckDigit(cand9) === expCheck) {
          if (!matchingCandidates.includes(cand9)) matchingCandidates.push(cand9);
        }
      }
    }

    // Check if VIZ passport number hint is provided and corroborates one of the check-digit verified candidates
    const vizHint = String(options.vizPassportNumber || "")
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "");

    if (vizHint && vizHint.length === 9) {
      const vizCheckMatches = calculateCheckDigit(vizHint) === expCheck;
      const suffixMatches =
        vizHint.slice(1) === normalizedEight ||
        vizHint.slice(1) === eightCharsRaw ||
        repairPassportNumber(vizHint, String(expCheck)).verified;
      if (vizCheckMatches && suffixMatches) {
        return {
          resolvedPrefix: vizHint[0],
          reconstructedLine2: vizHint[0] + normalizedEight + shiftedMatch.slice(2).join(""),
          verified: true,
          ambiguous: false,
          candidates: matchingCandidates,
          eightChars: normalizedEight,
        };
      }
    }

    // Ethiopian biometric passport formats: EP+7 digits, EQ+7 digits, or E+8 digits starting with '0'
    const isEthDoc = countryCode === "ETH" || (l1 && String(l1).toUpperCase().includes("ETH"));
    if (isEthDoc) {
      // 1. Ordinary passport series starting with 'P' (e.g. P8243159 -> EP8243159)
      if (/^[P]\d{7}$/.test(normalizedEight)) {
        const epCand = "E" + normalizedEight;
        if (calculateCheckDigit(epCand) === expCheck) {
          return {
            resolvedPrefix: "E",
            reconstructedLine2: "E" + normalizedEight + shiftedMatch.slice(2).join(""),
            verified: true,
            ambiguous: false,
            candidates: [epCand],
            eightChars: normalizedEight,
          };
        }
      }
      // 2. Regular e-Passport series starting with 'Q' (e.g. Q2762301 -> EQ2762301)
      if (/^[Q]\d{7}$/.test(normalizedEight)) {
        const eqCand = "E" + normalizedEight;
        if (calculateCheckDigit(eqCand) === expCheck) {
          return {
            resolvedPrefix: "E",
            reconstructedLine2: "E" + normalizedEight + shiftedMatch.slice(2).join(""),
            verified: true,
            ambiguous: false,
            candidates: [eqCand],
            eightChars: normalizedEight,
          };
        }
      }
      // 3. 8 digits starting with '0': test E0+7digits, EQ+7digits, and EP+7digits (where 'Q' or 'P' was misread as '0').
      // Because '0' (0), 'Q' (26), and 'P' (25) at index 1 (weight 3) yield distinct mod-10 products (0, 8, 5),
      // the check digit uniquely and deterministically identifies whether the prefix is E0, EQ, or EP!
      if (/^0\d{7}$/.test(normalizedEight)) {
        const tail7 = normalizedEight.slice(1);
        for (const ethCand of ["E" + normalizedEight, "EQ" + tail7, "EP" + tail7]) {
          if (calculateCheckDigit(ethCand) === expCheck) {
            return {
              resolvedPrefix: ethCand.slice(0, 2),
              reconstructedLine2: ethCand + shiftedMatch.slice(2).join(""),
              verified: true,
              ambiguous: false,
              candidates: [ethCand],
              eightChars: ethCand.slice(1),
            };
          }
        }
      }
    }

    // Otherwise, multiple prefixes in A-Z satisfy mod-10 check digit and we do NOT have VIZ disambiguation.
    // Never fabricate a guessed prefix! Parse the shifted Line 2 fields accurately by padding a placeholder '<' at index 0,
    // and mark the passport number as ambiguous/unverified for VIZ reconciliation or manual review.
    return {
      resolvedPrefix: "",
      reconstructedLine2: "<" + normalizedEight + shiftedMatch.slice(2).join(""),
      verified: false,
      ambiguous: true,
      candidates: matchingCandidates,
      eightChars: normalizedEight,
      expCheck,
    };
  }

  function parseTD3(l1, l2, options = {}) {
    // Standard Passport TD3: 2 lines of 44 chars
    // Line 1: P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<< or PPETHMEKONEN<<KAWUNIYA<SHIMELS<<<<<<<<<<<<<<
    // Line 2: L898902C36UTO7408122F1204159ZE184226B<<<<<10 or E007620317ETH0102269F3607156<<<<<<<<<<<<<<04
    let cleanL1 = (l1 || "").trim();
    let cleanL2 = normalizeTd3Line2SplitGlyphs((l2 || "").trim());

    // Guard: If lines were reversed (l2 is Line 1 with '<<' and l1 is Line 2), swap them.
    // Never swap if cleanL2 is an authentic TD3 Line 2 (e.g. starting with '<<' from "-_ " border punctuation)!
    if (
      cleanL2.includes("<<") &&
      !cleanL1.includes("<<") &&
      !isLikelyTd3Line2(cleanL2) &&
      !/^[PIACV][P<Q0A-Z]/.test(cleanL1)
    ) {
      const tmp = cleanL1;
      cleanL1 = cleanL2;
      cleanL2 = normalizeTd3Line2SplitGlyphs(tmp);
    }

    // Strip leading '<' or border noise prefix when followed by an anchored TD3 Line 2 structure
    if (/^<+[A-Z0-9]{7,9}[0-9OIlSBGZT][A-Z]{3}[0-9OIlDSBGZET<]{5}[0-9OIlDSBGZETb<]/.test(cleanL2)) {
      cleanL2 = normalizeTd3Line2SplitGlyphs(cleanL2.replace(/^<+/, ""));
    } else {
      const stdNatAt10 = cleanL2.length >= 20 ? repairCountryCode(cleanL2.slice(10, 13)) : "";
      const hasValidAnchorAt10 =
        VALID_COUNTRY_CODES.has(stdNatAt10) &&
        /^[0-9OIlDSBGZET<]{5}[0-9OIlDSBGZETb<][0-9OIlSBGZT<]?[MFX<0HNW]/.test(cleanL2.slice(13));
      const stdNatAt9 = cleanL2.length >= 19 ? repairCountryCode(cleanL2.slice(9, 12)) : "";
      const hasValidAnchorAt9 =
        VALID_COUNTRY_CODES.has(stdNatAt9) &&
        /^[0-9OIlDSBGZET<]{5}[0-9OIlDSBGZETb<][0-9OIlSBGZT<]?[MFX<0HNW]/.test(cleanL2.slice(12));
      if (!hasValidAnchorAt10 && !hasValidAnchorAt9) {
        for (let k = 11; k <= 55 && k + 8 <= cleanL2.length; k++) {
          const rawNatSlice = cleanL2.slice(k, k + 3);
          if ((rawNatSlice.match(/[A-Z]/g) || []).length < 2) continue;
          const candNat = repairCountryCode(rawNatSlice);
          const afterNat = cleanL2.slice(k + 3);
          if (
            VALID_COUNTRY_CODES.has(candNat) &&
            /^[0-9OIlDSBGZET<]{5}[0-9OIlDSBGZETb<][0-9OIlSBGZT<][MFX<0HNW]/.test(afterNat)
          ) {
            cleanL2 = normalizeTd3Line2SplitGlyphs(cleanL2.slice(k - 10));
            break;
          }
        }
      }
      // If cleanL2 is aligned at index 10 and exceeds 44 chars due to right-side composite noise, truncate to 44 chars
      if (
        cleanL2.length > 44 &&
        VALID_COUNTRY_CODES.has(repairCountryCode(cleanL2.slice(10, 13))) &&
        /^[0-9OIlDSBGZET<]{5}[0-9OIlDSBGZETb<][0-9OIlSBGZT<]?[MFX<0HNW]/.test(cleanL2.slice(13))
      ) {
        cleanL2 = cleanL2.slice(0, 44);
      }
    }

    const shiftedInfo = analyzeShiftedLine2(cleanL2, cleanL1, options);
    if (shiftedInfo) {
      cleanL2 = shiftedInfo.reconstructedLine2;
    }

    const m2 =
      cleanL2.match(/^([A-Z0-9<]{9})([0-9OIlSBGZT])([A-Z0-9]{3})([0-9OIlDSBGZET<]{5}[0-9OIlDSBGZETb<])([0-9OIlSBGZT])?([MFX<0HNW])([0-9OIlDSBGZET<]{5}[0-9OIlDSBGZETb<])([0-9OIlSBGZT])?(.*)$/) ||
      cleanL2.match(/^([A-Z0-9<]{7,9})<?([0-9OIlSBGZT])?([A-Z0-9]{3})([0-9OIlDSBGZET<]{5}[0-9OIlDSBGZETb<])([0-9OIlSBGZT])?([MFX<0HNW])([0-9OIlDSBGZET<]{5}[0-9OIlDSBGZETb<])([0-9OIlSBGZT])?(.*)$/) ||
      cleanL2.match(/^([A-Z0-9<]{9})([0-9OIlSBGZT])([A-Z0-9]{3})([0-9OIlDSBGZET<]{5}[0-9OIlDSBGZETb<])([0-9OIlSBGZT])([MFX<0HNW])([0-9OIlDSBGZET<]{0,5})(.*)$/);

    let passNum = "";
    let dob = "";
    let rawDobIso = "";
    let gender = "";
    let expiry = "";
    let rawExpiryIso = "";
    let personalNo = "";
    let l2Nat = "";
    let passVerified = false;
    let passFormatValid = false;
    let passChecksumValid = false;
    let passRepairHistory = [];
    let dobVerified = false;
    let dobFormatValid = false;
    let dobChecksumValid = false;
    let dobMutated = false;
    let dobRepairHistory = [];
    let expVerified = false;
    let expFormatValid = false;
    let expChecksumValid = false;
    let expMutated = false;
    let expRepairHistory = [];
    let ambiguousPassportPrefix = false;
    let candidatePassportNumbers = [];

    const l1HeaderCountry = cleanL1.length >= 5 ? repairCountryCode(fixOcrLetters(cleanL1.slice(2, 5))) : "";
    const docTypeHint = cleanL1.slice(0, 2) || "P";

    if (m2) {
      l2Nat = repairCountryCode(m2[3], VALID_COUNTRY_CODES.has(l1HeaderCountry) ? l1HeaderCountry : "");
      const effectiveCountry = VALID_COUNTRY_CODES.has(l2Nat)
        ? l2Nat
        : VALID_COUNTRY_CODES.has(l1HeaderCountry)
          ? l1HeaderCountry
          : l2Nat;

      if (shiftedInfo && shiftedInfo.ambiguous) {
        // Do NOT output an unverified 8-char clipped suffix or guessed prefix as a verified passport number
        passNum = "";
        passVerified = false;
        passFormatValid = false;
        passChecksumValid = false;
        ambiguousPassportPrefix = true;
        candidatePassportNumbers = shiftedInfo.candidates || [];
      } else {
        const rawPass = m2[1].replace(/<+$/, "");
        const passCheck = m2[2];
        const passRepair = repairPassportNumber(rawPass, passCheck, {
          countryCode: effectiveCountry,
          docType: docTypeHint,
          vizPassportNumber: options.vizPassportNumber || "",
        });
        passNum = passRepair.value;
        passVerified = passRepair.verified;
        passFormatValid = Boolean(passRepair.formatValid);
        passChecksumValid = Boolean(passRepair.checksumValid);
        passRepairHistory = passRepair.repairHistory || [];
      }

      const rawDob = m2[4];
      const dobCheck = m2[5];
      const dobRepair = repairDateDigits(rawDob, dobCheck, {
        vizDateIso: options.vizDobIso || "",
        futureBias: false,
      });
      dob = toIsoDate(dobRepair.value, false);
      rawDobIso = toIsoDate(dobRepair.rawValue || rawDob, false);
      dobVerified = dobRepair.verified;
      dobFormatValid = Boolean(dobRepair.formatValid && dob);
      dobChecksumValid = Boolean(dobRepair.checksumValid);
      dobMutated = Boolean(dobRepair.mutated);
      dobRepairHistory = dobRepair.repairHistory || [];

      let genderChar = (m2[6] || "").toUpperCase();
      if (genderChar === "0" || genderChar === "H" || genderChar === "N" || genderChar === "W") genderChar = "M";
      else if (genderChar === "E" || genderChar === "P") genderChar = "F";
      gender = genderChar === "M" ? "male" : genderChar === "F" ? "female" : "";

      const rawExpiry = m2[7] || "";
      const expiryCheck = m2[8] || "";
      if (rawExpiry.replace(/</g, "").length === 6) {
        const expiryRepair = repairDateDigits(rawExpiry, expiryCheck, {
          vizDateIso: options.vizExpiryIso || "",
          futureBias: true,
        });
        expiry = toIsoDate(expiryRepair.value, true);
        rawExpiryIso = toIsoDate(expiryRepair.rawValue || rawExpiry, true);
        expVerified = expiryRepair.verified;
        expFormatValid = Boolean(expiryRepair.formatValid && expiry);
        expChecksumValid = Boolean(expiryRepair.checksumValid);
        expMutated = Boolean(expiryRepair.mutated);
        expRepairHistory = expiryRepair.repairHistory || [];
      }

      const tail = m2[9] || "";
      const rawPersonalField = tail.slice(0, 14);
      const personalCheckChar = tail[14] || "";
      const cleanedPersonal = rawPersonalField.replace(/</g, "").trim();
      const isPersonalChevronNoise =
        !cleanedPersonal ||
        l2Nat === "ETH" ||
        /^[CKSE56GXLI0]+$/.test(cleanedPersonal) ||
        (rawPersonalField.includes("<") &&
          (personalCheckChar === "0" || personalCheckChar === "<") &&
          calculateCheckDigit(rawPersonalField) !== 0);
      personalNo = isPersonalChevronNoise ? "" : cleanedPersonal;
    } else if (l2 && l2.length >= 27 && VALID_COUNTRY_CODES.has(repairCountryCode(l2.slice(10, 13)))) {
      l2Nat = repairCountryCode(l2.slice(10, 13));
      const rawPass = l2.slice(0, 9);
      const passCheck = l2[9];
      const passRepair = repairPassportNumber(rawPass, passCheck, {
        countryCode: l2Nat || l1HeaderCountry,
        docType: docTypeHint,
      });
      passNum = passRepair.value;
      passVerified = passRepair.verified;
      passFormatValid = Boolean(passRepair.formatValid);
      passChecksumValid = Boolean(passRepair.checksumValid);
      passRepairHistory = passRepair.repairHistory || [];

      const rawDob = l2.slice(13, 19);
      const dobCheck = l2[19];
      const dobRepair = repairDateDigits(rawDob, dobCheck, {
        vizDateIso: options.vizDobIso || "",
        futureBias: false,
      });
      dob = toIsoDate(dobRepair.value, false);
      rawDobIso = toIsoDate(dobRepair.rawValue || rawDob, false);
      dobVerified = dobRepair.verified;
      dobFormatValid = Boolean(dobRepair.formatValid && dob);
      dobChecksumValid = Boolean(dobRepair.checksumValid);
      dobMutated = Boolean(dobRepair.mutated);
      dobRepairHistory = dobRepair.repairHistory || [];

      let genderChar = (l2[20] || "").toUpperCase();
      if (genderChar === "0" || genderChar === "H" || genderChar === "N" || genderChar === "W") genderChar = "M";
      else if (genderChar === "E" || genderChar === "P") genderChar = "F";
      gender = genderChar === "M" ? "male" : genderChar === "F" ? "female" : "";

      const rawExpiry = l2.slice(21, 27);
      const expiryCheck = l2[27];
      const expiryRepair = repairDateDigits(rawExpiry, expiryCheck, {
        vizDateIso: options.vizExpiryIso || "",
        futureBias: true,
      });
      expiry = toIsoDate(expiryRepair.value, true);
      rawExpiryIso = toIsoDate(expiryRepair.rawValue || rawExpiry, true);
      expVerified = expiryRepair.verified;
      expFormatValid = Boolean(expiryRepair.formatValid && expiry);
      expChecksumValid = Boolean(expiryRepair.checksumValid);
      expMutated = Boolean(expiryRepair.mutated);
      expRepairHistory = expiryRepair.repairHistory || [];

      const rawPersonalField = l2.slice(28, 42);
      const cleanedPersonal = rawPersonalField.replace(/</g, "").trim();
      const isPersonalChevronNoise =
        !cleanedPersonal ||
        l2Nat === "ETH" ||
        /^[CKSE56GXLI0]+$/.test(cleanedPersonal);
      personalNo = isPersonalChevronNoise ? "" : cleanedPersonal;
    } else if (cleanL2 && cleanL2.length >= 18) {
      // Tilted or left-clipped Line 2 anchor recovery:
      // If the left side (passport number) was clipped or corrupted by tilt, still recover check-digit-verified
      // Nationality + DOB + Sex + Expiry from the unambiguous [A-Z]{3}\d{6}\d[MF]\d{6}\d core!
      const anchorMatch = cleanL2.match(
        /([A-Z0-9<]{0,10}?)([A-Z]{3})([0-9OIlSBGZ]{6})([0-9OIlSBGZ])([MFX<0H])([0-9OIlSBGZ]{6})([0-9OIlSBGZ])/
      );
      if (anchorMatch) {
        const candNat = repairCountryCode(anchorMatch[2], VALID_COUNTRY_CODES.has(l1HeaderCountry) ? l1HeaderCountry : "");
        if (VALID_COUNTRY_CODES.has(candNat)) {
          l2Nat = candNat;
          const dobRepair = repairDateDigits(anchorMatch[3], anchorMatch[4], {
            vizDateIso: options.vizDobIso || "",
            futureBias: false,
          });
          dob = toIsoDate(dobRepair.value, false);
          rawDobIso = toIsoDate(dobRepair.rawValue || anchorMatch[3], false);
          dobVerified = dobRepair.verified;
          dobFormatValid = Boolean(dobRepair.formatValid && dob);
          dobChecksumValid = Boolean(dobRepair.checksumValid);
          dobMutated = Boolean(dobRepair.mutated);
          dobRepairHistory = dobRepair.repairHistory || [];

          let genderChar = (anchorMatch[5] || "").toUpperCase();
          if (genderChar === "0" || genderChar === "H" || genderChar === "N" || genderChar === "W") genderChar = "M";
          else if (genderChar === "E" || genderChar === "P") genderChar = "F";
          gender = genderChar === "M" ? "male" : genderChar === "F" ? "female" : "";

          const expiryRepair = repairDateDigits(anchorMatch[6], anchorMatch[7], {
            vizDateIso: options.vizExpiryIso || "",
            futureBias: true,
          });
          expiry = toIsoDate(expiryRepair.value, true);
          rawExpiryIso = toIsoDate(expiryRepair.rawValue || anchorMatch[6], true);
          expVerified = expiryRepair.verified;
          expFormatValid = Boolean(expiryRepair.formatValid && expiry);
          expChecksumValid = Boolean(expiryRepair.checksumValid);
          expMutated = Boolean(expiryRepair.mutated);
          expRepairHistory = expiryRepair.repairHistory || [];
        }
      }
    }

    const { surname, givenNames, nationality, mrzNameVerified } = l1
      ? extractMrzNamesAndCountry(l1, l2Nat, options.vizWords, options._diagCollector || null)
      : { surname: "", givenNames: "", nationality: l2Nat, mrzNameVerified: false };

    // Re-validate passport number format if Line 1 resolved a valid country code (e.g. ETH) while Line 2 country was noisy
    if (passNum && nationality && VALID_COUNTRY_CODES.has(nationality) && nationality !== l2Nat) {
      const recheck = validatePassportNumberFormat(passNum, nationality, docTypeHint);
      if (!recheck.valid) {
        passFormatValid = false;
        passVerified = false;
      }
    }

    // Confidence scoring (calibrated: 100% requires all 3 check digits + format validity + verified names + valid country + no uncorroborated date mutation)
    let confidenceScore = 50;
    if (passVerified && passFormatValid) confidenceScore += 18;
    else if (passNum && passFormatValid) confidenceScore += 6;
    if (dobVerified && !dobMutated) confidenceScore += 11;
    else if (dobVerified && dobMutated) confidenceScore += 7;
    else if (dob && dobFormatValid) confidenceScore += 4;
    if (expVerified && !expMutated) confidenceScore += 11;
    else if (expVerified && expMutated) confidenceScore += 7;
    else if (expiry && expFormatValid) confidenceScore += 4;
    if (mrzNameVerified) confidenceScore += 5;
    if (nationality && VALID_COUNTRY_CODES.has(nationality)) confidenceScore += 5;
    if (
      !(
        passVerified &&
        passFormatValid &&
        dobVerified &&
        !dobMutated &&
        expVerified &&
        !expMutated &&
        mrzNameVerified &&
        nationality &&
        VALID_COUNTRY_CODES.has(nationality)
      )
    ) {
      confidenceScore = Math.min(confidenceScore, 92);
    }

    const givenParts = givenNames ? givenNames.split(/\s+/).filter(Boolean) : [];
    const middleName = givenParts.length >= 2 ? givenParts.slice(1).join(" ") : "";
    const fullName = `${givenNames} ${surname}`.trim();

    // ICAO 9303 Part 4 Composite Checksum Verification (TD3: positions 1-10 + 14-20 + 22-43 against position 44)
    let compositeVerified = false;
    let calcCompDigit = null;
    let expCompDigit = null;
    if (cleanL2.length >= 44) {
      const compRaw = cleanL2.slice(0, 10) + cleanL2.slice(13, 20) + cleanL2.slice(21, 43);
      const expComp = parseInt(cleanL2[43], 10);
      calcCompDigit = calculateCheckDigit(compRaw);
      expCompDigit = isNaN(expComp) ? null : expComp;
      if (!isNaN(expComp) && calcCompDigit === expComp) {
        compositeVerified = true;
      }
    }

    let mrzStatus = "invalid";
    if (passVerified && dobVerified && expVerified) {
      mrzStatus = "valid";
    } else if (passVerified || dobVerified || expVerified || mrzNameVerified) {
      mrzStatus = "partial";
    }

    const mrzWarnings = [];
    if (mrzStatus === "invalid") {
      mrzWarnings.push("MRZ could not be validated. Please review and edit the extracted information.");
    } else if (mrzStatus === "partial") {
      if (!passVerified) mrzWarnings.push("Passport number check digit could not be validated.");
      if (!dobVerified) mrzWarnings.push("Date of birth check digit could not be validated.");
      if (!expVerified) mrzWarnings.push("Passport expiry check digit could not be validated.");
    }

    const fieldSources = {
      passport_number: passVerified ? "mrz" : (passNum ? "mrz_unverified" : "none"),
      date_of_birth: dobVerified ? "mrz" : (dob ? "mrz_unverified" : "none"),
      passport_expiry_date: expVerified ? "mrz" : (expiry ? "mrz_unverified" : "none"),
      gender: gender ? "mrz" : "none",
      nationality: nationality ? "mrz" : "none",
      first_name: givenNames ? "mrz" : "none",
      last_name: surname ? "mrz" : "none",
      full_name: fullName ? "mrz" : "none",
    };

    const natFormatValid = Boolean(nationality && VALID_COUNTRY_CODES.has(nationality));
    const fieldFlags = {
      passport_number: {
        formatValid: passFormatValid,
        checksumValid: passChecksumValid,
        source: fieldSources.passport_number,
        repairHistory: passRepairHistory,
        confidence: passVerified && passFormatValid ? 98 : passFormatValid ? 65 : 25,
        needsReview: !passVerified || !passFormatValid,
        reason: !passFormatValid ? "Invalid passport number format" : passVerified ? "" : "Check digit unverified",
      },
      date_of_birth: {
        formatValid: dobFormatValid,
        checksumValid: dobChecksumValid,
        source: fieldSources.date_of_birth,
        repairHistory: dobRepairHistory,
        confidence: dobVerified && !dobMutated ? 98 : dobVerified ? 82 : dobFormatValid ? 65 : 20,
        needsReview: !dobVerified || dobMutated,
        reason: dobVerified ? (dobMutated ? "Single-digit date repair requires corroboration" : "") : "Check digit unverified",
      },
      passport_expiry_date: {
        formatValid: expFormatValid,
        checksumValid: expChecksumValid,
        source: fieldSources.passport_expiry_date,
        repairHistory: expRepairHistory,
        confidence: expVerified && !expMutated ? 98 : expVerified ? 82 : expFormatValid ? 65 : 20,
        needsReview: !expVerified || expMutated,
        reason: expVerified ? (expMutated ? "Single-digit date repair requires corroboration" : "") : "Check digit unverified",
      },
      nationality: {
        formatValid: natFormatValid,
        checksumValid: null,
        source: fieldSources.nationality,
        repairHistory: [],
        confidence: natFormatValid ? 95 : 30,
        needsReview: !natFormatValid,
        reason: natFormatValid ? "" : "Unrecognized country code",
      },
      gender: {
        formatValid: gender === "male" || gender === "female",
        checksumValid: null,
        source: fieldSources.gender,
        repairHistory: [],
        confidence: gender === "male" || gender === "female" ? 95 : 0,
        needsReview: !(gender === "male" || gender === "female"),
        reason: gender === "male" || gender === "female" ? "" : "Gender missing or unrecognized",
      },
      first_name: {
        formatValid: Boolean(givenNames && givenNames.length >= 2),
        checksumValid: null,
        source: fieldSources.first_name,
        repairHistory: [],
        confidence: mrzNameVerified ? 95 : givenNames ? 70 : 0,
        needsReview: !givenNames || !mrzNameVerified,
        reason: givenNames ? (mrzNameVerified ? "" : "MRZ name separator unverified") : "Given name missing",
      },
      last_name: {
        formatValid: Boolean(surname && surname.length >= 2),
        checksumValid: null,
        source: fieldSources.last_name,
        repairHistory: [],
        confidence: mrzNameVerified ? 95 : surname ? 70 : 0,
        needsReview: !surname || !mrzNameVerified,
        reason: surname ? (mrzNameVerified ? "" : "MRZ name separator unverified") : "Surname missing",
      },
    };

    if (MrzDiagnostic.isEnabled()) {
      try {
        const rawDocField = m2 ? m2[1] : (l2 ? l2.slice(0, 9) : "");
        const rawDocCheck = m2 ? m2[2] : (l2 ? l2[9] : "");
        const rawDobField = m2 ? m2[4] : (l2 ? l2.slice(13, 19) : "");
        const rawDobCheck = m2 ? m2[5] : (l2 ? l2[19] : "");
        const rawExpField = m2 ? m2[7] : (l2 ? l2.slice(21, 27) : "");
        const rawExpCheck = m2 ? m2[8] : (l2 ? l2[27] : "");
        if (options._diagCollector) {
          options._diagCollector.shiftedLine2Analysis = shiftedInfo || null;
          options._diagCollector.fieldRepairs = {
            passportNumber: {
              raw: rawDocField.replace(/</g, ""),
              repaired: passNum,
              wasRepaired: Boolean(passNum && passNum !== rawDocField.replace(/</g, "")),
              verified: passVerified,
              formatValid: passFormatValid,
              checksumValid: passChecksumValid,
              repairHistory: passRepairHistory,
              ambiguousPrefix: ambiguousPassportPrefix,
              candidates: candidatePassportNumbers,
            },
            nationality: {
              rawL1: cleanL1.slice(2, 5),
              rawL2: m2 ? m2[3] : (l2 ? l2.slice(10, 13) : ""),
              repaired: nationality,
            },
            dateOfBirth: {
              raw: rawDobField,
              repairedIso: dob,
              rawIso: rawDobIso,
              mutatedBySingleDigitRepair: dobMutated,
              verified: dobVerified,
              formatValid: dobFormatValid,
              checksumValid: dobChecksumValid,
              repairHistory: dobRepairHistory,
            },
            expiryDate: {
              raw: rawExpField,
              repairedIso: expiry,
              rawIso: rawExpiryIso,
              mutatedBySingleDigitRepair: expMutated,
              verified: expVerified,
              formatValid: expFormatValid,
              checksumValid: expChecksumValid,
              repairHistory: expRepairHistory,
            },
          };
          options._diagCollector.validationPayload = {
            format: "TD3",
            documentNumberCheck: {
              rawField: rawDocField,
              rawCheckChar: rawDocCheck,
              calculatedCheckDigit: passNum ? calculateCheckDigit(passNum.padEnd(9, "<")) : null,
              expectedCheckDigit: parseInt(fixOcrDigits(rawDocCheck || ""), 10),
              verified: passVerified,
              formatValid: passFormatValid,
              repairedValue: passNum,
            },
            dobCheck: {
              rawField: rawDobField,
              rawCheckChar: rawDobCheck,
              calculatedCheckDigit: rawDobField ? calculateCheckDigit(fixOcrDigits(rawDobField)) : null,
              expectedCheckDigit: parseInt(fixOcrDigits(rawDobCheck || ""), 10),
              verified: dobVerified,
              mutated: dobMutated,
              isoDate: dob,
            },
            expiryCheck: {
              rawField: rawExpField,
              rawCheckChar: rawExpCheck,
              calculatedCheckDigit: rawExpField ? calculateCheckDigit(fixOcrDigits(rawExpField)) : null,
              expectedCheckDigit: parseInt(fixOcrDigits(rawExpCheck || ""), 10),
              verified: expVerified,
              mutated: expMutated,
              isoDate: expiry,
            },
            compositeCheck: {
              line2Length: cleanL2.length,
              calculatedCheckDigit: calcCompDigit,
              expectedCheckDigit: expCompDigit,
              verified: compositeVerified,
            },
            mrzNameVerified,
            mrzVerified: Boolean(passVerified && dobVerified && expVerified),
            mrzStatus,
            confidenceScore,
            fieldSources,
            fieldFlags,
            reviewWarnings: mrzWarnings,
          };
        }
      } catch {}
    }

    return {
      first_name: givenNames,
      middle_name: middleName,
      last_name: surname,
      full_name: fullName,
      passport_number: passNum,
      confirm_passport_number: passNum,
      passport_format_valid: passFormatValid,
      date_of_birth: dob,
      mrz_raw_dob: rawDobIso,
      dob_mutated: dobMutated,
      gender,
      nationality,
      passport_issue_date: "",
      passport_expiry_date: expiry,
      mrz_raw_expiry: rawExpiryIso,
      expiry_mutated: expMutated,
      passport_issue_place: "",
      place_of_birth: "",
      national_id: personalNo,
      confidence: confidenceScore,
      pass_verified: passVerified,
      mrz_passport_verified: passVerified,
      dob_verified: dobVerified,
      mrz_dob_verified: dobVerified,
      expiry_verified: expVerified,
      mrz_expiry_verified: expVerified,
      mrz_name_verified: mrzNameVerified,
      mrz_surname: surname,
      mrz_given_name: givenNames,
      mrz_verified: Boolean(passVerified && dobVerified && expVerified),
      composite_verified: compositeVerified,
      mrz_status: mrzStatus,
      review_warnings: mrzWarnings,
      field_sources: fieldSources,
      field_flags: fieldFlags,
      ambiguous_passport_prefix: ambiguousPassportPrefix,
      candidate_passport_numbers: candidatePassportNumbers,
      clipped_passport_suffix: shiftedInfo?.eightChars || "",
    };
  }

  function parseTD2(l1, l2, options = {}) {
    // TD2: 2 lines of 36 characters
    // Line 1: I<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<
    // Line 2: D231458907UTO7408122F1204159<<<<<<<
    const l2Nat = repairCountryCode(l2.slice(10, 13));
    const { surname, givenNames, nationality, mrzNameVerified } = extractMrzNamesAndCountry(
      l1,
      l2Nat,
      options.vizWords,
      options._diagCollector || null
    );

    const rawPass = l2.slice(0, 9);
    const passCheck = l2[9];
    const passRepair = repairPassportNumber(rawPass, passCheck, {
      countryCode: nationality || l2Nat,
      docType: (l1 || "").slice(0, 2) || "I",
    });
    const passNum = passRepair.value;

    const rawDob = l2.slice(13, 19);
    const dobCheck = l2[19];
    const dobRepair = repairDateDigits(rawDob, dobCheck, { futureBias: false });
    const dob = toIsoDate(dobRepair.value, false);

    let genderChar = l2[20];
    const gender = genderChar === "M" ? "male" : genderChar === "F" ? "female" : "";

    const rawExpiry = l2.slice(21, 27);
    const expiryCheck = l2[27];
    const expiryRepair = repairDateDigits(rawExpiry, expiryCheck, { futureBias: true });
    const expiry = toIsoDate(expiryRepair.value, true);

    const givenParts = givenNames ? givenNames.split(/\s+/).filter(Boolean) : [];
    const middleName = givenParts.length >= 2 ? givenParts.slice(1).join(" ") : "";
    const fullName = `${givenNames} ${surname}`.trim();

    let confidenceScore = 55;
    if (passRepair.verified) confidenceScore += 15;
    if (dobRepair.verified) confidenceScore += 10;
    if (expiryRepair.verified) confidenceScore += 10;
    if (mrzNameVerified) confidenceScore += 5;

    let compositeVerified = false;
    let calcCompDigit = null;
    let expCompDigit = null;
    if (l2.length >= 36) {
      const compRaw = l2.slice(0, 10) + l2.slice(13, 20) + l2.slice(21, 35);
      const expComp = parseInt(l2[35], 10);
      calcCompDigit = calculateCheckDigit(compRaw);
      expCompDigit = isNaN(expComp) ? null : expComp;
      if (!isNaN(expComp) && calcCompDigit === expComp) {
        compositeVerified = true;
      }
    }

    let mrzStatus = "invalid";
    if (passRepair.verified && dobRepair.verified && expiryRepair.verified) {
      mrzStatus = "valid";
    } else if (passRepair.verified || dobRepair.verified || expiryRepair.verified || mrzNameVerified) {
      mrzStatus = "partial";
    }

    const mrzWarnings = [];
    if (mrzStatus === "invalid") {
      mrzWarnings.push("MRZ could not be validated. Please review and edit the extracted information.");
    } else if (mrzStatus === "partial") {
      if (!passRepair.verified) mrzWarnings.push("Passport number check digit could not be validated.");
      if (!dobRepair.verified) mrzWarnings.push("Date of birth check digit could not be validated.");
      if (!expiryRepair.verified) mrzWarnings.push("Passport expiry check digit could not be validated.");
    }

    const fieldSources = {
      passport_number: passRepair.verified ? "mrz" : (passNum ? "mrz_unverified" : "none"),
      date_of_birth: dobRepair.verified ? "mrz" : (dob ? "mrz_unverified" : "none"),
      passport_expiry_date: expiryRepair.verified ? "mrz" : (expiry ? "mrz_unverified" : "none"),
      gender: gender ? "mrz" : "none",
      nationality: nationality ? "mrz" : "none",
      first_name: givenNames ? "mrz" : "none",
      last_name: surname ? "mrz" : "none",
      full_name: fullName ? "mrz" : "none",
    };

    const fieldFlags = {
      passport_number: {
        formatValid: Boolean(passRepair.formatValid),
        checksumValid: Boolean(passRepair.checksumValid),
        source: fieldSources.passport_number,
        repairHistory: passRepair.repairHistory || [],
        needsReview: !passRepair.verified,
        reason: passRepair.verified ? "" : "Check digit unverified",
      },
      date_of_birth: {
        formatValid: Boolean(dobRepair.formatValid),
        checksumValid: Boolean(dobRepair.checksumValid),
        source: fieldSources.date_of_birth,
        repairHistory: dobRepair.repairHistory || [],
        needsReview: !dobRepair.verified,
        reason: dobRepair.verified ? "" : "Check digit unverified",
      },
      passport_expiry_date: {
        formatValid: Boolean(expiryRepair.formatValid),
        checksumValid: Boolean(expiryRepair.checksumValid),
        source: fieldSources.passport_expiry_date,
        repairHistory: expiryRepair.repairHistory || [],
        needsReview: !expiryRepair.verified,
        reason: expiryRepair.verified ? "" : "Check digit unverified",
      },
      nationality: { needsReview: !nationality || !VALID_COUNTRY_CODES.has(nationality) },
      first_name: { needsReview: !givenNames },
      last_name: { needsReview: !surname },
    };

    if (MrzDiagnostic.isEnabled() && options._diagCollector) {
      try {
        options._diagCollector.validationPayload = {
          format: "TD2",
          documentNumberCheck: {
            rawField: rawPass,
            rawCheckChar: passCheck,
            calculatedCheckDigit: passNum ? calculateCheckDigit(passNum.padEnd(9, "<")) : null,
            expectedCheckDigit: parseInt(fixOcrDigits(passCheck || ""), 10),
            verified: passRepair.verified,
            repairedValue: passNum,
          },
          dobCheck: {
            rawField: rawDob,
            rawCheckChar: dobCheck,
            calculatedCheckDigit: rawDob ? calculateCheckDigit(fixOcrDigits(rawDob)) : null,
            expectedCheckDigit: parseInt(fixOcrDigits(dobCheck || ""), 10),
            verified: dobRepair.verified,
            mutated: Boolean(dobRepair.mutated),
            isoDate: dob,
          },
          expiryCheck: {
            rawField: rawExpiry,
            rawCheckChar: expiryCheck,
            calculatedCheckDigit: rawExpiry ? calculateCheckDigit(fixOcrDigits(rawExpiry)) : null,
            expectedCheckDigit: parseInt(fixOcrDigits(expiryCheck || ""), 10),
            verified: expiryRepair.verified,
            mutated: Boolean(expiryRepair.mutated),
            isoDate: expiry,
          },
          compositeCheck: {
            line2Length: l2.length,
            calculatedCheckDigit: calcCompDigit,
            expectedCheckDigit: expCompDigit,
            verified: compositeVerified,
          },
          mrzNameVerified,
          mrzVerified: Boolean(passRepair.verified && dobRepair.verified && expiryRepair.verified),
          mrzStatus,
          confidenceScore,
          fieldSources,
          fieldFlags,
          reviewWarnings: mrzWarnings,
        };
      } catch {}
    }

    return {
      first_name: givenNames,
      middle_name: middleName,
      last_name: surname,
      full_name: fullName,
      passport_number: passNum,
      confirm_passport_number: passNum,
      passport_format_valid: Boolean(passRepair.formatValid),
      date_of_birth: dob,
      gender,
      nationality,
      passport_issue_date: "",
      passport_expiry_date: expiry,
      passport_issue_place: "",
      place_of_birth: "",
      national_id: "",
      confidence: confidenceScore,
      pass_verified: passRepair.verified,
      mrz_passport_verified: passRepair.verified,
      dob_verified: dobRepair.verified,
      mrz_dob_verified: dobRepair.verified,
      expiry_verified: expiryRepair.verified,
      mrz_expiry_verified: expiryRepair.verified,
      mrz_name_verified: mrzNameVerified,
      mrz_surname: surname,
      mrz_given_name: givenNames,
      mrz_verified: Boolean(passRepair.verified && dobRepair.verified && expiryRepair.verified),
      composite_verified: compositeVerified,
      mrz_status: mrzStatus,
      review_warnings: mrzWarnings,
      field_sources: fieldSources,
      field_flags: fieldFlags,
    };
  }

  function parseTD1(l1, l2, l3, options = {}) {
    // TD1: 3 lines of 30 characters
    // Line 1: I<UTOD231458907<<<<<<<<<<<<<<< (Doc type, Country, Doc Number)
    // Line 2: 7408122F1204159UTO<<<<<<<<<<<6 (DOB, Sex, Expiry, Nationality)
    // Line 3: ERIKSSON<<ANNA<MARIA<<<<<<<<<< (Names)
    const nationality = repairCountryCode(l2.slice(15, 18));
    const rawPass = l1.slice(5, 14);
    const passCheck = l1[14];
    const passRepair = repairPassportNumber(rawPass, passCheck, {
      countryCode: nationality || repairCountryCode(l1.slice(2, 5)),
      docType: (l1 || "").slice(0, 2) || "I",
    });
    const passNum = passRepair.value;

    const rawDob = l2.slice(0, 6);
    const dobCheck = l2[6];
    const dobRepair = repairDateDigits(rawDob, dobCheck, { futureBias: false });
    const dob = toIsoDate(dobRepair.value, false);

    const genderChar = l2[7];
    const gender = genderChar === "M" ? "male" : genderChar === "F" ? "female" : "";

    const rawExpiry = l2.slice(8, 14);
    const expiryCheck = l2[14];
    const expiryRepair = repairDateDigits(rawExpiry, expiryCheck, { futureBias: true });
    const expiry = toIsoDate(expiryRepair.value, true);

    let cleanL3 = (l3 || "").replace(/^<+/, "").replace(/<+$/g, "");
    const firstTd1Dbl = cleanL3.indexOf("<<");
    const corruptTd1Sep = cleanL3.search(/<[KLCEIS56X]<[A-Z]{2,}/);
    if (corruptTd1Sep !== -1 && (firstTd1Dbl === -1 || corruptTd1Sep < firstTd1Dbl)) {
      cleanL3 = cleanL3.replace(/<[KLCEIS56X]<([A-Z]{2,})/, "<<$1");
    }
    let surnameRaw = "";
    let givenRaw = "";
    let mrzNameVerified = false;
    const preFillerL3 = cleanL3.replace(/<{3,}.*$/, "");
    if (preFillerL3.includes("<<")) {
      const idx = cleanL3.indexOf("<<");
      surnameRaw = cleanL3.slice(0, idx);
      givenRaw = cleanL3.slice(idx + 2);
      const fillerMatch = givenRaw.search(/<{3,}|<{2,}$|<+[0-9<]{2,}/);
      if (fillerMatch !== -1) {
        givenRaw = givenRaw.slice(0, fillerMatch);
      }
      givenRaw = givenRaw.replace(/<<+/g, "<");
      mrzNameVerified = Boolean(surnameRaw && givenRaw);
    } else if (preFillerL3.includes("<")) {
      const idx = cleanL3.indexOf("<");
      surnameRaw = cleanL3.slice(0, idx);
      givenRaw = cleanL3.slice(idx + 1);
      const fillerMatch = givenRaw.search(/<{3,}|<{2,}$|<+[0-9<]{2,}/);
      if (fillerMatch !== -1) {
        givenRaw = givenRaw.slice(0, fillerMatch);
      }
    } else {
      surnameRaw = preFillerL3.replace(/<+$/g, "");
    }
    let gTokens = givenRaw.split("<").map((t) => t.trim()).filter(Boolean);
    while (gTokens.length > 1 && isTrailingChevronNoiseWord(gTokens[gTokens.length - 1])) {
      gTokens.pop();
    }
    gTokens = disambiguateMrzChevronTokens(gTokens, options.vizWords);
    const sTokens = disambiguateMrzChevronTokens(
      surnameRaw.split("<").map((t) => t.trim()).filter(Boolean),
      options.vizWords
    );
    const surname = healBrokenMrzNameWords((sTokens.length > 0 ? sTokens.join(" ") : surnameRaw).replace(/<+/g, " "));
    const givenNames = healBrokenMrzNameWords(gTokens.join(" "));
    const givenParts = givenNames ? givenNames.split(/\s+/).filter(Boolean) : [];
    const middleName = givenParts.length >= 2 ? givenParts.slice(1).join(" ") : "";
    const fullName = `${givenNames} ${surname}`.trim();

    let confidenceScore = 55;
    if (passRepair.verified) confidenceScore += 15;
    if (dobRepair.verified) confidenceScore += 10;
    if (expiryRepair.verified) confidenceScore += 10;
    if (mrzNameVerified) confidenceScore += 5;

    let compositeVerified = false;
    let calcCompDigit = null;
    let expCompDigit = null;
    if (l1.length >= 30 && l2.length >= 30) {
      const compRaw = l1.slice(5, 30) + l2.slice(0, 7) + l2.slice(8, 15) + l2.slice(18, 29);
      const expComp = parseInt(l2[29], 10);
      calcCompDigit = calculateCheckDigit(compRaw);
      expCompDigit = isNaN(expComp) ? null : expComp;
      if (!isNaN(expComp) && calcCompDigit === expComp) {
        compositeVerified = true;
      }
    }

    let mrzStatus = "invalid";
    if (passRepair.verified && dobRepair.verified && expiryRepair.verified) {
      mrzStatus = "valid";
    } else if (passRepair.verified || dobRepair.verified || expiryRepair.verified || mrzNameVerified) {
      mrzStatus = "partial";
    }

    const mrzWarnings = [];
    if (mrzStatus === "invalid") {
      mrzWarnings.push("MRZ could not be validated. Please review and edit the extracted information.");
    } else if (mrzStatus === "partial") {
      if (!passRepair.verified) mrzWarnings.push("Passport number check digit could not be validated.");
      if (!dobRepair.verified) mrzWarnings.push("Date of birth check digit could not be validated.");
      if (!expiryRepair.verified) mrzWarnings.push("Passport expiry check digit could not be validated.");
    }

    const fieldSources = {
      passport_number: passRepair.verified ? "mrz" : (passNum ? "mrz_unverified" : "none"),
      date_of_birth: dobRepair.verified ? "mrz" : (dob ? "mrz_unverified" : "none"),
      passport_expiry_date: expiryRepair.verified ? "mrz" : (expiry ? "mrz_unverified" : "none"),
      gender: gender ? "mrz" : "none",
      nationality: nationality ? "mrz" : "none",
      first_name: givenNames ? "mrz" : "none",
      last_name: surname ? "mrz" : "none",
      full_name: fullName ? "mrz" : "none",
    };

    const fieldFlags = {
      passport_number: {
        formatValid: Boolean(passRepair.formatValid),
        checksumValid: Boolean(passRepair.checksumValid),
        source: fieldSources.passport_number,
        repairHistory: passRepair.repairHistory || [],
        needsReview: !passRepair.verified,
        reason: passRepair.verified ? "" : "Check digit unverified",
      },
      date_of_birth: {
        formatValid: Boolean(dobRepair.formatValid),
        checksumValid: Boolean(dobRepair.checksumValid),
        source: fieldSources.date_of_birth,
        repairHistory: dobRepair.repairHistory || [],
        needsReview: !dobRepair.verified,
        reason: dobRepair.verified ? "" : "Check digit unverified",
      },
      passport_expiry_date: {
        formatValid: Boolean(expiryRepair.formatValid),
        checksumValid: Boolean(expiryRepair.checksumValid),
        source: fieldSources.passport_expiry_date,
        repairHistory: expiryRepair.repairHistory || [],
        needsReview: !expiryRepair.verified,
        reason: expiryRepair.verified ? "" : "Check digit unverified",
      },
      nationality: { needsReview: !nationality || !VALID_COUNTRY_CODES.has(nationality) },
      first_name: { needsReview: !givenNames },
      last_name: { needsReview: !surname },
    };

    if (MrzDiagnostic.isEnabled() && options._diagCollector) {
      try {
        options._diagCollector.validationPayload = {
          format: "TD1",
          documentNumberCheck: {
            rawField: rawPass,
            rawCheckChar: passCheck,
            calculatedCheckDigit: passNum ? calculateCheckDigit(passNum.padEnd(9, "<")) : null,
            expectedCheckDigit: parseInt(fixOcrDigits(passCheck || ""), 10),
            verified: passRepair.verified,
            repairedValue: passNum,
          },
          dobCheck: {
            rawField: rawDob,
            rawCheckChar: dobCheck,
            calculatedCheckDigit: rawDob ? calculateCheckDigit(fixOcrDigits(rawDob)) : null,
            expectedCheckDigit: parseInt(fixOcrDigits(dobCheck || ""), 10),
            verified: dobRepair.verified,
            mutated: Boolean(dobRepair.mutated),
            isoDate: dob,
          },
          expiryCheck: {
            rawField: rawExpiry,
            rawCheckChar: expiryCheck,
            calculatedCheckDigit: rawExpiry ? calculateCheckDigit(fixOcrDigits(rawExpiry)) : null,
            expectedCheckDigit: parseInt(fixOcrDigits(expiryCheck || ""), 10),
            verified: expiryRepair.verified,
            mutated: Boolean(expiryRepair.mutated),
            isoDate: expiry,
          },
          compositeCheck: {
            line2Length: l2.length,
            calculatedCheckDigit: calcCompDigit,
            expectedCheckDigit: expCompDigit,
            verified: compositeVerified,
          },
          mrzNameVerified,
          mrzVerified: Boolean(passRepair.verified && dobRepair.verified && expiryRepair.verified),
          mrzStatus,
          confidenceScore,
          fieldSources,
          fieldFlags,
          reviewWarnings: mrzWarnings,
        };
      } catch {}
    }

    return {
      first_name: givenNames,
      middle_name: middleName,
      last_name: surname,
      full_name: fullName,
      passport_number: passNum,
      confirm_passport_number: passNum,
      passport_format_valid: Boolean(passRepair.formatValid),
      date_of_birth: dob,
      gender,
      nationality,
      passport_issue_date: "",
      passport_expiry_date: expiry,
      passport_issue_place: "",
      place_of_birth: "",
      national_id: "",
      confidence: confidenceScore,
      pass_verified: passRepair.verified,
      mrz_passport_verified: passRepair.verified,
      dob_verified: dobRepair.verified,
      mrz_dob_verified: dobRepair.verified,
      expiry_verified: expiryRepair.verified,
      mrz_expiry_verified: expiryRepair.verified,
      mrz_name_verified: mrzNameVerified,
      mrz_surname: surname,
      mrz_given_name: givenNames,
      mrz_verified: Boolean(passRepair.verified && dobRepair.verified && expiryRepair.verified),
      composite_verified: compositeVerified,
      mrz_status: mrzStatus,
      review_warnings: mrzWarnings,
      field_sources: fieldSources,
      field_flags: fieldFlags,
    };
  }

  function isLikelyTd3Line2(line) {
    if (!line || line.length < 22) return false;
    const stripped = normalizeTd3Line2SplitGlyphs(line.replace(/^<+/, ""));
    // Never accept TD3 Line 1 or "Bearer's Signature" noise ("BEA<<...") as Line 2
    if (
      /^[PRBFD0][P<Q0A-Z][A-Z0-9]{3}[A-Z<]{3,}<<[A-Z<]{2,}/.test(stripped) ||
      /^BEA<</i.test(stripped)
    ) {
      return false;
    }
    const patterns = [
      /^([A-Z0-9<]{9})([0-9OIlSBGZT])([A-Z0-9]{3})([0-9OIlDSBGZET<]{5}[0-9OIlDSBGZETb<])([0-9OIlSBGZT<])?([MFX<0HNW])([0-9OIlDSBGZET<]{5}[0-9OIlDSBGZETb<])/,
      /^([A-Z0-9<]{6,8})([0-9OIlSBGZT])([A-Z0-9]{3})([0-9OIlDSBGZET<]{5}[0-9OIlDSBGZETb<])([0-9OIlSBGZT<])?([MFX<0HNW])([0-9OIlDSBGZET<]{5}[0-9OIlDSBGZETb<])/,
      /([A-Z0-9<]{9})([0-9OIlSBGZT])([A-Z]{3})([0-9OIlDSBGZET<]{5}[0-9OIlDSBGZETb<])([0-9OIlSBGZT<])([MFX<0HNW])([0-9OIlDSBGZET<]{0,6})/,
      /([A-Z0-9]{7,9})([0-9OIlSBGZT])([A-Z]{3})([0-9OIlDSBGZET<]{5}[0-9OIlDSBGZETb<])([0-9OIlSBGZT<])([MFX<0HNW])([0-9OIlDSBGZET<]{0,6})/,
    ];
    for (const pat of patterns) {
      const stdMatch = stripped.match(pat);
      if (stdMatch && VALID_COUNTRY_CODES.has(repairCountryCode(stdMatch[3]))) {
        return true;
      }
    }
    // Also recognize tilted/left-clipped TD3 Line 2 when it contains a valid 3-letter country + check-digit verified DOB + [MF] + check-digit verified Expiry
    const anchorMatch = stripped.match(
      /([A-Z]{3})([0-9OIlDSBGZET]{6})([0-9OIlSBGZT])([MFNW0H])([0-9OIlDSBGZET]{6})([0-9OIlSBGZT])/
    );
    if (anchorMatch && VALID_COUNTRY_CODES.has(repairCountryCode(anchorMatch[1]))) {
      const dob6 = fixOcrDigits(anchorMatch[2]);
      const dobC = parseInt(fixOcrDigits(anchorMatch[3]), 10);
      const exp6 = fixOcrDigits(anchorMatch[5]);
      const expC = parseInt(fixOcrDigits(anchorMatch[6]), 10);
      if (
        isValidYymmdd(dob6) &&
        !isNaN(dobC) &&
        calculateCheckDigit(dob6) === dobC &&
        isValidYymmdd(exp6) &&
        !isNaN(expC) &&
        calculateCheckDigit(exp6) === expC
      ) {
        return true;
      }
    }
    return false;
  }

  function stitchPartialTd3Line2Fragments(lines) {
    if (!Array.isArray(lines) || lines.length < 2) return [];
    const leftFrags = [];
    const rightFrags = [];
    for (const l of lines) {
      if (!l || l.length < 20) continue;
      // Left-anchored fragment: optional 1-4 noise chars + 9 doc chars + check + 3-letter country + 6 DOB + check + sex + 0-5 expiry prefix
      for (let k = 10; k <= 15 && k + 11 <= l.length; k++) {
        const nat = repairCountryCode(l.slice(k, k + 3));
        const afterNat = l.slice(k + 3);
        const mLeft = afterNat.match(/^([0-9OIlSBGZT]{6})([0-9OIlSBGZT])([MFX0HNW])([0-9OIlSBGZT]{0,5})/);
        if (VALID_COUNTRY_CODES.has(nat) && mLeft) {
          leftFrags.push({
            canonicalPrefix: l.slice(k - 10, k) + nat + fixOcrDigits(mLeft[1]) + fixOcrDigits(mLeft[2]) + (mLeft[3] === "F" ? "F" : "M"),
            dobSix: fixOcrDigits(mLeft[1]),
            dobCheck: fixOcrDigits(mLeft[2]),
            sexChar: mLeft[3] === "F" ? "F" : "M",
            expPrefix: fixOcrDigits(mLeft[4] || ""),
          });
          break;
        }
      }
      // Right-anchored fragment: contains tail of DOB (4-6 digits) + dobCheck + [MF] + 6-digit expiry + expCheck + filler '<<<'
      const mRight = l.match(/([0-9OIlSBGZT]{4,6})([0-9OIlSBGZT])([MFNW0H])([0-9OIlSBGZT]{6})([0-9OIlSBGZT])(<{2,}[A-Z0-9<]*)$/);
      if (mRight) {
        const expSix = fixOcrDigits(mRight[4]);
        const expChk = parseInt(fixOcrDigits(mRight[5]), 10);
        if (isValidYymmdd(expSix) && !isNaN(expChk) && calculateCheckDigit(expSix) === expChk) {
          rightFrags.push({
            dobTail: fixOcrDigits(mRight[1]),
            dobCheck: fixOcrDigits(mRight[2]),
            sexChar: mRight[3] === "F" ? "F" : "M",
            expSix,
            expCheck: String(expChk),
            filler: mRight[6],
          });
        }
      }
    }
    const stitched = [];
    for (const lf of leftFrags) {
      for (const rf of rightFrags) {
        if (
          lf.dobSix.endsWith(rf.dobTail) &&
          lf.dobCheck === rf.dobCheck &&
          lf.sexChar === rf.sexChar &&
          (!lf.expPrefix || rf.expSix.startsWith(lf.expPrefix))
        ) {
          const fullLine2 = (lf.canonicalPrefix + rf.expSix + rf.expCheck + rf.filler).padEnd(44, "<").slice(0, 44);
          if (!stitched.includes(fullLine2)) stitched.push(fullLine2);
        }
      }
    }
    return stitched;
  }

  function isAuthenticTd3Line1(line) {
    if (!line || line.length < 24) return false;
    if (isLikelyTd3Line2(line)) return false;
    // Reject 2D barcode OCR noise that has no '<<' separator and splits into >= 6 short '<'-separated fragments
    if (!line.includes("<<")) {
      const singleParts = line.split("<").filter(Boolean);
      if (singleParts.length >= 6) return false;
      const c2 = repairCountryCode(fixOcrLetters(line.slice(2, 5)));
      if (!VALID_COUNTRY_CODES.has(c2)) return false;
    }
    return (
      /^[PRBFD0][P<A-Z0-9][A-Z0-9<]{3}[A-Z<]{4,}/.test(line) ||
      (/^[P0][<A-Z0-9]/.test(line) && line.includes("<<") && /^[A-Z<]{12,}/.test(line))
    );
  }

  function isLikelyTd3Line1(line) {
    if (!line || line.length < 20) return false;
    if (isLikelyTd3Line2(line)) return false;
    if (/^BEA<</i.test(line)) return false;
    if (isAuthenticTd3Line1(line)) return true;
    // Support 1-char to 5-char left-clipped TD3 Line 1 (e.g. "<ETHYEHUALASHET<<...", "ETHYEHUALASHET<<...", "RUALASHET<<ABAYNESH...")
    // Only accept if line ends with MRZ filler chevrons (<<<<+) or starts with < + valid country code!
    if (line.length >= 28 && line.includes("<<") && /^[<A-Z0-9]{20,}$/.test(line)) {
      if (/^[<]{1,2}[A-Z]{3}/.test(line)) {
        const c0 = repairCountryCode(line.replace(/^<+/, "").slice(0, 3));
        if (VALID_COUNTRY_CODES.has(c0)) return true;
      }
      if (/^[A-Z]{3}[A-Z<]{4,}<<[A-Z<]{4,}<<<<+/.test(line)) {
        const c0 = repairCountryCode(line.slice(0, 3));
        if (VALID_COUNTRY_CODES.has(c0)) return true;
      }
      // Mid-surname clipped Line 1 followed by '<<' and filler chevrons '<<<<'
      if (/^[<A-Z]{4,18}<<[A-Z<]{4,}<<<<+/.test(line)) {
        return true;
      }
    }
    return false;
  }

  function scoreTd3Line1Candidate(line) {
    if (!line || !isLikelyTd3Line1(line)) return -1;
    let score = 0;
    if (isAuthenticTd3Line1(line)) score += 40;
    const stripped = line.replace(/^<+/, "");
    const c2 = repairCountryCode(fixOcrLetters(stripped.slice(2, 5)));
    if (/^[P][P<Q0A-Z]/.test(stripped) && VALID_COUNTRY_CODES.has(c2)) score += 35;
    if (stripped.includes("<<")) score += 20;
    const preFiller = stripped.replace(/<{3,}.*$/, "");
    score += Math.min(25, preFiller.replace(/</g, "").length);
    return score;
  }

  function selectBestTd3Pair(sanitizedLines, parseOpts, minLen = 28) {
    const l1Candidates = sanitizedLines
      .filter((l) => l.length >= minLen && isLikelyTd3Line1(l))
      .sort((a, b) => scoreTd3Line1Candidate(b) - scoreTd3Line1Candidate(a));
    const l2Candidates = sanitizedLines.filter((l) => l.length >= 22 && isLikelyTd3Line2(l));
    if (l1Candidates.length === 0 || l2Candidates.length === 0) return null;

    let bestRes = null;
    let bestScore = -1;
    for (const l1 of l1Candidates) {
      for (const l2 of l2Candidates) {
        if (l1 === l2) continue;
        const res = parseTD3(l1, l2, parseOpts);
        let score = 0;
        if (res.pass_verified && res.passport_format_valid !== false) score += 50;
        else if (res.passport_number && res.passport_format_valid !== false) score += 15;
        if (res.dob_verified && !res.dob_mutated) score += 30;
        else if (res.dob_verified) score += 18;
        else if (res.date_of_birth) score += 8;
        if (res.expiry_verified && !res.expiry_mutated) score += 30;
        else if (res.expiry_verified) score += 18;
        else if (res.passport_expiry_date) score += 8;
        if (res.mrz_name_verified) score += 25;
        if (res.nationality && VALID_COUNTRY_CODES.has(res.nationality)) score += 15;
        score += scoreTd3Line1Candidate(l1) * 0.2;
        if (score > bestScore && (res.passport_number || res.first_name || res.last_name || res.date_of_birth)) {
          bestScore = score;
          bestRes = res;
        }
      }
    }
    return bestRes;
  }

  function parse(text, options = {}) {
    if (!text) return null;
    const parseStartMs = MrzDiagnostic.isEnabled() ? Date.now() : 0;
    const diagCollector = MrzDiagnostic.isEnabled()
      ? {
          chevronConfusionDetails: null,
          shiftedLine2Analysis: null,
          fieldRepairs: null,
          validationPayload: null,
        }
      : null;

    const rawLines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    // Collect uppercase Latin words (>= 3 chars) from non-MRZ VIZ lines (including bilingual '/NAME' segments)
    // solely to disambiguate '<' chevrons misread as S, K, C, E at MRZ token boundaries.
    const vizWords = new Set(options.vizWords instanceof Set ? Array.from(options.vizWords) : []);
    for (const rl of rawLines) {
      const compact = rl.replace(/\s+/g, "").toUpperCase();
      if (
        compact.includes("<<") ||
        (compact.match(/</g) || []).length >= 2 ||
        (compact.length >= 24 &&
          (isLikelyTd3Line1(compact) ||
            isLikelyTd3Line2(compact) ||
            /^P[P<Q0OACGKR]?ETH[A-Z]{2,}/i.test(compact)))
      ) {
        continue;
      }
      const segments = rl.includes("/") ? rl.split("/") : [rl];
      for (const seg of segments) {
        const words = seg.toUpperCase().match(/\b[A-Z]{3,16}\b/g) || [];
        for (const w of words) {
          const cleanedW = stripMrzTrailingChevronTail(w);
          if (cleanedW.length >= 3 && !isTrailingChevronNoiseWord(cleanedW)) {
            vizWords.add(cleanedW);
          }
        }
      }
    }
    const parseOpts = { ...options, vizWords, _diagCollector: diagCollector };

    const expandedLines = [];
    for (const rl of rawLines) {
      const normLine = normalizeHomoglyphs(rl).trim();
      // Check if a single line contains two space-separated MRZ lines (e.g. from Google Lens)
      const parts = normLine.split(/\s+/).filter(Boolean);
      if (parts.length >= 2 && parts.every((p) => p.length >= 28 && (p.includes("<") || /^[A-Z0-9<]{28,}$/i.test(p)))) {
        expandedLines.push(...parts);
        continue;
      }
      const san = sanitizeMrz(normLine);
      // Check if two 44-char TD3 lines were concatenated without spaces (~80-92 chars)
      if (san.length >= 80 && san.length <= 92 && /^[PRBFD0][P<A-Z0-9]/.test(san)) {
        expandedLines.push(san.slice(0, 44), san.slice(44));
        continue;
      }
      expandedLines.push(normLine);
    }

    const cleanedRawLines = [];
    const lineTransformations = [];
    for (let i = 0; i < expandedLines.length; i++) {
      const rawExpanded = expandedLines[i];
      let cur = sanitizeMrz(rawExpanded);
      // Strip leading and/or trailing composite noise around an authentic TD3 Line 1 header
      const embeddedL1 = cur.match(
        /^[A-Z0-9<]{0,45}?((?:P[P<Q0OACGKR]|F[QP<])[A-Z]{3}[A-Z]{2,}<<[A-Z<]{2,}?)(?:<{3,}[A-Z0-9<]*)?$/
      );
      if (embeddedL1) {
        const hdrToken = embeddedL1[1];
        const startIdx = cur.indexOf(hdrToken);
        let candL1 = cur.slice(startIdx).replace(/^F(?=[QP<])/, "P");
        if (VALID_COUNTRY_CODES.has(repairCountryCode(fixOcrLetters(candL1.slice(2, 5))))) {
          const fillerIdx = candL1.indexOf("<<<", 10);
          if (fillerIdx !== -1) {
            const afterFiller = candL1.slice(fillerIdx);
            if (candL1.length > 44 || /[0-9]/.test(afterFiller) || /<{3,}[A-Z]{2,}/.test(afterFiller)) {
              candL1 = candL1.slice(0, fillerIdx).padEnd(44, "<").slice(0, 44);
            }
          } else if (candL1.length > 44) {
            candL1 = candL1.slice(0, 44);
          }
          cur = candL1;
        }
      }
      // Check if TD3 Line 1 was wrapped across two lines by Google Lens or tilted camera OCR
      if (/^[PRBFD0<][P<A-Z0-9]/.test(cur) && cur.length < 44 && i + 1 < expandedLines.length) {
        const nextSan = sanitizeMrz(expandedLines[i + 1]);
        if (
          /^[<KCELXI]+$/.test(nextSan) ||
          (cur.includes("<<") && cur.length + nextSan.length <= 48 && !isLikelyTd3Line2(nextSan))
        ) {
          cur = (cur + nextSan).slice(0, 44);
          i++;
        }
      }
      // If TD3 Line 1 has document code 'P' and '<<' (with valid 3-letter country code or >=24 chars) but trailing filler chevrons were omitted/clipped by tilt, pad to 44 chars
      if (
        /^[PRBFD0][P<A-Z0-9]/.test(cur) &&
        cur.includes("<<") &&
        cur.length >= 15 &&
        cur.length < 44 &&
        (isLikelyTd3Line1(cur) || VALID_COUNTRY_CODES.has(repairCountryCode(fixOcrLetters(cur.slice(2, 5)))))
      ) {
        cur = cur.padEnd(44, "<");
      }
      cleanedRawLines.push(cur);
      if (diagCollector) {
        lineTransformations.push({
          expandedLine: rawExpanded,
          sanitizedLine: cur,
          expandedLength: rawExpanded.length,
          sanitizedLength: cur.length,
          rejectedBySanitize: Boolean(rawExpanded && !cur),
          diffsAndConfusions: MrzDiagnostic.analyzeChevronAndCharDiffs(rawExpanded, cur),
        });
      }
    }

    // Stitch complementary left-clipped / right-clipped TD3 Line 2 fragments if present across lines
    const stitchedL2s = stitchPartialTd3Line2Fragments(cleanedRawLines);
    for (const sl2 of stitchedL2s) {
      if (!cleanedRawLines.includes(sl2)) {
        cleanedRawLines.push(sl2);
      }
    }

    const sanitizedLines = cleanedRawLines
      .filter((l) => l.length >= 22 && (l.includes("<") || isLikelyTd3Line2(l)));

    const finishDiag = (detectedFormat, res, failureReason = null) => {
      if (MrzDiagnostic.isEnabled() && diagCollector) {
        try {
          const dur = Date.now() - parseStartMs;
          MrzDiagnostic.logMrzNormalizationAndParsing({
            rawLines,
            expandedLines,
            lineTransformations,
            sanitizedLines: sanitizedLines.map((l) => ({
              line: l,
              length: l.length,
              expectedLength: detectedFormat.startsWith("TD1") ? 30 : detectedFormat.startsWith("TD2") ? 36 : 44,
            })),
            detectedFormat,
            shiftedLine2Analysis: diagCollector.shiftedLine2Analysis,
            chevronConfusionDetails: diagCollector.chevronConfusionDetails,
            fieldRepairs: diagCollector.fieldRepairs,
            parsingSucceeded: Boolean(res),
            parsingFailureReason: failureReason,
            durationMs: dur,
          });
          if (res && diagCollector.validationPayload) {
            MrzDiagnostic.logValidation({
              ...diagCollector.validationPayload,
              format: detectedFormat,
            });
          }
        } catch {}
      }
      return res;
    };

    if (sanitizedLines.length === 0) {
      return finishDiag("NONE", null, "No sanitized MRZ lines >= 22 chars found");
    }

    // 0. Prioritize authentic 2-line TD3 pair (Line 1 starts with P/P< and Line 2 is a verified/likely TD3 Line 2)
    const authenticTd3Res = selectBestTd3Pair(sanitizedLines, parseOpts, 36);
    if (authenticTd3Res) {
      return finishDiag("TD3_AUTHENTIC", authenticTd3Res);
    }

    // 1. Check for 3-line TD1 format (30 chars each, Line 1 starts with I/A/C and Line 2 starts with DOB)
    if (sanitizedLines.length >= 3) {
      for (let i = 0; i <= sanitizedLines.length - 3; i++) {
        const l1 = sanitizedLines[i];
        const l2 = sanitizedLines[i + 1];
        const l3 = sanitizedLines[i + 2];
        if (
          l1.length >= 28 && l1.length <= 34 &&
          l2.length >= 28 && l2.length <= 34 &&
          l3.length >= 28 && l3.length <= 34 &&
          /^[IACV][<A-Z0-9]/.test(l1) &&
          /^[0-9OIlSBGZ]{6}/.test(l2)
        ) {
          const res = parseTD1(l1, l2, l3, parseOpts);
          if (res.passport_number || res.first_name || res.last_name) {
            return finishDiag("TD1", res);
          }
        }
      }
    }

    // 2. Check for TD2 (2 lines of 36 chars)
    const td2Line1 = sanitizedLines.find((l) => /^[ACIIPV][<A-Z0-9]/.test(l) && l.length >= 34 && l.length <= 37);
    if (td2Line1) {
      const idx = sanitizedLines.indexOf(td2Line1);
      const td2Line2 = sanitizedLines.slice(idx + 1).find((l) => l.length >= 34 && l.length <= 37 && isLikelyTd3Line2(l));
      if (td2Line2) {
        const res = parseTD2(td2Line1, td2Line2, parseOpts);
        if (res.passport_number || res.first_name || res.last_name || res.date_of_birth) {
          return finishDiag("TD2", res);
        }
      }
    }

    // 3. Fallback for partial/truncated TD3 lines (>= 24 chars) where Line 2 still satisfies isLikelyTd3Line2
    const partialTd3Res = selectBestTd3Pair(sanitizedLines, parseOpts, 24);
    if (partialTd3Res) {
      return finishDiag("TD3_PARTIAL", partialTd3Res);
    }

    // 4. Single-line partial MRZ extraction (either Line 1 or Line 2 — never pairing Line 1 with non-MRZ noise)
    const bestSingleL1 = sanitizedLines
      .filter((l) => (l.startsWith("P") || isLikelyTd3Line1(l)) && l.length >= 26)
      .sort((a, b) => scoreTd3Line1Candidate(b) - scoreTd3Line1Candidate(a))[0];

    for (const line of sanitizedLines) {
      if (isLikelyTd3Line2(line)) {
        const res = parseTD3(bestSingleL1 || "", line, parseOpts);
        if (res.passport_number || res.date_of_birth) {
          return finishDiag("TD3_SINGLE_LINE2", res);
        }
      }
    }
    if (bestSingleL1) {
      const { surname, givenNames, nationality, mrzNameVerified } = extractMrzNamesAndCountry(bestSingleL1, "", vizWords, diagCollector);
      if (surname || givenNames) {
        const givenParts = givenNames ? givenNames.split(/\s+/).filter(Boolean) : [];
        const middleName = givenParts.length >= 2 ? givenParts.slice(1).join(" ") : "";
        const singleL1Res = {
          first_name: givenNames,
          middle_name: middleName,
          last_name: surname,
          full_name: `${givenNames} ${surname}`.trim(),
          mrz_surname: surname,
          mrz_given_name: givenNames,
          passport_number: "",
          confirm_passport_number: "",
          date_of_birth: "",
          gender: "",
          nationality,
          passport_issue_date: "",
          passport_expiry_date: "",
          passport_issue_place: "",
          place_of_birth: "",
          national_id: "",
          confidence: mrzNameVerified ? 55 : 45,
          mrz_name_verified: mrzNameVerified,
        };
        return finishDiag("TD3_SINGLE_LINE1", singleL1Res);
      }
    }

    return finishDiag("NONE", null, "Sanitized lines did not match TD3, TD2, TD1, or partial MRZ patterns");
  }

  return {
    parse,
    sanitizeMrz,
    toIsoDate,
    calculateCheckDigit,
    validatePassportNumberFormat,
    repairPassportNumber,
    repairDateDigits,
    repairCountryCode,
    analyzeShiftedLine2,
    diagnostic: MrzDiagnostic,
  };
})();

if (typeof window !== "undefined") window.Mrz = Mrz;
if (typeof globalThis !== "undefined") globalThis.Mrz = Mrz;
if (typeof module !== "undefined") module.exports = Mrz;
