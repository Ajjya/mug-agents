import { existsSync } from 'node:fs';

/**
 * Before `npm run init` is built: on a clone where `npm ci` has not run there is no compiler, and all the first
 * command would say is "tsc: command not found". Plain JavaScript, with no dependency, for that reason.
 */
if (!existsSync(new URL('../node_modules/typescript', import.meta.url))) {
  console.error('The packages are not installed yet. Run `npm ci`, then `npm run init` again.');
  process.exitCode = 1;
}
