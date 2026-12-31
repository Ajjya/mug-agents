import type { LlmCallRecord } from '../../llm/model.types.js';
import type { EventPassReport, FactLine, MailPassReport } from './mail-pass.js';

/**
 * M9: the mail pass, and the daily loop around it, in words. The same text goes to the terminal, the launchd log and
 * `private/daily/<day>.md`; nothing here reaches Telegram (that is the proposals themselves, a failure, or stale mail).
 */

const fact = (f: FactLine, extra = ''): string[] => [
  `- ${f.display}${f.replaces ? `, replaces ${f.replaces}` : ''}${extra}`,
  `  ${f.sources[0] ?? ''}: ${f.sentence}`,
  `  read from: «${f.span}»`,
  ...f.sources.slice(1).map((s) => `  also said by ${s}`),
  ...(f.held
    ? [
        `  HELD: the sentence says "${f.held}": asked [Added] [No longer] [Neither] before anything is written`,
      ]
    : []),
];

export function tokens(calls: readonly LlmCallRecord[]): { in: number; out: number } {
  return calls.reduce((t, c) => ({ in: t.in + c.tokensIn, out: t.out + c.tokensOut }), {
    in: 0,
    out: 0,
  });
}

function eventSection(e: EventPassReport, mode: MailPassReport['mode']): string[] {
  const would = mode === 'report' ? 'Would propose' : 'Proposed';
  const out = [`## ${e.label}${e.over ? ' (over: nothing waits on it)' : ''}`, ''];
  const missing = e.waiting.filter((w) => w.current === undefined);
  const recorded = e.waiting.filter((w) => w.current !== undefined);
  if (missing.length > 0)
    out.push(
      `Missing, and looked for in mail: ${missing.map((w) => `${w.field} [${w.consumers.join(', ')}]`).join('; ')}`,
    );
  if (recorded.length > 0)
    out.push(
      `Recorded, nothing to do (mail that says otherwise is proposed): ${recorded.map((w) => `${w.field} ${w.current ?? ''}`).join('; ')}`,
    );
  if (e.waiting.length === 0) out.push('No output waits on any field mail can fill.');
  out.push(`Messages read for facts: ${String(e.messagesRead)}`, '');
  out.push(`### ${would} (${String(e.offered.length)})`, '');
  if (e.offered.length === 0) out.push('(nothing)');
  for (const f of e.offered) out.push(...fact(f));
  if (e.overCap.length > 0) {
    out.push('', `### Over the cap, offered on a later run (${String(e.overCap.length)})`, '');
    for (const f of e.overCap) out.push(...fact(f));
  }
  if (e.suppressed.length > 0) {
    out.push('', `### Contradictions not proposed (${String(e.suppressed.length)})`, '');
    for (const f of e.suppressed) out.push(...fact(f, `: ${f.why}`));
  }
  if (e.dormant.length > 0) {
    out.push('', `### Kept, not offered: nothing waits on them (${String(e.dormant.length)})`, '');
    for (const f of e.dormant) out.push(...fact(f, `: ${f.why}`));
  }
  if (e.onRecord.length > 0) {
    out.push('', `### Already on the record (${String(e.onRecord.length)})`, '');
    for (const f of e.onRecord) out.push(...fact(f));
  }
  if (e.declinedRepeat.length > 0) {
    out.push(
      '',
      `### Said again, already declined: not offered (${String(e.declinedRepeat.length)})`,
      '',
    );
    for (const f of e.declinedRepeat) out.push(...fact(f));
  }
  if (e.refused.length > 0) {
    out.push('', `### Refused (${String(e.refused.length)})`, '');
    for (const r of e.refused)
      out.push(
        `- ${r.field}: ${r.why}${r.from ? ` (${r.from})` : ''}`,
        r.sentence.startsWith('(') ? `  ${r.sentence}` : `  «${r.sentence}»`,
      );
  }
  const swept = e.lapsed + e.superseded + e.closedOnRecord + e.rebased;
  if (swept > 0)
    out.push(
      '',
      `Open proposal swept: ${String(e.lapsed)} lapsed, ${String(e.superseded)} superseded, ${String(e.closedOnRecord)} already on the record, ${String(e.rebased)} re-based.`,
    );
  out.push('');
  return out;
}

export function renderMailPass(r: MailPassReport): string[] {
  const t = tokens(r.calls);
  const out = [
    r.mode === 'report'
      ? '# Mail pass: REPORT. Nothing stored, nothing queued, nothing marked read.'
      : '# Mail pass',
    '',
    `Model calls: ${String(r.calls.length)} (${String(t.in)} tokens in, ${String(t.out)} out).`,
    `Not read: ${
      Object.entries(r.excluded)
        .map(([k, n]) => `${String(n)} ${k}`)
        .join(', ') || 'none'
    }.`,
    '',
  ];
  for (const f of r.failures)
    out.push(`FAILED for event ${f.eventId}: ${f.error}. Its messages stay unread.`);
  for (const e of r.events) out.push(...eventSection(e, r.mode));
  const lapsed = r.events.reduce((n, e) => n + e.lapsed, 0);
  out.push(`Lapsed this run: ${String(lapsed)}.`);
  return out;
}

/**
 * "Last mail stored: 27 Nov (19 days ago)", loud past the threshold, with where to look: when the poll itself worked,
 * either nobody wrote or the Gmail filter no longer applies the label (the poll sees only labelled mail).
 */
export function mailAge(
  newest: string | undefined,
  now: Date,
  staleDays: number,
  pollOk: boolean,
): { line: string; stale: boolean; days?: number } {
  if (!newest) return { line: 'NO MAIL HAS EVER BEEN STORED: is inbox poll set up?', stale: true };
  const days = Math.floor((now.getTime() - new Date(newest).getTime()) / 86_400_000);
  const day = newest.slice(0, 10);
  if (days > staleDays)
    return {
      line: `MAIL HAS NOT ARRIVED FOR ${String(days)} DAYS (last: ${day}). ${
        pollOk
          ? 'The inbox poll works, so either nobody wrote or the Gmail filter stopped labelling: check the filter.'
          : 'The inbox poll failed.'
      }`,
      stale: true,
      days,
    };
  return {
    line: `Last mail stored: ${day} (${days === 0 ? 'less than a day ago' : `${String(days)} day(s) ago`}).`,
    stale: false,
    days,
  };
}
