import type { OrganisationKind } from '../../domain/organisation.schema.js';
import type { ProposedField, Question } from '../../domain/telegram.schema.js';
import { KIND_LABEL } from './proposal.js';
import { coHostsReplaced } from './retract.js';

/**
 * M6: what the note leaves open, as questions, ONE at a time. A question is asked only when neither the note nor the
 * record holds the answer, and it is a proposal answered with one tap ("6:30 -> 18:30? Yes / 06:30"), never a request
 * to type. Pure: the bot stores the questions on the note and calls `answer` with the tapped option.
 *
 *  - an organisation the note names that is not stored: create it? then, only if yes, of what kind;
 *  - a list (co-hosts, talks, a person's details) that already holds others: does this join them or replace them;
 *  - words that may not be what they look like: a title or only a topic, a company or a second speaker,
 *    a speaker or a title;
 *  - a span that reads two ways ("6:30", "03/04"): the first reading is proposed, the other offered.
 *
 * And, first of all (16 Dec), two guards that stop harm:
 *  - a value whose clause says "not", "no longer", "only", "instead"...: is it being added, or no longer so? It is
 *    never written before that is answered Added. No longer drops it here; for a note, the intake service then
 *    proposes the retraction it means (M8, retract.ts). Mail does not retract, and its answer says so;
 *  - a name not stored but close to a stored organisation: is it that one? asked before a new one is offered.
 */

const KINDS_FOR: Record<'venue' | 'coHost', OrganisationKind[]> = {
  venue: ['venue', 'company', 'user_group', 'sponsor'],
  coHost: ['user_group', 'company', 'venue', 'sponsor'],
};

const LIST_NAME: Partial<Record<ProposedField['key'], string>> = {
  coHost: 'co-hosts',
  speaker: 'speakers',
  contactDetail: 'details for this person',
};

export function questionsFor(fields: readonly ProposedField[], offset = 0): Question[] {
  const qs: Question[] = [];
  const asked = new Set<string>();
  fields.forEach((f, j) => {
    const i = j + offset;
    // One question per span: the notes-line offers made from a held span follow its answer.
    if (f.heldFor && !asked.has(f.span)) {
      asked.add(f.span);
      qs.push({
        kind: 'polarity',
        field: i,
        prompt: `Your note says "${f.heldFor}" near "${f.span}". Is it being added, or is it no longer so?\nAdded means: ${f.display}.`,
        options: [
          { label: 'Added', value: 'added' },
          { label: 'No longer', value: 'no_longer' },
          { label: 'Neither', value: 'neither' },
        ],
      });
    }
    if (f.nearOrgs && f.nearOrgs.length > 0 && (f.key === 'venue' || f.key === 'coHost')) {
      const one = f.nearOrgs.length === 1 ? f.nearOrgs[0] : undefined;
      qs.push({
        kind: 'same_org',
        field: i,
        prompt: one
          ? `"${f.value}" is not a stored organisation, but ${one.name} is. Is it the same?`
          : `"${f.value}" is not a stored organisation, but these are close. Is it one of them?`,
        options: [
          ...f.nearOrgs.map((o) => ({
            label: one ? `Yes, ${o.name}` : o.name,
            value: o.id,
          })),
          { label: one ? 'No, a different one' : 'None of them', value: 'new' },
        ],
      });
    }
    if (f.unknownOrg && (f.key === 'venue' || f.key === 'coHost')) {
      qs.push({
        kind: 'create_org',
        field: i,
        prompt: `"${f.value}" is not a stored organisation. Add it, as ${f.key === 'venue' ? "this event's venue" : 'a co-host'}?`,
        options: [
          { label: 'Yes, add it', value: 'yes' },
          { label: 'No', value: 'no' },
        ],
      });
      if (!f.orgKind)
        qs.push({
          kind: 'org_kind',
          field: i,
          prompt: `What is ${f.value}?`,
          options: KINDS_FOR[f.key].map((k) => ({ label: KIND_LABEL[k], value: k })),
        });
    }
    if (f.listOthers && f.listOthers.length > 0 && !f.listMode && LIST_NAME[f.key] !== undefined)
      qs.push({
        kind: 'list_mode',
        field: i,
        prompt: `The event's ${LIST_NAME[f.key] ?? 'list'} already: ${f.listOthers.join(', ')}. Does ${f.value} join ${f.listOthers.length === 1 ? 'it' : 'them'} or replace ${f.listOthers.length === 1 ? 'it' : 'them'}?`,
        options: [
          { label: 'Joins', value: 'join' },
          {
            label: f.key === 'speaker' ? 'Replaces (their talks leave this event)' : 'Replaces',
            value: 'replace',
          },
        ],
      });
    if (f.unlikely)
      qs.push({
        kind: 'unlikely',
        field: i,
        prompt: `"${f.span}" -> ${f.display}? That is far more than a meetup usually holds. Is it right?`,
        options: [
          { label: `Yes, ${f.value}`, value: 'yes' },
          { label: 'No, leave it out', value: 'no' },
        ],
      });
    if (f.doubt)
      qs.push({
        kind: 'doubt',
        field: i,
        prompt: {
          topic: `"${f.value}": is that the title of the talk, or only what it is about?`,
          company: `"${f.value}": is that the company the speaker works for?`,
          speaker: `"${f.value}": is that a new speaker, or the title of the talk?`,
        }[f.doubt],
        options: {
          topic: [
            { label: 'The title', value: 'yes' },
            { label: 'Only the topic', value: 'no' },
          ],
          company: [
            { label: 'Yes, their company', value: 'yes' },
            { label: 'No, leave it out', value: 'no' },
          ],
          speaker: [
            { label: 'A speaker', value: 'yes' },
            { label: 'Not a person', value: 'no' },
          ],
        }[f.doubt],
      });
    if (f.alternatives && f.alternatives.length > 1) {
      const [first, ...rest] = f.alternatives;
      qs.push({
        kind: 'choice',
        field: i,
        prompt: `"${f.span}" -> ${first?.display ?? ''}?`,
        options: [
          { label: `Yes, ${first?.display ?? ''}`, value: first?.value ?? '' },
          ...rest.map((a) => ({ label: a.display, value: a.value })),
        ],
      });
    }
  });
  return qs;
}

