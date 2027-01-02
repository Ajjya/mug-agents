import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * M7: the page has no write path of its own. Read here as a property of the code, beside the runtime check in
 * test/integration/web.test.ts (every write a POST makes happens inside the intake service; a GET makes none):
 *
 *  - nothing under src/web/ calls a repository's write method, EventAdmin, the note's or the receipt's write, the
 *    ledger, or declares a write;
 *  - the only services it calls are ProposalService, and Publications for the two writes that are not proposals (a
 *    text waits to be published; an output is published, there, then), each only by its public methods;
 *  - the Telegram bot holds no write either: it, too, only calls those two.
 */

const code = (f: string): string =>
  readFileSync(f, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');

const WRITE_CALL =
  /\.(?:insert|insertOne|insertMany|updateById|updateWithRetry|updateOne|updateMany|replaceOne|findOneAndUpdate|deleteOne|deleteMany|bulkWrite|patch|create|cancel|editIdentifiers|record)\s*\(/;
const WRITE_IMPORT =
  /from\s+['"][^'"]*(?:\/event-admin|\/note\/apply|\/organisation-admin|\/material|\/import-apply)\.js['"]/;
const WRITE_NAMES =
  /\b(?:declareWrite|applyNote|writeReceipt|saveIncoming|stageFile|takeFile|sweepStaged|EventAdmin|renameSync|writeFileSync|mkdirSync)\b/;

const files = (dir: string): string[] =>
  readdirSync(dir)
    .filter((n) => n.endsWith('.ts'))
    .map((n) => `${dir}/${n}`);

describe('the page and the bot have no write path of their own', () => {
  it.each([...files('src/web'), 'src/telegram/bot.ts'])('%s calls no write', (f) => {
    const c = code(f);
    expect(c).not.toMatch(WRITE_CALL);
    expect(c).not.toMatch(WRITE_IMPORT);
    expect(c).not.toMatch(WRITE_NAMES);
  });

  it('the controller writes only by calling the intake service: submitNote, submitReceipt, act', () => {
    const c = code('src/web/web.controller.ts');
    const calls = [...c.matchAll(/this\.intake\.(\w+)\(/g)].map((m) => m[1]);
    expect(new Set(calls)).toEqual(
      new Set([
        'get',
        'view',
        'open',
        'changedSince',
        'submitNote',
        'submitReceipt',
        'act',
        'process',
      ]),
    );
    // The publishing chat's two routes are the exceptions, and this is all they can call. Not `markPublished`, the
    // organiser's own way, which also takes what was never handed over.
    const direct = [...c.matchAll(/this\.publications\.(\w+)\(/g)].map((m) => m[1]);
    expect(direct.sort()).toEqual(['handOverFromChat', 'markPublishedFromChat', 'waiting']);
    // Its POST routes are exactly those three, and those two.
    const posts = [...c.matchAll(/@Post\('([^']+)'\)/g)].map((m) => m[1]);
    expect(posts.sort()).toEqual([
      'api/events/:id/handover',
      'api/events/:id/published',
      'api/notes',
      'api/proposals/:id/actions',
      'api/receipts',
    ]);
  });

  it('no route takes a file path', () => {
    const routes = [
      ...code('src/web/web.controller.ts').matchAll(/@(?:Get|Post)\('([^']*)'\)/g),
    ].map((m) => m[1] ?? '');
    for (const r of routes) expect(r).not.toMatch(/:(?:path|file|name)\b/);
  });
});
