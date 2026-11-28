/**
 * Optional Tier-2 Hybrid AI Vision Rescue (Gemini Flash Vision)
 * Triggers ONLY when local Pro OCR fails on extreme blur, heavy flash glare, or torn ink,
 * and GEMINI_API_KEY is configured in server/.env.
 */

function isAiRescueEnabled() {
  const key = (process.env.GEMINI_API_KEY || "").trim();
  return Boolean(key && key !== "YOUR_GEMINI_API_KEY_HERE");
}

async function rescueWithGeminiVision(imageBuffer) {
  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  if (!apiKey || apiKey === "YOUR_GEMINI_API_KEY_HERE") {
    return null;
  }

  const model = (process.env.GEMINI_MODEL || "gemini-2.5-flash").trim();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const base64Data = imageBuffer.toString("base64");
  const prompt = [
    "You are an exact passport OCR verifier. Read ONLY clearly visible characters from this passport image.",
    "Do NOT guess or invent unreadable characters.",
    "Return valid JSON only (no markdown fences) with keys:",
    "{",
    '  "readable": boolean,',
    '  "mrz_line1": string,',
    '  "mrz_line2": string,',
    '  "full_name": string,',
    '  "passport_number": string,',
    '  "gender": "M" | "F" | "",',
    '  "date_of_birth": "DD/MM/YYYY" | ""',
    "}",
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
                  mimeType: "image/jpeg",
                  data: base64Data,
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

    if (!resp.ok) {
      console.warn(`[AI-Rescue] Gemini API returned ${resp.status}`);
      return null;
    }

    const payload = await resp.json();
    const rawText = payload?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    if (!rawText) return null;

    const cleaned = rawText.replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
    const parsed = JSON.parse(cleaned);
    if (!parsed || parsed.readable === false) return null;
    return parsed;
  } catch (err) {
    console.warn("[AI-Rescue] Gemini fallback failed:", err.message);
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = {
  isAiRescueEnabled,
  rescueWithGeminiVision,
};
