import { spawn } from 'node:child_process';
import { join } from 'node:path';
import type { DeckPlan, PlannedTalk } from './deck-plan.js';

/** What tools/deck/deck.py refused, or why it could not run. Nothing was written. */
export class DeckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeckError';
  }
}

export interface DeckConfig {
  DECK_KIT: string;
  DECK_KIT_SHA256: string;
  DECK_PYTHON: string;
  DECK_SOFFICE: string;
  DECK_OUTPUT_DIR: string;
}

export interface SlideReport {
  key: string;
  built: boolean;
  problems: string[];
  /** From `build`, for a slide that was made: the words on it. */
  words?: string[];
}
/** One slide of a deck as it was drawn: the image's file name, and the words on the slide, in order. */
export interface DrawnPage {
  file: string;
  words: string[];
}
export interface ProofLine {
  font: string;
  text: string;
  computed: number;
  rendered: number | null;
  ok: boolean;
}

/** The families the kit sets visible text in, and the one it sets a space in. */
const KIT_FAMILIES = [
  'Special Gothic',
  'Special Gothic Medium',
  'Special Gothic Condensed One',
  'Special Gothic Expanded One',
  'Lexend Deca Light',
];

/** One call of tools/deck/deck.py: the request on stdin, the answer on stdout. */
export class DeckTool {
  constructor(
    private readonly config: DeckConfig,
    private readonly root: string,
  ) {}

  async fonts(out: string): Promise<string[]> {
    return (await this.call<{ files: string[] }>('fonts', { out, families: KIT_FAMILIES })).files;
  }
  async prove(): Promise<ProofLine[]> {
    return (
      await this.call<{ lines: ProofLine[] }>('prove', { soffice: this.path('DECK_SOFFICE') })
    ).lines;
  }
  async check(plan: DeckPlan): Promise<SlideReport[]> {
    return (await this.call<{ slides: SlideReport[] }>('check', { plan: this.request(plan) }))
      .slides;
  }
  async build(plan: DeckPlan, out: string): Promise<SlideReport[]> {
    return (await this.call<{ slides: SlideReport[] }>('build', { plan: this.request(plan), out }))
      .slides;
  }
  async render(deck: string, out: string): Promise<DrawnPage[]> {
    return (
      await this.call<{ pages: DrawnPage[] }>('render', {
        soffice: this.path('DECK_SOFFICE'),
        deck,
        out,
      })
    ).pages;
  }

  path(key: 'DECK_KIT' | 'DECK_PYTHON' | 'DECK_SOFFICE'): string {
    const p = this.config[key];
    return p.startsWith('/') ? p : join(this.root, p);
  }

  /** The record's repository-relative files, absolute for the tool. */
  private request(plan: DeckPlan): object {
    const abs = (p: string): string => join(this.root, p);
    const { logo, venueLogo, ...opening } = plan.opening;
    const talks = plan.slides
      .flatMap((s) => (s.talk ? [s.talk] : []))
      .map((t: PlannedTalk) => ({
        ...t,
        ...(t.logo ? { logo: abs(t.logo) } : {}),
        speakers: t.speakers.map((sp) => ({
          ...sp,
          ...(sp.photo ? { photo: abs(sp.photo) } : {}),
        })),
      }));
    return {
      opening: {
        ...opening,
        ...(logo ? { logo: abs(logo) } : {}),
        ...(venueLogo ? { venueLogo: abs(venueLogo) } : {}),
      },
      talks,
    };
  }

  private async call<T>(command: string, request: object): Promise<T> {
    const script = join(this.root, 'tools', 'deck', 'deck.py');
    const python = this.path('DECK_PYTHON');
    const { code, out, err } = await new Promise<{ code: number | null; out: string; err: string }>(
      (resolve, reject) => {
        const p = spawn(python, [script, command], { timeout: 240_000 });
        let out = '';
        let err = '';
        p.stdout.on('data', (b: Buffer) => (out += b.toString('utf8')));
        p.stderr.on('data', (b: Buffer) => (err += b.toString('utf8')));
        p.on('error', (e) => {
          reject(
            new DeckError(
              `The deck tool's Python (${python}) could not start: ${e.message}. Set it up as docs/outputs.md, "The event deck", says.`,
            ),
          );
        });
        // A tool that dies before reading its request closes the pipe; its exit code says why.
        p.stdin.on('error', () => undefined);
        p.on('close', (code) => {
          resolve({ code, out, err });
        });
        p.stdin.end(
          JSON.stringify({
            kit: this.path('DECK_KIT'),
            kitSha256: this.config.DECK_KIT_SHA256,
            ...request,
          }),
        );
      },
    );
    if (code !== 0)
      throw new DeckError(
        `The deck tool failed (${command}): ${err.trim().split('\n').at(-1) ?? 'no reason given'}`,
      );
    const answer = JSON.parse(out) as T & { error?: string };
    if (answer.error !== undefined) throw new DeckError(answer.error);
    return answer;
  }
}
