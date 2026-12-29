import type { INestApplication } from '@nestjs/common';
import type { AddressInfo } from 'node:net';

/**
 * M7: the app listens on 127.0.0.1 only: never 0.0.0.0, never `::`, and there is no setting to widen it. Checked
 * after listening, not assumed: anything else and it throws (main.ts then exits).
 */
export const LOOPBACK = '127.0.0.1';

export async function listenLoopback(app: INestApplication, port: number): Promise<AddressInfo> {
  await app.listen(port, LOOPBACK);
  const bound = (app.getHttpServer() as { address(): AddressInfo | string | null }).address();
  if (typeof bound !== 'object' || bound?.address !== LOOPBACK)
    throw new Error(`listening on ${JSON.stringify(bound)}, not ${LOOPBACK} only`);
  return bound;
}
