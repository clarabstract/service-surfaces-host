// The one logger everything in the service writes to. Whatever a line says,
// callers' tokens and database URLs are taken out of it, and whatever the
// service's own logger does, nothing comes back to the code that logged.
//
// The rules for tokens are the ones jwt-tenant-auth's `callerOrRefusal`
// gives. It doesn't export them, so they are written again here, held to its
// own by test/unit/clean-logger.test.ts, which puts the same text through both.
import { inspect } from 'node:util';
import type { FailureLogger } from 'jwt-tenant-auth';

/** How many levels deep details are logged. Details can be a loop. */
const MAX_DEPTH = 8;
const MAX_CAUSES = 5;

const DATABASE_URL = /(postgres(?:ql)?:\/\/)[^\s"'`]*/gi;
/** A run of base64url parts joined by dots, which is what a JWT is. */
const DOTTED_RUN = /(?<![\w-])[\w-]+(?:\.[\w-]+)+/g;
/** How a JSON object with anything in it starts. */
const JSON_OBJECT_START = /^\uFEFF?[\t\n\r ]*\{[\t\n\r ]*"/;
/** What may stand between `Bearer` and its value. */
const BETWEEN = /(?:[\s"'`:=+]|%[\da-f]{2}|\\+["'])/.source;
/** `Bearer` and the value after it, which is what follows the last of several. */
const BEARER_VALUE = new RegExp(`(Bearer)(?:${BETWEEN}+Bearer)*${BETWEEN}+[^\\s"',]+`, 'gi');
/** A field's name that makes the field's text a bearer value. */
const ENDS_IN_BEARER = new RegExp(`Bearer${BETWEEN}*$`, 'i');

const isJsonObject = (part: string): boolean => JSON_OBJECT_START.test(Buffer.from(part, 'base64url').toString('utf8'));

/** Text with every database URL, bearer value and JWT taken out. */
export function cleanedText(text: string): string {
  return text
    .replace(DATABASE_URL, '$1')
    .replace(DOTTED_RUN, (run) => (run.split('.').slice(1).some(isJsonObject) ? '[token]' : run))
    // The start of one that was cut short.
    .replace(/\beyJ[\w-]*\.[\w.-]*/g, '[token]')
    .replace(BEARER_VALUE, '$1 [token]');
}

/** `within` holds the objects a value is inside of: one that comes round again isn't written out again. */
function cleanedFields(fields: object, depth: number, within: ReadonlySet<object>): Record<string, unknown> {
  const before = 'Bearer ';
  return Object.fromEntries(
    Object.entries(fields).map(([name, value]: [string, unknown]) => [
      cleanedText(name),
      typeof value === 'string' && ENDS_IN_BEARER.test(name) ? cleanedText(before + value).slice(before.length) : cleaned(value, depth, within),
    ]),
  );
}

function cleaned(value: unknown, depth: number, outside: ReadonlySet<object>): unknown {
  if (typeof value === 'string') return cleanedText(value);
  if (typeof value === 'function' || typeof value === 'symbol') return typeof value;
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Error) return cleanedError(value, 0);
  if (depth >= MAX_DEPTH || outside.has(value)) return typeof value;
  const within = new Set(outside).add(value);
  if (Array.isArray(value)) return value.map((item) => cleaned(item, depth + 1, within));
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) return typeof value;
  return cleanedFields(value, depth + 1, within);
}

/** An error by its name, message, stack and causes: any other property of it can hold anything. */
function cleanedError(error: Error, depth: number): Record<string, unknown> {
  const read = (field: 'name' | 'message' | 'stack' | 'cause'): unknown => {
    try {
      return error[field];
    } catch {
      return 'unreadable';
    }
  };
  const text = (value: unknown) => (typeof value === 'string' ? cleanedText(value) : typeof value);
  const out: Record<string, unknown> = { name: text(read('name')), message: text(read('message')), stack: text(read('stack')) };
  const cause = read('cause');
  if (cause !== undefined && depth < MAX_CAUSES) out['cause'] = cause instanceof Error ? cleanedError(cause, depth + 1) : { thrown: text(cause) };
  return out;
}

/** On one line and to the full depth: the console alone would show a failure's stack as `[Array]`. */
const shown = (details: unknown) => inspect(details, { depth: null, breakLength: Infinity, compact: true, maxArrayLength: null });
/** The console takes what follows a `%` in its first argument as a format, so that is never the message. */
const written = (message: string, details: unknown) => ['%s', message.replace(/[\r\n]+/g, ' ') + (details === undefined ? '' : ` ${shown(details)}`)];
const consoleLogger: FailureLogger = {
  error: (message, details) => console.error(...written(message, details)),
  warn: (message, details) => console.warn(...written(message, details)),
};

/** The service's logger, with every line cleaned first and whatever goes wrong in it ignored. */
export function cleanLogger(logger: FailureLogger = consoleLogger): FailureLogger {
  const line = (level: 'error' | 'warn') => (message: string, details?: Record<string, unknown>) => {
    try {
      const text = cleanedText(String(message));
      let fields: Record<string, unknown> | undefined;
      try {
        fields = details === undefined || details === null ? undefined : (cleaned(details, 0, new Set()) as Record<string, unknown>);
      } catch {
        fields = { details: 'unreadable' };
      }
      const result: unknown = fields === undefined ? logger[level](text) : logger[level](text, fields);
      // One that answers with a promise is never waited for, and its failure isn't the service's.
      if (result instanceof Promise) result.catch(() => {});
    } catch {
      // Nothing better to do with a line that can't be written.
    }
  };
  return { error: line('error'), warn: line('warn') };
}
