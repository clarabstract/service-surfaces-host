import type { IncomingMessage } from 'node:http';
import type { RequestHeaders } from 'jwt-tenant-auth';
export declare const EXPECTS_CONTINUE: RegExp;
export declare const TOO_LARGE: unique symbol;
/** A Node request's headers as the token check reads them: by name, any case. */
export declare function headersOf(req: IncomingMessage): RequestHeaders;
/** The path of an origin-form request target, compared exactly; null for any other form. */
export declare function requestPath(target: string | undefined): string | null;
/** The media type, lowercased; null when absent or when its charset isn't UTF-8. */
export declare function mediaType(header: string | undefined): string | null;
/**
 * Whether an Accept header lets the answer be application/json: the most
 * specific range that covers it must have a q above 0. No header accepts anything.
 */
export declare function acceptsJson(header: string | undefined): boolean;
/**
 * The body, or TOO_LARGE as soon as it passes `limit` (reading then stops,
 * and the refusal closes the connection). Rejects if the client goes away.
 */
export declare function readBody(req: IncomingMessage, limit: number): Promise<Buffer | typeof TOO_LARGE>;
export declare function errorDetails(error: unknown): Record<string, unknown>;
