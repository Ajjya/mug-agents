import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  extractSpeaker,
  inferIntakeKind,
  maskForIntake,
  speakerIntakeSchema,
  type SpeakerIntake,
} from '../../src/events/speaker-intake.js';
import type { StructuredCall } from '../../src/llm/structured.js';

/** A fictional speaker message, shaped like the ones that arrive on LinkedIn. */
const MESSAGE = `Hi! Happy to speak. Details below.

Title: Indexes and Why They Matter
Language: English
Abstract: Indexes are a promise you make to your future queries. This talk keeps that promise.
About me: Perpetua tends large collections and small teams, and writes about it.
LinkedIn: https://www.linkedin.com/in/perpetua-quill/
Duration: 30 minutes
You can reach me at perpetua@quill.invalid or +351 912 345 678.`;

const NULLS: SpeakerIntake = {
  name: null,
  affiliation: null,
  language: null,
  title: null,
  abstract: null,
  about_the_author: null,
  linkedin: null,
  duration: null,
};

const text = maskForIntake(MESSAGE);
const check = (v: Partial<SpeakerIntake>) =>
  speakerIntakeSchema(text).safeParse({ ...NULLS, ...v });

describe('speaker intake: every extracted value is a verbatim span', () => {
  it('accepts values copied exactly', () => {
    const r = check({
      title: 'Indexes and Why They Matter',
      about_the_author: 'Perpetua tends large collections and small teams, and writes about it.',
      linkedin: 'https://www.linkedin.com/in/perpetua-quill/',
      duration: '30 minutes',
    });
    expect(r.success).toBe(true);
  });

  it('refuses a bio with one word changed', () => {
    const r = check({
      about_the_author: 'Perpetua tends large collections and small teams, and talks about it.',
    });
    expect(r.success).toBe(false);
  });

  it('refuses a title whose case was tidied: case is content', () => {
    expect(check({ title: 'Indexes And Why They Matter' }).success).toBe(false);
  });

  it('refuses an invented LinkedIn URL', () => {
    expect(check({ linkedin: 'https://www.linkedin.com/in/perpetua-q/' }).success).toBe(false);
  });

  it('refuses a LinkedIn field that is not a LinkedIn URL, even if it is in the text', () => {
    expect(check({ linkedin: 'Indexes and Why They Matter' }).success).toBe(false);
  });

  it('never carries an email address: masked before sending, and refused in an answer', () => {
    expect(text).not.toContain('perpetua@quill.invalid');
    expect(text).toContain('[email]');
    expect(text).toContain('[phone]');
    const leaky = speakerIntakeSchema(MESSAGE).safeParse({
      ...NULLS,
      name: 'perpetua@quill.invalid',
    });
    expect(leaky.success).toBe(false);
  });

  it('a field not in the text comes back empty, and empty is fine', async () => {
    const stub: StructuredCall = <T>(schema: z.ZodType<T>) =>
      Promise.resolve({
        value: schema.parse({ ...NULLS, title: 'Indexes and Why They Matter' }),
        calls: [],
        model: { provider: 'ollama', model: 'stub' } as never,
      });
    const r = await extractSpeaker(stub, MESSAGE);
    expect(r.value.title).toBe('Indexes and Why They Matter');
    expect(r.value.affiliation).toBeNull();
    expect(r.value.name).toBeNull();
  });

  it('infers the kind in code, and says why', () => {
    expect(inferIntakeKind(MESSAGE).kind).toBe('speaker');
    expect(inferIntakeKind('The room holds 60 people; the address is Rua X 1.').kind).toBe('venue');
  });
});
