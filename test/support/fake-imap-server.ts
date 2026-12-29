import { createServer, type Server, type Socket } from 'node:net';

/**
 * A minimal IMAP server on localhost, for driving the REAL imapflow library without Gmail. It records every
 * command line the client sends (and the size of each APPEND literal), answers the handful of commands a
 * drafts session needs, and answers anything else with BAD. In `reject-login` mode it refuses LOGIN and,
 * like the worst servers, echoes the credentials back in the NO response. In `drop-append` mode it resets the
 * connection when an APPEND arrives: a network drop after connect() resolved, which imapflow reports only as
 * an 'error' event.
 */
export interface FakeImapServer {
  port: number;
  /** Every command line, tag stripped, in order (APPEND literals are not included, only their size). */
  commands: string[];
  /** The bytes of each APPEND literal. */
  appended: Buffer[];
  close(): Promise<void>;
}

export async function startFakeImapServer(
  mode: 'ok' | 'reject-login' | 'drop-append',
): Promise<FakeImapServer> {
  const commands: string[] = [];
  const appended: Buffer[] = [];
  const sockets = new Set<Socket>();

  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let buf = Buffer.alloc(0);
    /** An APPEND waiting for its literal: the tag and how many bytes are still to come. */
    let literal: { tag: string; size: number } | null = null;
    const send = (s: string) => socket.write(s);
    send('* OK [CAPABILITY IMAP4rev1 UIDPLUS] fake ready\r\n');

    const handle = (line: string): void => {
      const m = /^(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(line);
      if (!m) return;
      const tag = m[1] ?? '';
      const verb = (m[2] ?? '').toUpperCase();
      const rest = m[3] ?? '';
      commands.push(rest ? `${verb} ${rest}` : verb);
      switch (verb) {
        case 'CAPABILITY':
          send(`* CAPABILITY IMAP4rev1 UIDPLUS\r\n${tag} OK done\r\n`);
          return;
        case 'LOGIN':
          if (mode === 'reject-login') {
            send(
              `${tag} NO [AUTHENTICATIONFAILED] Invalid credentials (Failure) LOGIN ${rest}\r\n`,
            );
          } else send(`${tag} OK [CAPABILITY IMAP4rev1 UIDPLUS] logged in\r\n`);
          return;
        case 'LIST':
          if (rest === '"" ""') {
            // The delimiter probe a client sends when the server has no NAMESPACE.
            send(`* LIST (\\Noselect) "/" ""\r\n${tag} OK done\r\n`);
            return;
          }
          send(
            '* LIST (\\HasNoChildren) "/" "INBOX"\r\n' +
              '* LIST (\\HasChildren \\Noselect) "/" "[Gmail]"\r\n' +
              '* LIST (\\HasNoChildren \\All) "/" "[Gmail]/All Mail"\r\n' +
              '* LIST (\\HasNoChildren \\Drafts) "/" "[Gmail]/Drafts"\r\n' +
              `${tag} OK done\r\n`,
          );
          return;
        case 'LSUB':
        case 'NOOP':
          send(`${tag} OK done\r\n`);
          return;
        case 'APPEND': {
          if (mode === 'drop-append') {
            socket.resetAndDestroy();
            return;
          }
          const size = /\{(\d+)\}$/.exec(rest);
          if (!size) {
            send(`${tag} BAD no literal\r\n`);
            return;
          }
          literal = { tag, size: Number(size[1]) };
          send('+ go ahead\r\n');
          return;
        }
        case 'LOGOUT':
          send(`* BYE bye\r\n${tag} OK done\r\n`);
          socket.end();
          return;
        default:
          send(`${tag} BAD not here\r\n`);
      }
    };

    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (literal) {
          // The literal, then the CRLF that ends the APPEND command.
          if (buf.length < literal.size + 2) return;
          appended.push(buf.subarray(0, literal.size));
          buf = buf.subarray(literal.size + 2);
          send(`${literal.tag} OK [APPENDUID 7 100] APPEND done\r\n`);
          literal = null;
          continue;
        }
        const end = buf.indexOf('\r\n');
        if (end === -1) return;
        const line = buf.subarray(0, end).toString('utf8');
        buf = buf.subarray(end + 2);
        handle(line);
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    port,
    commands,
    appended,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => {
          resolve();
        });
      }),
  };
}
