import { Logger as YogaLogger } from 'graphql-yoga';
import type { Logger } from 'graphql-command-runner';
/** Yoga's logger, writing its warnings and errors to the service's logger and dropping the rest. */
export declare function yogaLogger(logger: Logger): YogaLogger;
