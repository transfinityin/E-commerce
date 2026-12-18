import { inflateRawSync } from 'node:zlib';

/**
 * Resume text extraction. Plain-text formats are read by the document store itself; this adds
 * .docx (a ZIP holding word/document.xml). PDF and legacy .doc text is NOT extracted in this
 * build — those resumes are stored (encrypted) and screening then relies on the form fields.
 */
export const RESUME_EXT = /\.(pdf|docx?|txt|md|rtf|odt)$/i;
export const RESUME_MAX_BYTES = 5 * 1024 * 1024;
const MAX_TEXT = 200_000;

/** Read one entry of a ZIP archive (stored or deflated). Returns null when it is missing or unreadable. */
function readZipEntry(zip: Buffer, name: string): Buffer | null {
  const EOCD = 0x06054b50;
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 65535); i--) {
    if (zip.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const count = zip.readUInt16LE(eocd + 10);
  let p = zip.readUInt32LE(eocd + 16);
  for (let n = 0; n < count && p + 46 <= zip.length; n++) {
    if (zip.readUInt32LE(p) !== 0x02014b50) return null;
    const method = zip.readUInt16LE(p + 10);
    const compressedSize = zip.readUInt32LE(p + 20);
    const nameLen = zip.readUInt16LE(p + 28);
    const extraLen = zip.readUInt16LE(p + 30);
    const commentLen = zip.readUInt16LE(p + 32);
    const localOffset = zip.readUInt32LE(p + 42);
    const entryName = zip.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    if (entryName === name) {
      if (localOffset + 30 > zip.length || zip.readUInt32LE(localOffset) !== 0x04034b50) return null;
      const start = localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
      const raw = zip.subarray(start, start + compressedSize);
      if (method === 0) return raw;
      if (method === 8) return inflateRawSync(raw, { maxOutputLength: 20 * 1024 * 1024 });
      return null;
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

const decodeXml = (s: string) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&');

export function extractDocxText(data: Buffer): string | null {
  try {
    const xml = readZipEntry(data, 'word/document.xml');
    if (!xml) return null;
    const text = decodeXml(
      xml
        .toString('utf8')
        .replace(/<w:tab\b[^>]*\/>/g, '\t')
        .replace(/<w:br\b[^>]*\/>/g, '\n')
        .replace(/<\/w:p>/g, '\n')
        .replace(/<[^>]+>/g, ''),
    )
      .replace(/\u0000/g, '')
      .replace(/[ \t]+\n/g, '\n')
      .trim();
    return text ? text.slice(0, MAX_TEXT) : null;
  } catch {
    return null;
  }
}

/** Text usable for screening, given what the document store already extracted. */
export function resumeTextOf(filename: string, data: Buffer, storedText: string | null): string | null {
  if (storedText !== null) return storedText.slice(0, MAX_TEXT);
  if (/\.docx$/i.test(filename)) return extractDocxText(data);
  return null;
}
