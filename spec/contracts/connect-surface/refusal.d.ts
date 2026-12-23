import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ConnectError } from '@connectrpc/connect';
import { type Refusal } from 'node-http-refusal';
/** `error` as an answer in the form the request's protocol reads errors in. */
export declare function refusalFor(req: IncomingMessage, error: ConnectError): Refusal;
/** Answers `error` that way, then ends the connection (HTTP/1.1) or the stream (HTTP/2). */
export declare function refuse(req: IncomingMessage, res: ServerResponse, error: ConnectError): void;
