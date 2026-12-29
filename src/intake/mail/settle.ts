import type { MailItem } from '../../domain/mail.schema.js';
import type { FieldsToApply } from '../note/apply.js';
import type { MailOutcome } from '../proposal.service.js';
import type { MailFactsRepository } from './facts.repository.js';

/**
 * M9: what a mail proposal's Write leaves on its facts. A declined fact keeps its state for good: the decline is the
 * state, the date and the proposal, no text (the wording lives once, on the fact's sources).
 */
export async function settleMailFacts(
  facts: Pick<MailFactsRepository, 'updateWithRetry'>,
  outcomes: readonly MailOutcome[],
  now: () => Date,
): Promise<void> {
  const at = now().toISOString();
  for (const o of outcomes)
    await facts.updateWithRetry(o.factId, (f) => ({
      state: o.state,
      ...(o.state === 'declined' ? { declinedAt: at, declinedOn: o.proposalId } : {}),
      history: [
        ...f.history,
        { at, what: `${o.state}${o.why ? `: ${o.why}` : ''} (proposal ${o.proposalId})` },
      ].slice(-50),
    }));
}

/**
 * The writer's input for a mail proposal: each item's paths are declared with its message and sentence (the first
 * message that stated it), in the ledger and on the value where the record keeps a source (capacity).
 */
export function mailToApply(input: {
  proposalId: string;
  eventId: string;
  surface: FieldsToApply['surface'];
  items: readonly MailItem[];
}): FieldsToApply {
  // The writer hands back the very items it was given: each is a mail item, with its sources.
  const first = (f: unknown) => {
    const s = (f as MailItem | undefined)?.sources[0];
    if (!s) throw new Error('a mail item with no source');
    return { messageId: s.messageId, quote: s.sentence };
  };
  const whole = first(input.items[0]);
  return {
    proposalId: input.proposalId,
    eventId: input.eventId,
    checkBase: false,
    via: 'mail',
    surface: input.surface,
    fields: input.items,
    whole: { kind: 'mail', ...whole },
    sourceOf: (f) => ({ kind: 'mail', ...first(f) }),
    fieldSourceOf: (f) => ({ kind: 'mail', ...first(f) }),
  };
}
