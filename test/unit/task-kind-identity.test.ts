import { describe, expect, it } from 'vitest';
import {
  TASK_KINDS,
  TASK_KIND_IDENTITY,
  assertEveryKindHasIdentity,
  type TaskKind,
  type TaskKindIdentity,
} from '../../src/domain/task.schema.js';
import { EVENT_DISCRIMINATOR, type EventIdentifiedKind, taskKey } from '../../src/tasks/dedup.js';

describe('task kinds: every kind has an explicit identity, event or thread', () => {
  it('the table covers exactly the kinds, each with event or thread', () => {
    expect(Object.keys(TASK_KIND_IDENTITY).sort()).toEqual([...TASK_KINDS].sort());
    for (const k of TASK_KINDS) expect(['event', 'thread']).toContain(TASK_KIND_IDENTITY[k]);
  });

  it('the forms and expense reports are event-identified; information and other are thread-identified', () => {
    expect(TASK_KIND_IDENTITY.submit_form).toBe('event');
    expect(TASK_KIND_IDENTITY.reimbursement).toBe('event');
    expect(TASK_KIND_IDENTITY.provide_information).toBe('thread');
    expect(TASK_KIND_IDENTITY.other).toBe('thread');
  });

  it('a kind added without an identity does not compile', () => {
    type WithNewKind = TaskKind | 'new_kind';
    // @ts-expect-error the table has no identity for 'new_kind', so it is not a Record over every kind
    const table: Record<WithNewKind, TaskKindIdentity> = TASK_KIND_IDENTITY;
    expect(table).toBeDefined();
  });

  it('and throws at startup if one slipped through: missing, unknown or not event/thread', () => {
    expect(() => {
      assertEveryKindHasIdentity([...TASK_KINDS, 'new_kind'], TASK_KIND_IDENTITY);
    }).toThrow(/missing \["new_kind"\]/);
    expect(() => {
      assertEveryKindHasIdentity(['a'], { a: 'event', b: 'thread' });
    }).toThrow(/unknown \["b"\]/);
    expect(() => {
      assertEveryKindHasIdentity(['a'], { a: 'sometimes' });
    }).toThrow(/missing \["a"\]/);
    expect(() => {
      assertEveryKindHasIdentity(TASK_KINDS, TASK_KIND_IDENTITY);
    }).not.toThrow();
  });

  it('the dedup key uses the event only for event-identified kinds', () => {
    const e = 'a'.repeat(24);
    expect(taskKey('reimbursement', { threadId: 't1', eventId: e })).toBe(
      `mail:reimbursement:event:${e}`,
    );
    expect(taskKey('provide_information', { threadId: 't1', eventId: e })).toBe(
      'mail:provide_information:thread:t1',
    );
  });

  it('submit_form is keyed by which form, read from the text in code; undetermined keeps the thread key', () => {
    const e = 'a'.repeat(24);
    const key = (text: string) => taskKey('submit_form', { threadId: 't1', eventId: e, text });
    expect(key('Please fill out this event activation form prior to the event')).toBe(
      `mail:submit_form:event:${e}:activation`,
    );
    expect(key('https://mdb.link/mug-activation-form?x=1')).toBe(
      `mail:submit_form:event:${e}:activation`,
    );
    expect(key('Please submit your event Closing Form within 7 Days')).toBe(
      `mail:submit_form:event:${e}:closing`,
    );
    // Portuguese, though none is in the stored mail today.
    expect(key('Preencha o formulário de ativação do evento')).toBe(
      `mail:submit_form:event:${e}:activation`,
    );
    expect(key('Envie o formulário de encerramento')).toBe(`mail:submit_form:event:${e}:closing`);
    expect(key('Por favor, o formulário de fecho')).toBe(`mail:submit_form:event:${e}:closing`);
    // Neither, or both: not merged at event level.
    expect(key('Please fill in the Event Support Form')).toBe('mail:submit_form:thread:t1');
    expect(key('two separate forms for your event activation and closing')).toBe(
      'mail:submit_form:thread:t1',
    );
    // Words that only contain the stems do not count.
    expect(EVENT_DISCRIMINATOR.submit_form('the enclosing envelope')).toBeNull();
  });

  it('an event-identified kind without a discriminator rule does not compile', () => {
    // @ts-expect-error reimbursement is event-identified, so the table must have a rule for it
    const table: Record<EventIdentifiedKind, (text: string) => string | null> = {
      submit_form: EVENT_DISCRIMINATOR.submit_form,
    };
    expect(table).toBeDefined();
  });
});
