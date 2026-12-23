import type { IncomingMessage, ServerResponse } from 'node:http';
/**
 * The most requests that may wait on one connection behind a request not yet
 * answered. One more and the connection is dropped at once, unanswered.
 */
export declare const MAX_WAITING_REQUESTS = 8;
/**
 * Destroys the connection once the answer now being written (which must carry
 * `Connection: close`) has been handed to the operating system. Nothing more
 * is read from it: a client still sending its body may see a reset instead of
 * the answer.
 */
export declare function closeConnectionAfterAnswer(req: IncomingMessage, res: ServerResponse): void;
/**
 * Runs `handle` for a request only when it is this connection's turn.
 *
 * Node parses requests pipelined on one connection as they arrive and hands
 * each to the server at once, before the one ahead of it is answered. So a
 * request whose answer is queued behind another waits until Node gives it the
 * connection, which Node never does after an answer that closes it: nothing
 * pipelined behind a refusal runs. At most `MAX_WAITING_REQUESTS` wait on one
 * connection; one more drops the connection at once, unanswered.
 */
export declare function takeRequestInTurn(req: IncomingMessage, res: ServerResponse, handle: () => void | Promise<void>): void | Promise<void>;
