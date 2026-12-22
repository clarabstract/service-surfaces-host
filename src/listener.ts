import type net from 'node:net';
import type { FailureLogger } from 'jwt-tenant-auth';
import { fixedCode } from './failure-record.ts';

/** One port's server, of either protocol. */
export interface Listener {
  readonly server: net.Server;
  /** Takes no more connections or calls. Resolves once every connection is closed: each closes as its last call ends. */
  stop(): Promise<void>;
  /** Cuts off every connection still open. */
  cut(): void;
}

/**
 * Listens, and gives the port taken. From then on a connection the server
 * can't accept, as when the process has too many open, is logged: unheard, it
 * would end the process.
 */
export function listen(server: net.Server, port: number, host: string | undefined, logger: FailureLogger, onListening?: () => void): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port, ...(host !== undefined ? { host } : {}) }, () => {
      server.off('error', reject);
      server.on('error', (error) => logger.warn('a port failed to accept a connection', { code: fixedCode(error) }));
      onListening?.();
      resolve((server.address() as net.AddressInfo).port);
    });
  });
}
