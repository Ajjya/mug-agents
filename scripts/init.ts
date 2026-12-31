import { loadUnfinishedConfig } from '../src/config/config.module.js';
import { renderSetup, setupItems } from '../src/setup/setup.js';

/** `npm run init`: what is set up here and what is not. Needs no .env and no MongoDB. Exits 1 when anything is missing. */
const items = setupItems(process.cwd(), loadUnfinishedConfig());
console.log(renderSetup(items));
process.exitCode = items.some((i) => i.missing !== undefined) ? 1 : 0;