/** The next question to ask, or undefined when none is left. A kind is asked only once creating it was answered yes. */
export function nextQuestion(
  fields: readonly ProposedField[],
  questions: readonly Question[],
): number | undefined {
  const i = questions.findIndex((q) => {
    if (q.answer !== undefined) return false;
    const f = fields[q.field];
    if (f?.dropped) return false;
    if ((q.kind === 'create_org' || q.kind === 'org_kind') && !f?.unknownOrg) return false;
    if (q.kind === 'list_mode' && !(f?.listOthers && f.listOthers.length > 0)) return false;
    if (q.kind === 'org_kind') {
      const create = questions.find((c) => c.kind === 'create_org' && c.field === q.field);
      if (create?.answer !== 'yes') return false;
    }
    return true;
  });
  return i < 0 ? undefined : i;
}

/** The tapped option, applied: the question gets its answer and the field what it means. Setting it twice is once. */
export function answer(
  fields: readonly ProposedField[],
  questions: readonly Question[],
  qi: number,
  value: string,
): { fields: ProposedField[]; questions: Question[]; note?: string } {
  const q = questions[qi];
  const outQ = questions.map((x, j) => (j === qi ? { ...x, answer: value } : x));
  if (!q || !q.options.some((o) => o.value === value))
    return { fields: [...fields], questions: [...questions] };
  if (q.kind === 'polarity') return polarity(fields, outQ, q, value);
  if (q.kind === 'same_org') return sameOrg(fields, outQ, q, value);
  if (q.kind === 'which') return which(fields, outQ, q, value);
  if (q.kind === 'list_mode' && value === 'replace') {
    // M8: Replaces lists what disappears, each co-host that goes on its own line, before Write.
    const f = fields[q.field];
    const gone = f ? coHostsReplaced(f, true) : [];
    if (gone.length > 0) {
      const outF = fields.map((g, j) =>
        j === q.field
          ? {
              ...g,
              listMode: 'replace' as const,
              confirmed: true,
              display: `${g.display} (replaces ${g.listOthers?.join(', ') ?? ''})`,
            }
          : g,
      );
      return { fields: [...outF, ...gone], questions: outQ };
    }
  }
  if (q.kind === 'unlikely' || q.kind === 'doubt') {
    const right = value === 'yes';
    const f = fields[q.field];
    return {
      fields: fields.map((g, j) =>
        j !== q.field
          ? g
          : right
            ? { ...g, confirmed: true }
            : { ...g, dropped: true, confirmed: false },
      ),
      questions: outQ,
      ...(right || !f ? {} : { note: notTaken(f) }),
    };
  }
  if (q.kind === 'choice') {
    const f = fields[q.field];
    const alt = f?.alternatives?.find((a) => a.value === value);
    if (f?.key === 'startTime' && alt) {
      // A reading that is a range is two facts: the end time is confirmed with the start.
      const end: ProposedField[] = alt.end
        ? [
            {
              key: 'endTime',
              span: f.span,
              value: alt.end.value,
              display: `end time: ${alt.end.value}`,
              confirmed: true,
              ...(alt.end.replaces ? { replaces: alt.end.replaces } : {}),
            },
          ]
        : [];
      const outF = fields.map((g, j) =>
        j === q.field ? { ...g, value, confirmed: true, display: `start time: ${value}` } : g,
      );
      return { fields: [...outF, ...end], questions: outQ };
    }
  }
  const outF = fields.map((f, j) => {
    if (j !== q.field) return f;
    switch (q.kind) {
      case 'create_org': {
        if (value === 'no') return { ...f, dropped: true, confirmed: false };
        // With its kind already known (from the note), yes is the whole confirmation.
        return f.orgKind ? { ...f, confirmed: true, display: createdDisplay(f, f.orgKind) } : f;
      }
      case 'org_kind': {
        const kind = value as OrganisationKind;
        return { ...f, orgKind: kind, confirmed: true, display: createdDisplay(f, kind) };
      }
      case 'list_mode':
        return {
          ...f,
          listMode: value as 'join' | 'replace',
          confirmed: true,
          display: `${f.display} (${value === 'join' ? 'joins' : 'replaces'} ${f.listOthers?.join(', ') ?? ''})`,
        };
      case 'choice': {
        const alt = f.alternatives?.find((a) => a.value === value);
        const label = f.display.slice(0, f.display.indexOf(':') + 1);
        return { ...f, value, confirmed: true, display: `${label} ${alt?.display ?? value}` };
      }
      default:
        return f;
    }
  });
  return { fields: outF, questions: outQ };
}

