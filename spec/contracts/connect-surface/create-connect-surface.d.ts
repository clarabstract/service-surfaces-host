import type { IncomingMessage, ServerResponse } from 'node:http';
import { type DescService } from '@bufbuild/protobuf';
import { type CommandRunner, type Logger } from 'graphql-command-runner';
import { type Authenticate } from 'jwt-tenant-auth';
/** What the surface uses of the command runner. */
export type Runner = Pick<CommandRunner, 'operations' | 'execute'>;
export interface ConnectSurfaceOptions {
    /** The command runner: its operations become the methods, and its `execute` runs every call. */
    runner: Runner;
    /** The one token check. The surface verifies no tokens itself. */
    authenticate: Authenticate;
    /** The service from the code `buf generate` wrote from the contract, such as `ShelfService` from `shelf_pb.js`. */
    service: DescService;
    /** The largest request message accepted, in bytes. 1 MiB by default. */
    maxRequestBodySize?: number;
    logger?: Logger;
}
export interface ConnectSurface {
    /** Every method's path starts with this: `/<package>.<Service>/`. */
    readonly pathPrefix: string;
    handle(req: IncomingMessage, res: ServerResponse): void | Promise<void>;
}
/**
 * The Connect endpoint, for the host's router to send every path under
 * `pathPrefix` to. Each operation of the runner is the method named after it
 * (`addItem` is `AddItem`) in `service`. Throws a TypeError naming every
 * problem with the options, including a contract that doesn't match the
 * runner's operations.
 */
export declare function createConnectSurface(options: ConnectSurfaceOptions): ConnectSurface;
