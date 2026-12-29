import { describe, expect, it } from 'vitest';
import { fromOtherMembers, type ThreadVoice } from '../../src/inbox/thread-resolution.js';

const id = (v: string) => v;

describe('fromOtherMembers: the one thread inheritance', () => {
  const voices: ThreadVoice<string>[] = [
    { id: 'm1', threadId: 'T', says: [] },
    { id: 'm2', threadId: 'T', says: ['A'] },
    { id: 'm3', threadId: 'T', says: [] },
    { id: 'm4', threadId: 'U', says: ['B'] },
    { id: 'm5', threadId: 'U', says: ['B'] },
    { id: 'm6', threadId: 'V', says: ['A', 'C'] },
    { id: 'm7', threadId: 'V', says: [] },
  ];

  it('a member hears what the OTHERS of its thread say, not itself, older or newer alike', () => {
    const r = fromOtherMembers(voices, id);
    expect(r.get('m1')).toEqual(['A']);
    expect(r.get('m2')).toEqual([]);
    expect(r.get('m3')).toEqual(['A']);
    expect(r.get('m4')).toEqual(['B']); // m5 says it too
    expect(r.get('m7')).toEqual(['A', 'C']);
  });

  it('the answer does not depend on the order of the members', () => {
    const forward = fromOtherMembers(voices, id);
    const backward = fromOtherMembers([...voices].reverse(), id);
    for (const v of voices)
      expect([...(backward.get(v.id) ?? [])].sort()).toEqual([...(forward.get(v.id) ?? [])].sort());
  });
});
