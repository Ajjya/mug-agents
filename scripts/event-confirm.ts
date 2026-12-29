import { createReadStream, openSync } from 'node:fs';
import { createInterface, type Interface } from 'node:readline';
import type { Proposal } from '../src/events/import-plan.js';

/**
 * The organiser's answers. Questions are read from the TERMINAL, even when stdin carries pasted text (intake), via
 * /dev/tty. Where there is no terminal at all, there is nobody to confirm: every proposal is printed and NOTHING is
 * written. Never a "yes to all": each field is its own answer.
 */
export class Confirmer {
  private rl: Interface | undefined;
  readonly interactive: boolean;

  constructor() {
    if (process.env['EVENT_NO_TTY'] === '1') {
      this.interactive = false;
      return;
    }
    if (process.stdin.isTTY) {
      this.rl = createInterface({ input: process.stdin, output: process.stderr });
    } else {
      // stdin carries the pasted text: ask at the terminal itself. /dev/tty can exist and still not open (no
      // controlling terminal), so open it here, synchronously, where the failure can be caught.
      let fd: number | undefined;
      try {
        fd = openSync('/dev/tty', 'r');
      } catch {
        fd = undefined;
      }
      if (fd !== undefined)
        this.rl = createInterface({ input: createReadStream('', { fd }), output: process.stderr });
    }
    this.interactive = this.rl !== undefined;
  }

  private async ask(q: string): Promise<string> {
    return (await this.raw(q)).toLowerCase();
  }

  private async raw(q: string): Promise<string> {
    const rl = this.rl;
    if (!rl) return '';
    return await new Promise((resolve) => {
      rl.question(q, (a) => {
        resolve(a.trim());
      });
    });
  }

  /**
   * Text the organiser types, case kept (a description, a merchant name copied from the receipt). Empty input gives
   * `fallback` when there is one, else undefined. Without a terminal: undefined.
   */
  async text(q: string, fallback?: string): Promise<string | undefined> {
    if (!this.interactive) return undefined;
    const a = await this.raw(`${q}${fallback ? ` [${fallback}]` : ''} `);
    return a === '' ? fallback : a;
  }

  /** y/n. */
  async yes(q: string): Promise<boolean> {
    if (!this.interactive) return false;
    for (;;) {
      const a = await this.ask(`${q} [y/n] `);
      if (a === 'y' || a === 'yes') return true;
      if (a === 'n' || a === 'no') return false;
    }
  }

  /** The option number chosen (1-based), or undefined for skip. */
  async pick(q: string, count: number): Promise<number | undefined> {
    if (!this.interactive) return undefined;
    for (;;) {
      const a = await this.ask(`${q} [1-${String(count)}, s to skip] `);
      if (a === 's' || a === 'skip') return undefined;
      const n = Number(a);
      if (Number.isInteger(n) && n >= 1 && n <= count) return n;
    }
  }

  close(): void {
    this.rl?.close();
  }
}

const clip = (s: string, n = 400): string => (s.length > n ? `${s.slice(0, n)}…` : s);

export function printProposal(p: Proposal, n: number, total: number): void {
  console.log('');
  console.log(`[${String(n)}/${String(total)}] ${p.group} — ${p.label}`);
  if (p.note) console.log(`    note: ${p.note}`);
  p.options.forEach((o, i) => {
    const tag = p.options.length > 1 ? `  (${String(i + 1)}) ` : '    ';
    console.log(`${tag}${clip(o.display).replace(/\n/g, '\n        ')}`);
    for (const s of o.sources)
      console.log(`        from paragraph ${String(s.paragraph + 1)}: "${clip(s.line, 200)}"`);
  });
}

/** Walks the proposals; returns, per proposal key, the chosen option index (0-based). */
export async function confirmAll(
  proposals: readonly Proposal[],
  confirmer: Confirmer,
): Promise<Map<string, number>> {
  const chosen = new Map<string, number>();
  let n = 0;
  for (const p of proposals) {
    n++;
    printProposal(p, n, proposals.length);
    if (p.options.length === 0) continue;
    if (p.options.length === 1) {
      if (await confirmer.yes('    accept?')) chosen.set(p.key, 0);
    } else {
      const k = await confirmer.pick('    which?', p.options.length);
      if (k !== undefined) chosen.set(p.key, k - 1);
    }
  }
  return chosen;
}
