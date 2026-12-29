import type { RawAddress } from './canonical.js';

/**
 * An address header as it was written (RFC 5322), as a list. The Gmail API gives headers as text; IMAP's ENVELOPE is
 * already a list. Quoted names with commas or escaped quotes, comments, and groups ("Team: a@b, c@d;") are read.
 */
export function readAddressHeader(header: string | undefined): RawAddress[] {
  const out: RawAddress[] = [];
  let text = '';
  let address: string | undefined;
  const end = (): void => {
    const t = text.replace(/\s+/g, ' ').trim();
    if (address !== undefined) out.push({ ...(t ? { name: t } : {}), address });
    else if (t.includes('@')) out.push({ address: t });
    text = '';
    address = undefined;
  };
  const h = header ?? '';
  let comment = 0;
  let quoted = false;
  for (let i = 0; i < h.length; i++) {
    const c = h.charAt(i);
    if (c === '\\' && (quoted || comment > 0)) {
      i++;
      if (comment === 0) text += h.charAt(i);
    } else if (comment > 0) comment += c === '(' ? 1 : c === ')' ? -1 : 0;
    else if (c === '"') quoted = !quoted;
    else if (quoted) text += c;
    else if (c === '(') comment = 1;
    else if (c === '<') {
      const close = h.indexOf('>', i);
      address = h.slice(i + 1, close === -1 ? undefined : close).trim();
      i = close === -1 ? h.length : close;
    } else if (c === ',' || c === ';') end();
    else if (c === ':')
      text = ''; // a group's name
    else text += c;
  }
  end();
  return out;
}
