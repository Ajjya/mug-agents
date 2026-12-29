import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { Db } from 'mongodb';
import { utcToLocal } from '../src/events/local-time.js';
import { INTAKE_WORLD, IntakeModule, mailPassFor } from '../src/intake/intake.module.js';
import { renderMailPass } from '../src/intake/mail/report.js';
import { ProposalService, type IntakeWorld } from '../src/intake/proposal.service.js';
import { MongoIntakeSettings, SETTING } from '../src/intake/settings.js';
import { STRUCTURED_CALL } from '../src/llm/llm.module.js';
import type { StructuredCall } from '../src/llm/structured.js';
import { MONGO_DB } from '../src/mongo/tokens.js';
import { assertGitIgnored } from '../src/privacy/git-ignored.js';
import { runCli } from './cli.js';

const USAGE = `Usage: npm run mail -- <command>

Mail as a producer into the proposal queue (M9). Facts from mail linked to an event are offered only where an output
waits on them (the activation form, the listing, the posts, the deck, the MC script), with who said each one.

  report [--include-past] [--reread]   what the pass WOULD propose, per event, with each sentence and its sender;
                                       what it would keep, refuse or hold back, and why. Calls the model; stores,
                                       queues and marks nothing. Saved to private/reports/mail-<day>.md as well.
                                       --include-past also reads events that have happened (for quality only: nothing
                                       waits on them). --reread reads messages already read.
  enable                               turn the pass on: the daily run (npm run daily) then queues proposals
  disable                              turn it off again
  status                               whether it is on
  run                                  one live pass now (only once enabled): reads new mail, queues proposals

Proposals appear in Telegram (when the bot runs) and on the page, with the same buttons as a note's.`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    help: { type: 'boolean', short: 'h' },
    'include-past': { type: 'boolean' },
    reread: { type: 'boolean' },
  },
});

runCli(
  async (app, config) => {
    const command = positionals[0];
    if (values.help || !command) {
      console.log(USAGE);
      return command ? 0 : 2;
    }
    const db = app.get<Db>(MONGO_DB, { strict: false });
    const settings = new MongoIntakeSettings(db);
    const pass = () =>
      mailPassFor(
        db,
        config,
        app.get<StructuredCall>(STRUCTURED_CALL, { strict: false }),
        app.get<IntakeWorld>(INTAKE_WORLD, { strict: false }),
        app.get(ProposalService, { strict: false }),
      );
    switch (command) {
      case 'status':
        console.log(
          (await settings.get(SETTING.mailEnabled)) === 'true'
            ? 'The mail pass is ON: the daily run queues proposals.'
            : 'The mail pass is OFF: run npm run mail -- report, read it, then npm run mail -- enable.',
        );
        return 0;
      case 'enable':
        await settings.set(SETTING.mailEnabled, 'true');
        console.log(
          'The mail pass is ON. The next daily run (or npm run mail -- run) queues proposals.',
        );
        return 0;
      case 'disable':
        await settings.set(SETTING.mailEnabled, 'false');
        console.log('The mail pass is OFF. Open proposals stay as they are.');
        return 0;
      case 'report': {
        const r = await pass().run({
          mode: 'report',
          includePast: values['include-past'] === true,
          reread: values.reread === true,
        });
        const lines = renderMailPass(r);
        for (const l of lines) console.log(l);
        const dir = join(process.cwd(), 'private', 'reports');
        mkdirSync(dir, { recursive: true });
        const file = join(
          dir,
          `mail-${utcToLocal(new Date().toISOString(), config.EVENT_TIME_ZONE).day}.md`,
        );
        assertGitIgnored(file);
        writeFileSync(file, `${lines.join('\n')}\n`);
        console.log(`\nSaved to ${file}`);
        return 0;
      }
      case 'run': {
        if ((await settings.get(SETTING.mailEnabled)) !== 'true') {
          console.error('The mail pass is not enabled: npm run mail -- report first, then enable.');
          return 1;
        }
        const r = await pass().run({ mode: 'live' });
        for (const l of renderMailPass(r)) console.log(l);
        return r.failures.length > 0 ? 1 : 0;
      }
      default:
        console.error(USAGE);
        return 2;
    }
  },
  undefined,
  [IntakeModule],
  // Not a typed record write: the pass writes facts and proposals only, never the record.
  false,
);