/** What a No leaves out, and how to send what was meant. */
function notTaken(f: ProposedField): string {
  if (f.doubt === 'topic')
    return `"${f.value}" not taken as the title. When there is one, send: talk 1 is "<title>", by <name>.`;
  if (f.doubt === 'company')
    return `"${f.value}" not taken as a company. If it is a second speaker, send: talk 1, speakers <full name> and <full name>.`;
  if (f.doubt === 'speaker')
    return `"${f.value}" not taken as a speaker. If it is the title, send: talk ${String(f.talk ?? 1)} is "${f.value}", by <name>.`;
  return `"${f.span}" not taken as the capacity. Send the right number as a new note.`;
}

/** Added: held no longer, and the value goes on as any other. No longer, Neither: dropped, with what it held. */
function polarity(
  fields: readonly ProposedField[],
  questions: Question[],
  q: Question,
  value: string,
): { fields: ProposedField[]; questions: Question[]; note?: string } {
  const main = fields[q.field];
  if (!main) return { fields: [...fields], questions };
  const outF = fields.map((f, j) => {
    if (!f.heldFor || f.span !== main.span) return f;
    if (value === 'added') {
      const { heldFor: _h, ...rest } = f;
      // The answer confirms the value itself; a notes-line offer made from it stays an offer to tick.
      return j === q.field && !f.unknownOrg && !f.nearOrgs ? { ...rest, confirmed: true } : rest;
    }
    return { ...f, dropped: true, confirmed: false };
  });
  const note =
    value === 'no_longer'
      ? `"${main.span}": no longer so. Nothing was removed: a note cannot retract a fact yet, so the record still says what it said.`
      : value === 'neither'
        ? `"${main.span}": not taken.`
        : undefined;
  return { fields: outF, questions, ...(note ? { note } : {}) };
}

/** M8: which speaker a shared first name means. The chosen one's decline stays, ticked; the others go. */
function which(
  fields: readonly ProposedField[],
  questions: Question[],
  q: Question,
  value: string,
): { fields: ProposedField[]; questions: Question[]; note?: string } {
  const main = fields[q.field];
  if (!main) return { fields: [...fields], questions };
  const ids = new Set(q.options.map((o) => o.value));
  const outF = fields.map((f) => {
    if (f.key !== 'speakerDeclined' || f.span !== main.span || !ids.has(f.refId ?? '')) return f;
    return f.refId === value
      ? { ...f, confirmed: true }
      : { ...f, dropped: true, confirmed: false };
  });
  return {
    fields: outF,
    questions,
    ...(value === 'none' ? { note: `"${main.span}": none of them; nothing written.` } : {}),
  };
}

/** A stored organisation chosen: the field names it, and nothing new is created. "new": the new-organisation questions. */
function sameOrg(
  fields: readonly ProposedField[],
  questions: Question[],
  q: Question,
  value: string,
): { fields: ProposedField[]; questions: Question[]; note?: string } {
  const f = fields[q.field];
  const org = f?.nearOrgs?.find((o) => o.id === value);
  if (!f || !org) return { fields: [...fields], questions };
  const role = f.key === 'venue' ? 'venue' : 'co-host';
  if (org.already) {
    const outF = fields.map((x, j) =>
      j === q.field ? { ...x, dropped: true, confirmed: false } : x,
    );
    return {
      fields: outF,
      questions,
      note: `"${f.span}" is ${org.name}, already this event's ${role}: nothing to write.`,
    };
  }
  const { unknownOrg: _u, orgKind: _k, listOthers, listMode, ...rest } = f;
  const others = (listOthers ?? []).filter((n) => n !== org.name);
  const named: ProposedField = {
    ...rest,
    value: org.name,
    refId: org.id,
    display: `${role}: ${org.name} (the stored organisation)`,
    confirmed: !f.heldFor,
    ...(others.length > 0 ? { listOthers: others, ...(listMode ? { listMode } : {}) } : {}),
  };
  return { fields: fields.map((x, j) => (j === q.field ? named : x)), questions };
}

function createdDisplay(f: ProposedField, kind: OrganisationKind): string {
  const role = f.key === 'venue' ? 'venue' : 'co-host';
  return `${role}: ${f.value} (a new organisation, ${KIND_LABEL[kind]})`;
}
