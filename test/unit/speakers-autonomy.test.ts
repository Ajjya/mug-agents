import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  messageAutonomyAction,
  needsApproval,
  writesMessages,
} from '../../src/agents/speakers/autonomy.js';
import { requireAutonomy } from '../../src/approvals/autonomy.js';
import {
  buildSpeakersHarness,
  inMemorySpeakerRepos,
  writingOn,
} from '../support/speakers-harness.js';
import { day, seed } from '../support/speakers-workflow-suite.js';
import { DRAFT_KINDS } from '../../src/domain/message.schema.js';

describe('speaker messages and the autonomy table', () => {
  it('chases and thank-yous each have their row; written, they need no approval', () => {
    expect(messageAutonomyAction('chase_reply')).toBe('chase_in_existing_thread');
    expect(messageAutonomyAction('chase_slides')).toBe('chase_in_existing_thread');
    expect(messageAutonomyAction('thank_you')).toBe('thank_you_message');
    for (const kind of DRAFT_KINDS) expect(needsApproval(kind, writingOn)).toBe(false);
  });
});

describe('writing messages is switched off', () => {
  it('the policy says so, and the app passes the real policy to the graph', () => {
    expect(writesMessages()).toBe(false);
    for (const kind of DRAFT_KINDS) expect(() => needsApproval(kind)).toThrow(/never allowed/);
    expect(readFileSync('src/agents/speakers/speakers.module.ts', 'utf8')).toMatch(
      /autonomy: requireAutonomy,/,
    );
  });

  it.each([
    ['on', 1, writingOn],
    ['off', 0, requireAutonomy],
  ] as const)(
    '%s: the same chase is due; messages written and models called: %i',
    async (_n, n, autonomy) => {
      const repos = inMemorySpeakerRepos();
      const h = buildSpeakersHarness(repos, { autonomy });
      const s = await seed(repos, [
        { name: 'Wendeline Gooseberry', status: 'confirmed', contacted: true },
      ]);
      const before = (await repos.messages.findByEventId(s.eventId)).items.length;
      const r = await h.service.run(s.eventId, { now: day('2026-11-16') });
      expect(r.status).toBe('completed');
      expect(r.decision?.actions.map((a) => a.kind)).toEqual(['chase_abstract']);
      expect(r.created).toHaveLength(n);
      expect(h.model.prompts).toHaveLength(n);
      expect((await repos.messages.findByEventId(s.eventId)).items).toHaveLength(before + n);
    },
  );
});
