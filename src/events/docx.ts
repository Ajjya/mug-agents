import { inflateRawSync } from 'node:zlib';

/**
 * Reads the paragraphs of a .docx, in code, with no dependency and no model: a .docx is a ZIP holding
 * `word/document.xml`. Only what the import needs: each paragraph's text (runs joined, line breaks kept as "\n",
 * tabs as "\t"), whether it is a list item, its style, and the targets of its hyperlinks.
 */

export interface DocParagraph {
  /** 0-based position in the document. */
  index: number;
  text: string;
  listItem: boolean;
  style?: string;
  links: string[];
}

export class DocxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DocxError';
  }
}

/** The named entries of a ZIP archive (stored or deflated), from its central directory. */
export function readZipEntries(buf: Buffer): Map<string, Buffer> {
  const EOCD = 0x06054b50;
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0)
    throw new DocxError('not a ZIP archive (no end of central directory): is this a .docx?');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map<string, Buffer>();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new DocxError('corrupt ZIP central directory');
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    const lNameLen = buf.readUInt16LE(local + 26);
    const lExtraLen = buf.readUInt16LE(local + 28);
    const start = local + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(start, start + compSize);
    if (method === 0) out.set(name, Buffer.from(raw));
    else if (method === 8) out.set(name, inflateRawSync(raw));
    else throw new DocxError(`unsupported ZIP compression method ${String(method)} for ${name}`);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

export function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e.startsWith('#x') || e.startsWith('#X'))
      return String.fromCodePoint(parseInt(e.slice(2), 16));
    if (e.startsWith('#')) return String.fromCodePoint(parseInt(e.slice(1), 10));
    return ENTITIES[e] ?? m;
  });
}

/** The paragraphs of `word/document.xml`, empty ones included (they keep positions honest), in order. */
export function paragraphsFromDocumentXml(xml: string, rels: Map<string, string>): DocParagraph[] {
  const out: DocParagraph[] = [];
  const paraRe = /<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>|<w:p(?:\s[^>]*)?\/>/g;
  let m: RegExpExecArray | null;
  while ((m = paraRe.exec(xml)) !== null) {
    const inner = m[1] ?? '';
    const ppr = /<w:pPr>([\s\S]*?)<\/w:pPr>/.exec(inner)?.[1] ?? '';
    const style = /<w:pStyle w:val="([^"]+)"/.exec(ppr)?.[1];
    const listItem = /<w:numPr>/.test(ppr);
    const content = inner.replace(/<w:pPr>[\s\S]*?<\/w:pPr>/, '');
    let text = '';
    const tokenRe =
      /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:br\b[^>]*\/>|<w:cr\b[^>]*\/>|<w:tab\b[^>]*\/>/g;
    let t: RegExpExecArray | null;
    while ((t = tokenRe.exec(content)) !== null) {
      if (t[1] !== undefined) text += decodeXml(t[1]);
      else if (t[0].startsWith('<w:tab')) text += '\t';
      else text += '\n';
    }
    const links: string[] = [];
    for (const h of content.matchAll(/<w:hyperlink\b[^>]*\br:id="([^"]+)"/g)) {
      const target = rels.get(h[1] ?? '');
      if (target) links.push(target);
    }
    out.push({ index: out.length, text, listItem, ...(style ? { style } : {}), links });
  }
  return out;
}

/** The relationship targets of the main document (hyperlinks among them), by id. */
export function relationships(xml: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const r of xml.matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    const attrs = r[1] ?? '';
    const id = /\bId="([^"]+)"/.exec(attrs)?.[1];
    const target = /\bTarget="([^"]+)"/.exec(attrs)?.[1];
    if (id && target) map.set(id, decodeXml(target));
  }
  return map;
}

export function readDocx(buf: Buffer): DocParagraph[] {
  const entries = readZipEntries(buf);
  const doc = entries.get('word/document.xml');
  if (!doc) throw new DocxError('no word/document.xml in the archive: not a Word document');
  const relsXml = entries.get('word/_rels/document.xml.rels')?.toString('utf8') ?? '';
  return paragraphsFromDocumentXml(doc.toString('utf8'), relationships(relsXml));
}
