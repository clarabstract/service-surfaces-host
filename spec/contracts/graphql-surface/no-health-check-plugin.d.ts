import type { Plugin } from 'graphql-yoga';
/**
 * Takes Yoga's health check out of the plugin list. It throws at startup if
 * it finds none, so a Yoga upgrade that changes the check can't quietly bring
 * it back.
 */
export declare function useNoHealthCheck(): Plugin;
