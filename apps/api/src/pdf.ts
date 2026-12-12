import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

export type PageChunk = { page: number; text: string };

export async function extract(buffer: Buffer): Promise<{ pageCount: number; chunks: PageChunk[] }> {
  const task = getDocument({ data: new Uint8Array(buffer), useSystemFonts: true, disableFontFace: true });
  const pdf = await task.promise;
  try {
    if (pdf.numPages > 1000) throw new Error('PDF exceeds the 1000-page limit');
    const chunks: PageChunk[] = [];
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      const page = await pdf.getPage(pageNumber);
      const content = await page.getTextContent();
      // Group close baselines into rows; preserve spacing for columnar tables.
      const lines: { y: number; items: { x: number; text: string }[] }[] = [];
      for (const item of content.items) {
        if (!('str' in item) || !item.str.trim()) continue;
        const y = item.transform[5], x = item.transform[4];
        let line = lines.find(line => Math.abs(line.y - y) < 3);
        if (!line) { line = { y, items: [] }; lines.push(line); }
        line.items.push({ x, text: item.str });
      }
      const text = lines.sort((a, b) => b.y - a.y).map(line =>
        line.items.sort((a, b) => a.x - b.x).map(i => i.text).join('  ')
      ).join('\n').trim();
      if (!text) continue;
      for (let start = 0; start < text.length;) {
        let end = Math.min(start + 1100, text.length);
        if (end < text.length) {
          const boundary = text.lastIndexOf('\n', end);
          if (boundary > start + 500) end = boundary;
        }
        chunks.push({ page: pageNumber, text: text.slice(start, end).trim() });
        if (chunks.length > 10000) throw new Error('PDF exceeds the 10000-chunk limit');
        if (end === text.length) break;
        start = Math.max(start + 1, end - 150);
      }
      page.cleanup();
    }
    if (!chunks.length) throw new Error('No selectable text found. Scanned PDFs need OCR, which this version does not support.');
    return { pageCount: pdf.numPages, chunks };
  } finally { await pdf.destroy(); }
}
