/**
 * M4b is OFF (decided 30 Dec 2026): the system writes nothing to the mailbox. Every subcommand is refused, before the
 * configuration or the database is touched. The code and its tests are kept in parked/drafts/, which nothing in src/
 * or scripts/ may import (test/unit/inbox-imap-access.test.ts).
 */
console.error(`Gmail drafts are off: nothing was read or written.

The Gmail token is read-only, and no credential here can write to the mailbox.
The system writes no messages either. One written earlier is still readable: npm run speakers -- show <messageId>.
The code is kept in parked/drafts/ (docs/mail.md, "Gmail drafts (M4b): off").`);
process.exitCode = 1;
