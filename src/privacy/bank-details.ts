/**
 * M5: bank details are never stored. Not in an event record, not in any file the repository tracks. The expense form
 * asks for wire-transfer details (bank, IBAN, SWIFT); those are typed into the form by the organiser when it is sent,
 * and nowhere here. A hard rule, checked in code: the event schema refuses a record that carries them, and
 * test/unit/no-bank-details.test.ts fails if any file in the working tree (tracked, or untracked and not ignored) or
 * any blob in the git history does, apart from history hits the organiser accepted by name.
 *
 * It is a TEXT scan, and what it does not see is recorded in that test: lower case, other separators, a value split
 * over lines, and a value built at run time from parts (which is how the tests write their sample IBANs, on purpose).
 *
 * Two detectors, both conservative about what counts:
 *  - an IBAN anywhere, as IBANs are written: upper case, two letters and two check digits, then the rest either
 *    contiguous or in printed groups of four, not part of a longer token (a base64 hash, a word), and the ISO 13616
 *    mod-97 check passes. The checksum is what keeps an ordinary id from matching;
 *  - a labelled value: "IBAN", "SWIFT", "BIC", "sort code", "routing number", "account number" followed by a colon
 *    (or "#") and a value containing a digit. A label alone ("Name on bank account") is not a bank detail.
 */

/** Files the text scans skip: images, PDFs, office documents, archives, lock files. Not read, so not checked. */
export const BINARY_PATH = /\.(png|jpe?g|gif|webp|heic|pdf|ico|woff2?|zip|docx|xlsx|pptx|lock)$/i;

const IBAN_CANDIDATE =
  /(?<![A-Za-z0-9+/=])[A-Z]{2}\d{2}(?:[A-Z0-9]{11,30}|(?: [A-Z0-9]{4}){2,7}(?: [A-Z0-9]{1,4})?)(?![A-Za-z0-9+/=])/g;

/** ISO 13616: move the first four characters to the end, letters to numbers (A=10), the result mod 97 is 1. */
export function ibanChecksumValid(candidate: string): boolean {
  const s = candidate.replace(/ /g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(s)) return false;
  const moved = s.slice(4) + s.slice(0, 4);
  let rem = 0;
  for (const ch of moved) {
    const v = /\d/.test(ch) ? ch : String(ch.charCodeAt(0) - 55);
    for (const d of v) rem = (rem * 10 + Number(d)) % 97;
  }
  return rem === 1;
}

const LABELLED =
  /\b(?:IBAN|SWIFT|BIC|sort code|routing number|account number|bank account number)\s*(?:#|:)\s*[A-Za-z0-9 ]*\d/i;

export interface BankDetailHit {
  kind: 'iban' | 'labelled';
}

/** What in `text` looks like a bank detail. The matched text is deliberately not returned: it is the secret. */
export function findBankDetails(text: string): BankDetailHit[] {
  const hits: BankDetailHit[] = [];
  for (const m of text.matchAll(IBAN_CANDIDATE)) {
    if (ibanChecksumValid(m[0])) hits.push({ kind: 'iban' });
  }
  if (LABELLED.test(text)) hits.push({ kind: 'labelled' });
  return hits;
}

/** Every string inside a JSON-like value, with its path. */
export function* stringsIn(
  value: unknown,
  path: (string | number)[] = [],
): Generator<{
  path: (string | number)[];
  text: string;
}> {
  if (typeof value === 'string') yield { path, text: value };
  else if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) yield* stringsIn(value[i], [...path, i]);
  } else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) yield* stringsIn(v, [...path, k]);
  }
}
