/** What pg-pool throws when no connection became free in time. It has no error code. */
const POOL_TIMEOUT = 'timeout exceeded when trying to connect';

function codeOf(err: unknown): string {
  const code = err instanceof Error ? (err as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code : '';
}

/** Postgres rolled the transaction back to resolve a conflict, and asks for it to be run again. */
export const isConflict = (err: unknown): boolean => ['40001', '40P01'].includes(codeOf(err));

/** Postgres could not be reached or turned us away, so the statement certainly did not run. */
export const neverRan = (err: unknown): boolean =>
  ['ECONNREFUSED', 'EAI_AGAIN', '57P03', '53300'].includes(codeOf(err));

/** The connection broke. The statement may or may not have run. */
export const isConnectionLost = (err: unknown): boolean =>
  /^08|^57P0[12]$/.test(codeOf(err)) ||
  ['ECONNRESET', 'EPIPE', 'ETIMEDOUT'].includes(codeOf(err)) ||
  (err instanceof Error && err.message.startsWith('Connection terminated'));

/** All connections stayed busy. Trying again at once would only add to the load. */
export const isPoolExhausted = (err: unknown): boolean => err instanceof Error && err.message === POOL_TIMEOUT;

/** Postgres ended the statement because it ran too long. */
export const isStatementTimeout = (err: unknown): boolean => codeOf(err) === '57014';

/** The input passed validation but Postgres cannot store it, such as text with a null character. */
export const isUnstorableValue = (err: unknown): boolean => /^22[0-9A-Z]{3}$/.test(codeOf(err));

/** A row that the new row points to does not exist, such as the user of a token after deletion. */
export const isMissingReference = (err: unknown): boolean => codeOf(err) === '23503';
