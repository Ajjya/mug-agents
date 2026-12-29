/**
 * Pre-commit: the bank-detail scan over the STAGED tree, i.e. exactly what this commit would hold. The working-tree
 * and history scans live in test/unit/no-bank-details.test.ts and run with `npm run verify`; this one stands between
 * verify and push, because a file committed after the last verify run was never scanned (db3de4d).
 *
 * One check, kept fast: every non-binary blob in the index, read through one `git cat-file --batch`. Plain JavaScript
 * that imports the detector's TypeScript source directly (Node strips the types): no build step before a commit.
 * Prints the paths that match, never the matched text.
 */
import { spawnSync } from 'node:child_process';
import { BINARY_PATH, findBankDetails } from '../../src/privacy/bank-details.ts';

const index = spawnSync('git', ['ls-files', '--stage', '-z'], { encoding: 'utf8' });
if (index.status !== 0) {
  console.error('bank-detail check: could not read the index');
  process.exit(1);
}
const entries = index.stdout
  .split('\0')
  .filter((e) => e !== '')
  .map((e) => {
    const [meta, path] = e.split('\t');
    const [mode, sha] = (meta ?? '').split(' ');
    return { mode, sha, path: path ?? '' };
  })
  // 160000 is a submodule, 120000 a symlink: neither holds text of its own.
  .filter((e) => e.mode !== '160000' && e.mode !== '120000' && !BINARY_PATH.test(e.path));

const out = spawnSync('git', ['cat-file', '--batch'], {
  input: entries.map((e) => e.sha).join('\n') + '\n',
  maxBuffer: 1 << 30,
}).stdout;

const offenders = [];
let at = 0;
for (const e of entries) {
  const nl = out.indexOf(10, at);
  const size = Number(out.subarray(at, nl).toString('utf8').split(' ')[2] ?? '0');
  const body = out.subarray(nl + 1, nl + 1 + size);
  at = nl + 1 + size + 1;
  if (body.includes(0)) continue;
  const hits = findBankDetails(body.toString('utf8'));
  if (hits.length > 0)
    offenders.push(`${e.path} (${[...new Set(hits.map((h) => h.kind))].join(', ')})`);
}

if (offenders.length > 0) {
  console.error('Commit refused: what looks like a bank detail is staged in');
  for (const o of offenders) console.error(`  ${o}`);
  console.error(
    'Bank details are never stored (src/privacy/bank-details.ts). A test sample is built at run time from parts.',
  );
  process.exit(1);
}
