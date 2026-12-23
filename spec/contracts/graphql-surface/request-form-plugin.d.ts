import type { Plugin } from 'graphql-yoga';
/**
 * Refuses any method but POST, any body but JSON in UTF-8, and any Accept that
 * rules out both answer forms. Yoga picks the answer's form from the Accept
 * header without weighing q, so the header is replaced with the one form it
 * lets through first.
 */
export declare function useJsonPostOnly(): Plugin;
