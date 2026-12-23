import type { Plugin } from 'graphql-yoga';
import { type CommandRunner, type Logger } from 'graphql-command-runner';
export type Runner = Pick<CommandRunner, 'schema' | 'execute' | 'documentProblems'>;
/**
 * Every document Yoga has parsed and validated runs through `runner.execute`,
 * with the caller the token check put on this request, never through Yoga's
 * own executor. Subscriptions aren't served.
 */
export declare function useRunnerExecute(runner: Runner, logger: Logger): Plugin;
