// What is logged about a failure outside any operation, in the form
// graphql-command-runner's `FailureRecord` gives errors. The runner doesn't
// export the function that writes it, so this is a second one, held to the
// first by test/db/failures.db.test.ts, which has both record the same errors.
import { constants } from 'node:os';
import postgres from 'postgres';
import type { RequestFailureRecord } from './types.ts';

type ErrorEntry = RequestFailureRecord['errors'][number];

const MAX_CAUSES = 10;
const MAX_FRAMES = 50;

/** The codes postgres.js 4.1.1 gives its own errors. https://github.com/porsager/postgres#errors */
const POSTGRES_JS_CODES =
  '57014 ARRAY_REMOVED AUTHENTICATION_INCOMPLETE AUTH_TYPE_NOT_IMPLEMENTED BATCH_EXECUTED BATCH_NOT_ARRAY BATCH_NOT_QUERY BATCH_UNSUPPORTED CANCEL_UNANSWERED CHANNEL_BINDING_REQUIRED CONNECTION_CLOSED CONNECTION_DESTROYED CONNECTION_ENDED CONNECT_TIMEOUT COPY_IN_PROGRESS MAX_PARAMETERS_EXCEEDED MESSAGE_NOT_SUPPORTED NESTED_TRANSACTION_MODE NOT_TAGGED_CALL NO_COLUMNS NO_PARTS NUL_CHARACTER PROTOCOL_ERROR QUERY_TIMEOUT QUEUE_TIMEOUT SASL_MECHANISM_NOT_SUPPORTED SASL_NONCE_MISMATCH SASL_SIGNATURE_MISMATCH SSL_NEGOTIATION_NOT_SUPPORTED SSL_NOT_SUPPORTED STATEMENT_PENDING TLS_HANDSHAKE_FAILED TRANSACTION_ROLLED_BACK TYPE_NOT_FOUND UNDEFINED_VALUE UNSAFE_TRANSACTION';
/** Node's names for DNS errors: https://nodejs.org/api/dns.html#error-codes */
const DNS_CODES =
  'ENODATA EFORMERR ESERVFAIL ENOTFOUND ENOTIMP EREFUSED EBADQUERY EBADNAME EBADFAMILY EBADRESP ECONNREFUSED ETIMEOUT EOF EFILE ENOMEM EDESTRUCTION EBADSTR EBADFLAGS ENONAME EBADHINTS ENOTINITIALIZED ELOADIPHLPAPI EADDRGETNETWORKPARAMS ECANCELLED EAI_AGAIN EAI_FAIL EAI_MEMORY EAI_NODATA EAI_NONAME';
const KNOWN_CODES: ReadonlySet<string> = new Set([...Object.keys(constants.errno), ...`${POSTGRES_JS_CODES} ${DNS_CODES}`.split(' ')]);

/** One property of something thrown. One that throws when it is read counts as missing. */
function read(value: unknown, name: string): unknown {
  try {
    return (value as Record<string, unknown>)[name];
  } catch {
    return undefined;
  }
}

/** `instanceof`, for a value that may be a proxy that throws. */
function isA(value: unknown, type: abstract new (...args: never[]) => unknown): boolean {
  try {
    return value instanceof type;
  } catch {
    return false;
  }
}

function typeOf(error: unknown): string {
  if (!isA(error, Error)) return typeof error;
  let name: unknown;
  try {
    name = read(read(Object.getPrototypeOf(error), 'constructor'), 'name');
  } catch {
    name = undefined;
  }
  return typeof name === 'string' && /^[A-Za-z_$][A-Za-z0-9_$]{0,99}$/.test(name) ? name : 'Error';
}

/** An error's code, when it is one of a fixed set, and otherwise null: it could hold anything. */
export function fixedCode(error: unknown): string | null {
  const code = error !== null && typeof error === 'object' ? read(error, 'code') : undefined;
  if (typeof code !== 'string') return null;
  if (isA(error, postgres.PostgresError) && /^[0-9A-Z]{5}$/.test(code)) return code;
  return KNOWN_CODES.has(code) || /^ERR_[A-Z0-9_]+$/.test(code) ? code : null;
}

// The two forms of a V8 stack frame that name a file. A frame inside an `eval` has a second location, and isn't kept.
const LOCATION = String.raw`((?:file://|node:|[A-Za-z]:[\\/]|/|\\\\)(?:(?!\)[ ,]).)*):([0-9]+):([0-9]+)`;
const BARE_FRAME = new RegExp(String.raw`^\s+at (?:async )?${LOCATION}$`);
const NAMED_FRAME = new RegExp(String.raw`^\s+at .*? \(${LOCATION}\)$`);

function stackOf(error: unknown): string[] {
  if (!isA(error, Error)) return [];
  const [stack, message] = [read(error, 'stack'), read(error, 'message')];
  if (typeof stack !== 'string' || typeof message !== 'string') return [];
  // A message can hold a line in the form of a frame, so only what comes after the message counts.
  const at = stack.indexOf(message);
  if (at === -1) return [];
  const found: string[] = [];
  for (const line of stack.slice(at + message.length).split(/\r?\n/)) {
    const m = BARE_FRAME.exec(line) ?? NAMED_FRAME.exec(line);
    if (!m) continue;
    const file = m[1]!.startsWith('file:') ? m[1]!.replace(/[?#].*$/, '') : m[1]!;
    found.push(`${file}:${m[2]}:${m[3]}`);
    if (found.length === MAX_FRAMES) break;
  }
  return found;
}

function entryOf(error: unknown): ErrorEntry {
  const fromDatabase = isA(error, postgres.PostgresError);
  const name = (property: string): string | null => {
    const value = fromDatabase ? read(error, property) : undefined;
    return typeof value === 'string' && value !== '' ? value : null;
  };
  return {
    type: typeOf(error),
    code: fixedCode(error),
    schema: name('schema_name'),
    table: name('table_name'),
    column: name('column_name'),
    constraint: name('constraint_name'),
    stack: stackOf(error),
  };
}

/** The record of one failure. Never throws, whatever was thrown. */
export function requestFailure(surface: RequestFailureRecord['surface'], error: unknown, processError = false): RequestFailureRecord {
  const seen: unknown[] = [];
  for (let next = error; seen.length < MAX_CAUSES && !seen.includes(next); ) {
    seen.push(next);
    if (!isA(next, Error)) break;
    const cause = read(next, 'cause');
    if (cause === undefined || cause === null) break;
    next = cause;
  }
  return { surface, errors: seen.map(entryOf), processError };
}
