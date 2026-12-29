/** `.env` text with one variable set: its line replaced where it is, or added at the end. Nothing else changes. */
export function setEnvLine(env: string, name: string, value: string): string {
  const line = `${name}=${value}`;
  const existing = new RegExp(`^${name}=.*$`, 'm');
  if (existing.test(env)) return env.replace(existing, () => line);
  return `${env}${env === '' || env.endsWith('\n') ? '' : '\n'}${line}\n`;
}
