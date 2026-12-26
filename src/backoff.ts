/**
 * Retry delay after `failures` failed attempts in a row: `baseMs` doubled per
 * failure up to `maxMs`, then jittered to 50–100 % so that callers failing
 * together do not retry in lockstep.
 */
export function backoffDelay(baseMs: number, failures: number, maxMs: number): number {
  const backoff = Math.min(baseMs * 2 ** failures, maxMs);
  return Math.round(backoff * (0.5 + Math.random() * 0.5));
}
