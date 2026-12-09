// Document parsing: PDF (pdfjs-dist), DOCX (mammoth), TXT/MD (UTF-8). Runs in the ingest Web Worker
// in the app and in plain Node in tests. No DOM needed.
import type { FileKind, ParsedDocument, ParsedPage } from './types';
import { UnsupportedFileError } from './types';

type PdfJs = typeof import('pdfjs-dist/legacy/build/pdf.mjs');
let pdfjsPromise: Promise<PdfJs> | null = null;

/**
 * pdf.js normally spawns its own worker. We are already inside a worker (or in Node), so we load the
 * worker module in-process and expose it as `globalThis.pdfjsWorker`; pdf.js then uses its
 * "fake worker" path with that handler and never tries to fetch/spawn `workerSrc`.
 */
function loadPdfJs(): Promise<PdfJs> {
  pdfjsPromise ??= (async () => {
    const g = globalThis as { pdfjsWorker?: unknown };
    if (!g.pdfjsWorker) {
      g.pdfjsWorker = await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
    }
    return import('pdfjs-dist/legacy/build/pdf.mjs');
  })().catch((e: unknown) => {
    pdfjsPromise = null;
    throw e;
  });
  return pdfjsPromise;
}

async function parsePdf(bytes: Uint8Array): Promise<ParsedPage[]> {
  const pdfjs = await loadPdfJs();
  const task = pdfjs.getDocument({
    // pdf.js may take ownership of the buffer; give it a copy.
    data: bytes.slice(),
    disableFontFace: true,
    useSystemFonts: false,
    stopAtErrors: false,
    verbosity: 0,
  });
  const doc = await task.promise;
  try {
    const pages: ParsedPage[] = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      let text = '';
      for (const item of content.items) {
        if (!('str' in item)) continue;
        text += item.str;
        text += item.hasEOL ? '\n' : ' ';
      }
      pages.push({ page: n, text: normalizeText(text) });
      page.cleanup();
    }
    return pages.filter((p) => p.text.length > 0);
  } finally {
    await task.destroy();
  }
}

async function parseDocx(bytes: Uint8Array): Promise<ParsedPage[]> {
  const mammoth = (await import('mammoth')).default;
  const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  // In Node, mammoth reads `buffer`; in the browser build, `arrayBuffer`. Pass both where possible.
  const input: { arrayBuffer: ArrayBuffer; buffer?: unknown } = { arrayBuffer };
  const NodeBuffer = (globalThis as { Buffer?: { from(b: ArrayBuffer): unknown } }).Buffer;
  if (NodeBuffer) input.buffer = NodeBuffer.from(arrayBuffer);
  const result = await mammoth.extractRawText(input as { arrayBuffer: ArrayBuffer });
  const text = normalizeText(result.value);
  return text ? [{ page: null, text }] : [];
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false, ignoreBOM: false }).decode(bytes);
}

/** Light Markdown cleanup: keep the words, drop syntax noise. */
export function stripMarkdown(md: string): string {
  return md
    .replace(/^---\n[\s\S]*?\n---\n/, '') // front matter
    .replace(/```[^\n]*\n([\s\S]*?)```/g, '$1') // fenced code: keep contents
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1') // images -> alt
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // links -> text
    .replace(/<\/?[A-Za-z][^>]*>/g, '') // html tags
    .replace(/^\s{0,3}#{1,6}\s+/gm, '') // headings
    .replace(/^\s{0,3}>\s?/gm, '') // blockquotes
    .replace(/^\s*([-*+]|\d+[.)])\s+/gm, '') // list markers
    .replace(/^\s*([-*_]\s*){3,}$/gm, '') // horizontal rules
    .replace(/^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/gm, '') // table separators
    .replace(/\|/g, ' ')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(\*|_)([^*_\s][^*_]*?)\1/g, '$2')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/`([^`]+)`/g, '$1');
}

/** NFKC (same form search queries use), collapse runs of spaces/tabs, keep paragraph breaks, trim. */
export function normalizeText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u00A0\t ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export async function parseDocument(name: string, kind: FileKind, bytes: Uint8Array): Promise<ParsedDocument> {
  switch (kind) {
    case 'pdf':
      return { pages: await parsePdf(bytes) };
    case 'docx':
      return { pages: await parseDocx(bytes) };
    case 'txt': {
      const text = normalizeText(decodeUtf8(bytes));
      return { pages: text ? [{ page: null, text }] : [] };
    }
    case 'md': {
      const text = normalizeText(stripMarkdown(decodeUtf8(bytes).replace(/\r\n?/g, '\n')));
      return { pages: text ? [{ page: null, text }] : [] };
    }
    default:
      throw new UnsupportedFileError(name);
  }
}
