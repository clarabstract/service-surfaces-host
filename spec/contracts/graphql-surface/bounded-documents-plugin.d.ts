import type { Plugin } from 'graphql-yoga';
/**
 * Yoga parses and validates a document before the runner sees it, so the
 * runner's bounds are applied here too: a document of more than
 * `MAX_DOCUMENT_TOKENS` tokens stops being parsed, and one nested so deeply
 * that parsing or validating it runs out of stack (a RangeError) is refused
 * as the caller's doing. Both are code-less GraphQL errors before execution,
 * which the error-codes plugin answers as bad input.
 */
export declare function useBoundedDocuments(): Plugin;
