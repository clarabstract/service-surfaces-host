// A service's start file, run as a process of its own by
// test/db/process.db.test.ts. It writes what happens to standard output, a
// JSON line each.
import { settingsFromEnvironment, startService, type Handler } from '../../../src/index.ts';
import { handlers, service } from '../media-wishlist/service.ts';

const say = (line: object) => process.stdout.write(`${JSON.stringify(line)}\n`);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Lets errors escape the call when asked to by its page size, and answers half a second later. */
const items: Handler = async (context) => {
  const escapes = (context.args as { first?: number }).first;
  if (escapes === 1) void Promise.reject(new Error('never awaited, Dune (2021)'));
  if (escapes === 1) setTimeout(() => { throw new RangeError('thrown later, Dune (2021)'); }, 100);
  await pause(500);
  return handlers['items']!(context);
};

const logger = {
  error: (message: string, details?: object) => say({ level: 'error', message, details }),
  warn: (message: string, details?: object) => say({ level: 'warn', message, details }),
};
const listeners = () => [process.listenerCount('uncaughtException'), process.listenerCount('unhandledRejection'), process.listenerCount('SIGTERM')];

const before = listeners();
const running = await startService({ ...service, handlers: { ...handlers, items } }, { ...settingsFromEnvironment(process.env), mode: 'test', logger });
say({ started: running, before, during: listeners() });

// Windows can't send a process SIGTERM to handle, so the test asks for it over standard input.
process.stdin.on('data', (data) => {
  if (!String(data).includes('SIGTERM')) return;
  process.stdin.destroy();
  process.emit('SIGTERM');
  void running.close().then(() => say({ closed: true, after: listeners() }));
});
