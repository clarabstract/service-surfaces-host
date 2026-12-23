import type { Plugin } from 'graphql-yoga';
import type { Runner } from './run-with-runner-plugin.ts';
/** The modes a service runs in. Only `development` runs documents that aren't registered. */
export type Mode = 'development' | 'test' | 'production';
/**
 * True only for exactly `'development'`. Anything else, `'test'` and
 * unknown values or none included, runs registered documents only, so a typo
 * or a missing setting fails closed.
 */
export declare function runsAnyDocument(mode: unknown): boolean;
/**
 * Checks every registered document once, up front, in every mode. The
 * runner's own rule (`runner.documentProblems`: it parses, is valid against
 * the schema, and holds exactly one operation) is used as it is. On top of
 * that a registered document must use no introspection (`__schema`,
 * `__type`), since production refuses introspection and a registered
 * document runs in production. Returns the problems, one line each, naming the
 * document.
 */
export declare function registeredDocumentProblems(runner: Pick<Runner, 'schema' | 'documentProblems'>, documents: ReadonlyMap<string, string>): string[];
/**
 * Which documents run. A request names a registered document with
 * `extensions.persistedQuery` = `{ version: 1, sha256Hash: "<id>" }` (the
 * persisted-operations plugin's format; the ID is the registered key, whatever
 * its form). A request carrying both an ID and a `query` is refused in both
 * modes. Unless `anyDocument` (development), nothing else runs and
 * introspection is refused; in development a `query` runs too.
 */
export declare function useRegisteredDocuments(anyDocument: boolean, documents: ReadonlyMap<string, string>): Plugin[];
