/**
 * The autonomy policy: one table, enforced in code at the service boundary. A graph node cannot
 * opt out of it and the model is never asked whether something needs approval.
 *
 *  - auto:    the system may just do it
 *  - approve: a human decision is required first (an ApprovalRequest + interrupt)
 *  - never:   not possible by any path; asking for it is a bug and throws
 */
export const AUTONOMY_ACTIONS = [
  'draft_internal_note',
  'create_task',
  'plan_review',
  'send_external_message',
  'delete_anything',
  'draft_speaker_message',
  'chase_in_existing_thread',
  'thank_you_message',
  'draft_external_message',
] as const;
export type AutonomyAction = (typeof AUTONOMY_ACTIONS)[number];

export type AutonomyLevel = 'auto' | 'approve' | 'never';

/**
 * `satisfies Record<AutonomyAction, AutonomyLevel>` makes this exhaustive at compile time: add an
 * action to AUTONOMY_ACTIONS without an entry here (or an entry that is not an action) and
 * `npm run typecheck` / the build fails. Frozen, so no code can change a level at runtime.
 */
export const AUTONOMY_POLICY: Readonly<Record<AutonomyAction, AutonomyLevel>> = Object.freeze({
  draft_internal_note: 'auto',
  create_task: 'auto',
  plan_review: 'approve',
  // Nothing sends yet: the entry exists so M4/M5 inherit the rule instead of inventing one.
  send_external_message: 'approve',
  delete_anything: 'never',
  // Speakers agent (M3b): writing message text is switched off since 30 Dec 2026 (it was 'auto', all three rows). The
  // agent still says who is due and raises tasks; the organiser writes. This row is the switch: the graph asks it
  // before any model call and again before storing (writesMessages in agents/speakers/autonomy.ts).
  draft_speaker_message: 'never',
  // There is NO first_contact_message entry on purpose: the agent never writes the first message to a
  // speaker (a human does, by hand). That is a structural guarantee, not a policy that asks for approval:
  // see decideActions, SpeakerPipelineStore.upsertDraft and test/unit/speakers-no-first-contact.test.ts.
  // A sent message exists and the chase limit is not reached (decideActions enforces the limit).
  chase_in_existing_thread: 'never',
  // It goes to someone already in a sent thread.
  thank_you_message: 'never',
  // M4b, putting a message into Gmail as a DRAFT: switched off on 30 Dec 2026, so it has no implementation. The
  // mailbox is read-only and the code that did this is in parked/drafts/. It was 'auto'; 'never'
  // makes any path that still asks for it throw.
  draft_external_message: 'never',
} satisfies Record<AutonomyAction, AutonomyLevel>);

export class AutonomyViolationError extends Error {
  constructor(public readonly action: AutonomyAction) {
    super(`Action "${action}" is never allowed by the autonomy policy`);
    this.name = 'AutonomyViolationError';
  }
}

/**
 * Call this at the service boundary before doing `action`. Returns 'auto' (proceed) or 'approve'
 * (create an ApprovalRequest and wait); throws AutonomyViolationError for 'never'.
 *
 * There is deliberately no second parameter, flag, environment variable or config value that
 * changes the answer: the table is the only input.
 */
export function requireAutonomy(action: AutonomyAction): 'auto' | 'approve' {
  const level = AUTONOMY_POLICY[action];
  switch (level) {
    case 'auto':
      return 'auto';
    case 'approve':
      return 'approve';
    case 'never':
      throw new AutonomyViolationError(action);
    default: {
      const unreachable: never = level;
      throw new AutonomyViolationError(unreachable);
    }
  }
}
