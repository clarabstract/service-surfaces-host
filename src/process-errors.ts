import type { FailureLogger } from 'jwt-tenant-auth';
import { requestFailure } from './failure-record.ts';

/**
 * Handles, for the whole process, errors that escaped everything else, such
 * as a promise a handler never awaited. By default Node would print such an
 * error whole, stored values included, and end the process at once, cutting
 * every caller off. Each is logged instead; the first closes the service and
 * then ends the process with exit code 1. Gives the function that stops this.
 */
export function handleEscapedErrors(logger: FailureLogger, close: () => Promise<void>): () => void {
  let first = true;
  const onError = (error: unknown) => {
    logger.error('an error escaped everything else, so the service is closing', { ...requestFailure(null, error, true) });
    if (!first) return;
    first = false;
    void close().then(() => process.exit(1));
  };
  process.on('uncaughtException', onError);
  process.on('unhandledRejection', onError);
  return () => {
    process.off('uncaughtException', onError);
    process.off('unhandledRejection', onError);
  };
}
