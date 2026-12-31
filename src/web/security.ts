import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * M7: the page shows private mail, addresses and receipts, so the app answers only this machine, and only itself.
 *
 *  - It listens on 127.0.0.1 alone (src/main.ts). That is not enough by itself: a web page open in the browser can
 *    point a hostname at 127.0.0.1 (DNS rebinding) and read the API as "same origin". So a request whose Host is not
 *    127.0.0.1 or localhost, on the port it arrived on, is refused (421).
 *  - A write (any method but GET and HEAD) must come from the page itself: its Origin is this server's own, and its
 *    body is JSON (or, for a receipt, a PDF or an image). A form on another site cannot post a note: browsers send its
 *    Origin, and a cross-site JSON request needs a preflight that this server never answers. No CORS header is ever set.
 *  - Nothing here is cached, and nothing is framed by another site.
 */

function allowedHost(req: IncomingMessage): boolean {
  const host = (req.headers.host ?? '').toLowerCase();
  const port = req.socket.localPort;
  if (port === undefined) return false;
  return host === `127.0.0.1:${String(port)}` || host === `localhost:${String(port)}`;
}

const RECEIPT_TYPES = /^(?:application\/pdf|image\/(?:jpeg|png|heic)|application\/octet-stream)$/;

function writeRefusal(req: IncomingMessage): string | undefined {
  const method = (req.method ?? 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD') return undefined;
  const origin = req.headers.origin;
  const own = `http://${req.headers.host ?? ''}`;
  // No secret: a browser sets this header itself, and never to what a page on another site asks for.
  if (origin !== own)
    return `a write must come from this page. A program on this machine sends the header Origin: ${own}`;
  const type = (req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const url = (req as IncomingMessage & { originalUrl?: string }).originalUrl ?? req.url ?? '';
  const path = url.split('?')[0] ?? '';
  if (path === '/api/receipts')
    return RECEIPT_TYPES.test(type) ? undefined : 'a receipt is a PDF or an image';
  return type === 'application/json'
    ? undefined
    : 'a write is JSON. Send the header Content-Type: application/json';
}

/** The guard, as Express middleware: before any route, the health checks included. */
export function loopbackGuard(
  req: IncomingMessage,
  res: ServerResponse,
  next: (err?: unknown) => void,
): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (!allowedHost(req)) {
    res.statusCode = 421;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('This app answers 127.0.0.1 only.');
    return;
  }
  const refused = writeRefusal(req);
  if (refused) {
    res.statusCode = 403;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end(`Refused: ${refused}.`);
    return;
  }
  next();
}
