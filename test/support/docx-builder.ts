import { crc32 } from 'node:zlib';

/**
 * Builds a minimal .docx in memory (a ZIP of stored entries) from paragraphs, for tests. Fictional content only: the
 * organiser's real document is private and never in the repository.
 */
export interface FakeParagraph {
  /** Lines of the paragraph; joined with <w:br/>. */
  lines: string[];
  listItem?: boolean;
  style?: string;
}

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function documentXml(paragraphs: readonly FakeParagraph[]): string {
  const body = paragraphs
    .map((p) => {
      const ppr =
        p.style || p.listItem
          ? `<w:pPr>${p.style ? `<w:pStyle w:val="${p.style}"/>` : ''}${p.listItem ? '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>' : ''}</w:pPr>`
          : '';
      const runs = p.lines
        .map(
          (l, i) =>
            `${i > 0 ? '<w:r><w:br/></w:r>' : ''}<w:r><w:t xml:space="preserve">${esc(l)}</w:t></w:r>`,
        )
        .join('');
      return `<w:p>${ppr}${runs}</w:p>`;
    })
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`;
}

export function zipStored(entries: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const data = Buffer.from(content, 'utf8');
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

export function fakeDocx(paragraphs: readonly FakeParagraph[]): Buffer {
  return zipStored({
    '[Content_Types].xml': '<?xml version="1.0"?><Types/>',
    'word/document.xml': documentXml(paragraphs),
    'word/_rels/document.xml.rels': '<?xml version="1.0"?><Relationships/>',
  });
}

const P = (...lines: string[]): FakeParagraph => ({ lines });
const LI = (line: string): FakeParagraph => ({ lines: [line], listItem: true });

/** The shape of the organiser's own document, with fictional people, places and links. */
export const SAMPLE_EVENT_DOC: FakeParagraph[] = [
  { lines: ['Details'], style: 'Heading2' },
  P(
    '## Join us for a joint edition of MongoDB User Group Lisbon and Sample Guild, hosted at Cogwheel Works!',
  ),
  P('An evening of talks about documents, indexes and the people who care for them.'),
  P('🎤 Confirmed speakers:'),
  LI('Barnaby Hostley'),
  LI('Perpetua Quill – Staff Engineer at Marmalade Systems.'),
  P('Presentation Topic: Indexes, and Why They Matter.'),
  LI('Ignatius Fog – Data Gardener at Sprocket & Co.'),
  P('Presentation Topic: Schema Validation in the Wild.'),
  P('🗓️ Event Details:'),
  LI('Data: 12th May'),
  LI('Time: 18h30-21h'),
  LI('📍Location: Cogwheel Works, Rua das Flores 1, 1000-001 Lisboa'),
  P('🍕 Food & Drinks Provided'),
  P(
    'VERY IMPORTANT: For security reasons, only registered people in the event will be allowed to enter.',
  ),
  P('💬 Come and meet the community.'),
  P('*** 👉 Register now — it’s FREE ***'),
  P('💼 LinkedIn: https://www.linkedin.com/company/sample-group'),
  P(
    'Are you interested in being a speaker? Fill the form and we will reach out https://forms.invalid/speak',
  ),
  P('A stray sentence that belongs to no field: the parking code is 4417.'),
  P('------------------------', 'Speaker: Perpetua Quill, Indexes and Why They Matter'),
  P('Language: English', 'Title: Indexes and Why They Matter', 'Abstract: '),
  P('Indexes are a promise you make to your future queries.'),
  P('This talk keeps that promise.'),
  P('About the author:', 'Perpetua tends large collections and small teams.'),
  P('LinkedIn: https://www.linkedin.com/in/perpetua-quill/'),
  P('', 'Duration: 30 minutes'),
  P('***'),
  P('Speaker: Ignatius Fog', 'Language: English', 'Title: Schema Validation in the Wild'),
  P('About the author: Ignatius grows schemas in window boxes.'),
  P('LinkedIn: https://www.linkedin.com/in/ignatius-fog/'),
  P('Duration: 20 minutes'),
  P('План выступления:'),
  P('1 Открытие конференции - Wendeline'),
  P(
    '2 Рассказ про нашего хоста и презентация от хоста - Rowena',
    '3 Первый спикер Perpetua Quil - Wendeline',
  ),
  P('4. Второй спикер Ignatius Fog - Ottoline'),
  P('5. Обьявление кахута - Wendeline'),
  P('6. Кахут - Rowena'),
  P('7. Завершение конференции - Wendeline'),
];
