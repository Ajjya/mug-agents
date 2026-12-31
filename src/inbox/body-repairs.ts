import { isStringifiedNothing } from '../domain/inbox.schema.js';
import type { InboxConfig } from './inbox.config.js';
import { prepareBody } from './normalise.js';
import { postalAddresses, redactForTriage } from './redact.js';
import type { InboundMessagesRepository } from './repositories.js';

interface RepairBodiesReport {
  /** Stored messages looked at. */
  considered: number;
  /** Messages whose stored body normalisation would change (changed, when `written`). */
  wouldChange: number;
  /** Of those, how many the INBOX_BODY_MAX_CHARS cap would cut. */
  wouldTruncate: number;
  /** Characters of body that would go. */
  charsRemoved: number;
  alreadyNormalised: number;
  /** A stored body that is the string "undefined" or "null": it needs a re-fetch, not a repair. Left alone. */
  leftAloneBadBody: number;
  /**
   * Every stored message this command CANNOT repair, named: its id and Gmail id, and why. Normalisation works on
   * the stored text, so a message whose original body was never stored (the string "undefined", or nothing at
   * all) can only be recovered by re-fetching it from Gmail. No subject or address is printed.
   */
  unrepairable: { id: string; gmailId: string; reason: string }[];
  /** Messages whose quoted reply history was (or would be) split off into `bodyFull`. */
  split: number;
  /** Characters of quoted history moved out of `bodyText` by the split, all messages together. */
  charsMovedOut: number;
  /**
   * The five longest stored bodies AFTER the run (what they would be, on a dry run): ids and lengths only, so
   * the output alone shows whether the split happened. Bodies sitting at the cap mean it did not.
   */
  longestAfter: { id: string; gmailId: string; length: number; truncated: boolean }[];
  written: boolean;
}

/** Repairs of STORED message bodies, by hand from the inbox CLI. No Gmail, no model: nothing is refetched. */
export class BodyRepairs {
  constructor(
    private readonly deps: {
      inbound: InboundMessagesRepository;
      config: InboxConfig;
    },
  ) {}

  /**
   * Applies the ingestion body pipeline (split quoted history, normalise, cap) to STORED messages
   * (`inbox repair-bodies`); the uncut text goes to `bodyFull`, which is never overwritten once set (the
   * earliest original wins). A dry run (the default) counts and
   * writes nothing; `write: true` is required to change a document, and only the body and what is derived from
   * it (redacted text, snippet, truncation flag) are rewritten: never the triage result, so run `retriage` after
   * if the new input should be triaged. Idempotent: normalising normalised text changes nothing.
   */
  async repairBodies(options: { write?: boolean } = {}): Promise<RepairBodiesReport> {
    const report: RepairBodiesReport = {
      considered: 0,
      wouldChange: 0,
      wouldTruncate: 0,
      charsRemoved: 0,
      alreadyNormalised: 0,
      leftAloneBadBody: 0,
      unrepairable: [],
      split: 0,
      charsMovedOut: 0,
      longestAfter: [],
      written: options.write === true,
    };
    const lengths: RepairBodiesReport['longestAfter'] = [];
    const { config } = this.deps;
    for (const m of await this.deps.inbound.findRecent(100_000)) {
      report.considered++;
      const raw = await this.deps.inbound.getRawBody(m._id);
      if (raw === null) continue;
      if (isStringifiedNothing(raw)) {
        report.leftAloneBadBody++;
        report.unrepairable.push({
          id: m._id,
          gmailId: m.gmailId,
          reason: `the stored body is the string "${raw.trim()}": the original was never stored, re-fetch it from Gmail`,
        });
        continue;
      }
      if (raw.trim() === '') {
        report.unrepairable.push({
          id: m._id,
          gmailId: m.gmailId,
          reason:
            'the stored body is empty (an HTML-only or unreadable message whose text was never stored): re-fetch it from Gmail',
        });
        continue;
      }
      // The same pipeline as ingestion: split, THEN normalise, THEN cap.
      const n = prepareBody(raw, config.bodyMaxChars);
      // The truncated flag is sticky. A body an earlier run cut to exactly the cap is no longer OVER the cap, so
      // normalising it again says "not cut"; that is about this pass, not about the message. Only a split clears
      // the flag: the history it removed is where the cut was, and the newest message is then whole.
      const truncated = n.truncated || (n.full === undefined && m.bodyTruncated === true);
      if (n.full === undefined && n.text === raw && m.bodyTruncated === truncated) {
        report.alreadyNormalised++;
        lengths.push({
          id: m._id,
          gmailId: m.gmailId,
          length: raw.length,
          truncated: m.bodyTruncated,
        });
        continue;
      }
      report.wouldChange++;
      if (n.full !== undefined) {
        report.split++;
        report.charsMovedOut += n.quotedChars ?? 0;
      }
      if (n.truncated) report.wouldTruncate++;
      report.charsRemoved += raw.length - n.text.length;
      lengths.push({
        id: m._id,
        gmailId: m.gmailId,
        length: n.text.length,
        truncated,
      });
      if (options.write !== true) continue;
      const redacted = redactForTriage(n.text, config.triageMaxChars);
      await this.deps.inbound.repairBody(m._id, {
        bodyText: n.text,
        bodyRedacted: redacted,
        bodySnippet: redacted.slice(0, 200),
        bodyTruncated: truncated,
        ...(n.full === undefined ? {} : { bodyFull: n.full }),
      });
    }
    report.longestAfter = lengths.sort((a, b) => b.length - a.length).slice(0, 5);
    return report;
  }

  /**
   * M9: reads, in code, the postal addresses that redaction masked in STORED messages that have not had them read
   * (`postalAddresses` absent), from the stored body through the same steps as ingestion. A dry run (the default)
   * counts; `write: true` stores them. Nothing is sent anywhere; the redacted body is not touched.
   */
  async backfillAddresses(
    options: { write?: boolean } = {},
  ): Promise<{ considered: number; withAddresses: number; addresses: number; written: boolean }> {
    const report = {
      considered: 0,
      withAddresses: 0,
      addresses: 0,
      written: options.write === true,
    };
    for (const m of await this.deps.inbound.findRecent(100_000)) {
      if (m.postalAddresses !== undefined) continue;
      const raw = await this.deps.inbound.getRawBody(m._id);
      if (raw === null) continue;
      report.considered++;
      const found = postalAddresses(raw);
      if (found.length > 0) {
        report.withAddresses++;
        report.addresses += found.length;
      }
      if (options.write === true) await this.deps.inbound.update(m._id, { postalAddresses: found });
    }
    return report;
  }
}
