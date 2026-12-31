import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { type PartialEnv, mailCredentials } from '../config/env.schema.js';
import { fileStates } from '../events/needed-files.js';
import { POST_FOLDERS, postExamples, POSTS_DIR, type PostFolder } from '../events/post-examples.js';

/**
 * `npm run init`: what this machine has and what it lacks, each missing thing with what it is for. A report, not a
 * wizard: it asks nothing, writes nothing and prints no value. Whether things are running is `npm run status`.
 */

export interface SetupItem {
  name: string;
  use: string;
  /** What to do about it. Unset: it is there. */
  missing?: string;
}

/** What .env.example has in the key's place: copied, it is not a key. */
export const EXAMPLE_KEY = 'your-ollama-api-key';

export function setupItems(root: string, env: PartialEnv): SetupItem[] {
  const { config: c, invalid, unset } = env;
  const items: SetupItem[] = [];
  /** One line for the settings that are there, and one for those that are not. */
  const settings = (values: Record<string, unknown>, use: string, how: string): void => {
    const names = Object.keys(values).filter((n) => !invalid.some((i) => i.name === n));
    const there = names.filter((n) => values[n] !== undefined);
    const not = names.filter((n) => values[n] === undefined);
    if (there.length > 0) items.push({ name: there.join(', '), use });
    if (not.length > 0) items.push({ name: not.join(', '), use, missing: how });
  };

  const envFile = {
    name: '.env',
    use: 'holds the settings: every name in capitals here is a line in it',
  };
  items.push(
    existsSync(join(root, '.env')) ? envFile : { ...envFile, missing: 'cp .env.example .env' },
  );
  for (const { name, why } of invalid)
    items.push({ name, use: 'is set, and its value is not valid', missing: why });

  const isSet = (name: string): true | undefined => (unset.includes(name) ? undefined : true);
  settings(
    { MONGODB_URI: isSet('MONGODB_URI'), MONGODB_DB: isSet('MONGODB_DB') },
    'the MongoDB everything is kept in; nothing starts without it',
    '.env.example has the values for a MongoDB on this machine',
  );
  settings(
    { OLLAMA_API_KEY: c.OLLAMA_API_KEY === EXAMPLE_KEY ? undefined : c.OLLAMA_API_KEY },
    'the language model that reads your notes and mail',
    'docs/setup.md, "Ollama Cloud setup"',
  );
  settings(
    { TELEGRAM_BOT_TOKEN: c.TELEGRAM_BOT_TOKEN, TELEGRAM_OWNER_CHAT_ID: c.TELEGRAM_OWNER_CHAT_ID },
    'the Telegram bot you send notes to, and the one chat it answers',
    'the token is from @BotFather; then `npm run telegram -- whoami` prints the chat id',
  );
  settings(
    { GMAIL_LABEL: c.GMAIL_LABEL, GMAIL_CANDIDATE_LABEL: c.GMAIL_CANDIDATE_LABEL },
    'the two Gmail labels mail is read under; without them the daily run does not start, so there is no morning report',
    'make both in Gmail: docs/mail.md, "Setting it up"',
  );
  const mail = mailCredentials(c);
  settings(mail.settings, 'reads Gmail, and can do nothing else to it', mail.how);
  settings(
    { IMAP_USER: c.IMAP_USER },
    "your own Gmail address: tells your mail from everyone else's, and is printed into the forms unless ORGANISER_EMAIL is set",
    'needed however mail is read, whatever its name says',
  );
  settings(
    { ORGANISER_NAME: c.ORGANISER_NAME },
    'printed into the activation form and the expense form',
    'your name, as the forms should print it',
  );
  settings(
    {
      ORGANISER_PHONE: c.ORGANISER_PHONE,
      ORGANISER_POSTAL_ADDRESS: c.ORGANISER_POSTAL_ADDRESS,
    },
    'printed into the expense form',
    'as the form should print them, each on one line',
  );

  for (const { path, short, use, missing } of fileStates(root, c))
    items.push({ name: `${path} (${short})`, use, ...(missing === undefined ? {} : { missing }) });

  const { examples } = postExamples(root);
  for (const [folder, use] of Object.entries(POST_FOLDERS))
    items.push({
      name: `${POSTS_DIR}/${folder}/`,
      use,
      ...(examples[folder as PostFolder].length > 0
        ? {}
        : {
            missing:
              folder === 'not-like-this'
                ? 'put a post you would not write again there, as .txt or .md; its first line says why: "Why: too many hashtags"'
                : 'copy a few from LinkedIn into it, one .txt or .md file each',
          }),
    });
  return items;
}

export function renderSetup(items: readonly SetupItem[]): string {
  const present = items.filter((i) => i.missing === undefined);
  const missing = items.filter((i) => i.missing !== undefined);
  return [
    'What this machine has, and what it lacks. This only looks: it changes nothing.',
    ...(present.length > 0 ? ['', 'Present', ...present.map((i) => `  ✓ ${i.name}`)] : []),
    ...(missing.length > 0
      ? [
          '',
          'Missing',
          ...missing.flatMap((i) => [
            `  ✗ ${i.name}`,
            `      ${i.use}`,
            `      → ${i.missing ?? ''}`,
          ]),
        ]
      : []),
    '',
    missing.length > 0
      ? 'Each one stops only what it is for. Add what you need, in any order, and run `npm run init` again.'
      : 'Nothing is missing. `npm run status` says whether everything is running.',
  ].join('\n');
}
