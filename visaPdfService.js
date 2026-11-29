const { isLowMemoryEnvironment } = require("./runtimeConfig");

let mupdfPromise = null;

async function getMuPdf() {
  if (!mupdfPromise) {
    mupdfPromise = import("mupdf");
  }
  return mupdfPromise;
}

/**
 * Extract embedded text from each page of a PDF buffer, and render pages to PNG
 * only when needed (or via renderPdfPageToPng). Frees MuPDF WASM objects immediately.
 */
async function extractPdfPages(pdfBuffer, options = {}) {
  const mupdf = await getMuPdf();
  const maxPagesRaw = parseInt(process.env.MAX_PDF_PAGES || "", 10);
  const maxPages = Number.isFinite(maxPagesRaw) && maxPagesRaw > 0
    ? maxPagesRaw
    : (options.maxPages || 30);
  const dpi = options.dpi || (isLowMemoryEnvironment() ? 200 : 220);
  const scale = dpi / 72;

  const doc = mupdf.Document.openDocument(pdfBuffer, "application/pdf");
  const pages = [];

  try {
    const totalPages = Math.min(doc.countPages(), maxPages);
    for (let i = 0; i < totalPages; i++) {
      const page = doc.loadPage(i);
      let text = "";
      let pngBuffer = null;

      try {
        const stext = page.toStructuredText("preserve-whitespace");
        try {
          text = stext.asText() || "";
        } finally {
          stext.destroy();
        }

        if (!options.textOnly) {
          const pixmap = page.toPixmap(
            [scale, 0, 0, scale, 0, 0],
            mupdf.ColorSpace.DeviceRGB,
            false,
            true
          );
          try {
            pngBuffer = Buffer.from(pixmap.asPNG());
          } finally {
            pixmap.destroy();
          }
        }
      } finally {
        page.destroy();
      }

      pages.push({
        pageNumber: i + 1,
        totalPages,
        text,
        pngBuffer,
      });
    }
  } finally {
    doc.destroy();
  }

  return pages;
}

/**
 * Render a single 1-based PDF page to a PNG buffer.
 */
async function renderPdfPageToPng(pdfBuffer, pageNumber = 1, options = {}) {
  const mupdf = await getMuPdf();
  const dpi = options.dpi || (isLowMemoryEnvironment() ? 200 : 220);
  const scale = dpi / 72;

  const doc = mupdf.Document.openDocument(pdfBuffer, "application/pdf");
  try {
    const totalPages = doc.countPages();
    if (pageNumber < 1 || pageNumber > totalPages) {
      throw new Error(`Invalid PDF page ${pageNumber} (total ${totalPages})`);
    }
    const page = doc.loadPage(pageNumber - 1);
    try {
      const pixmap = page.toPixmap(
        [scale, 0, 0, scale, 0, 0],
        mupdf.ColorSpace.DeviceRGB,
        false,
        true
      );
      try {
        return Buffer.from(pixmap.asPNG());
      } finally {
        pixmap.destroy();
      }
    } finally {
      page.destroy();
    }
  } finally {
    doc.destroy();
  }
}

module.exports = {
  extractPdfPages,
  renderPdfPageToPng,
};
