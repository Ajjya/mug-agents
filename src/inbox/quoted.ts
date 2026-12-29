import EmailReplyParser from 'email-reply-parser';

/**
 * Quoted reply history, split off by `prepareBody` (normalise.ts) at ingestion and in `repair-bodies`. A three-line reply in a long thread
 * arrived with kilobytes of the earlier messages under it, which cost tokens on every triage call and made
 * the model credit the newest message with materials sent weeks before.
 *
 * The cutting is done by `email-reply-parser` (crisp-oss, a maintained port of GitHub's EmailReplyParser),
 * not by heuristics of our own: it recognises "On <date> X wrote:", Outlook's From:/Sent:/To:/Subject:
 * block, runs of ">" lines, and several languages' equivalents. We cut at the FIRST quoted fragment and
 * keep everything before it (a signature above the quote stays with its message). It misses one Outlook form:
 * the header block under a line of underscores (it sees the bare block, not that one). `outlookCut` below
 * catches it, and the bare block too, so the cut does not depend on the library alone.
 *
 * `full` is the untouched original text, kept only when something was cut, so nothing is lost.
 */
export interface QuotedSplit {
  /** The newest message only. */
  text: string;
  /** The complete original text; present only when quoted history was removed. */
  full?: string;
}

export function splitQuoted(raw: string): QuotedSplit {
  // The library first, then the Outlook header block on what it left: the earliest cut wins.
  const text = outlookCut(libraryCut(raw)).trim();
  // A message that is ONLY a quote (a bare forward, a reply written below the history) keeps its body.
  if (text === '' || text === raw.trim()) return { text: raw };
  return { text, full: raw };
}

/** email-reply-parser's cut: everything before its first quoted fragment, or the text as it came. */
function libraryCut(raw: string): string {
  const fragments = new EmailReplyParser().read(raw).getFragments();
  const firstQuoted = fragments.findIndex((f) => f.isQuoted());
  if (firstQuoted <= 0) return raw; // no quoted history, or nothing above it
  return fragments
    .slice(0, firstQuoted)
    .map((f) => f.getContent())
    .join('\n');
}

// Outlook's reply header, in the languages the mailbox receives (English, Portuguese, Spanish, French, German).
const FROM = /^\s*\*?(?:From|De|Von)\s*:\*?\s*\S/i;
const SENT = /^\s*\*?(?:Sent|Date|Enviado|Enviada|Data|Fecha|Envoyé|Gesendet|Datum)\s*:/i;
const TO_OR_SUBJECT = /^\s*\*?(?:To|Subject|Para|Assunto|Asunto|À|Objet|An|Betreff|Cc)\s*:/i;
const RULE =
  /^\s*(?:_{10,}|-{5,}\s*(?:Original Message|Mensagem original|Mensaje original)\s*-{5,})\s*$/i;

/**
 * The Outlook form email-reply-parser misses: a `From:` line followed, within the next few lines, by a `Sent:`
 * (or `Date:`) line AND a `To:`/`Subject:` line, with or without the line of underscores above it. The cut is at
 * the FIRST such block (at its underscore line when there is one): nested replies are all below it, so everything
 * from there on is history. A lone `From:` or `Date:` line in the message itself (event details) is not a block.
 */
function outlookCut(text: string): string {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (RULE.test(line) && lines.slice(i + 1, i + 3).some((l) => FROM.test(l))) {
      return lines.slice(0, i).join('\n');
    }
    if (!FROM.test(line)) continue;
    const next = lines.slice(i + 1, i + 7);
    if (next.some((l) => SENT.test(l)) && next.some((l) => TO_OR_SUBJECT.test(l))) {
      return lines.slice(0, i).join('\n');
    }
  }
  return text;
}
