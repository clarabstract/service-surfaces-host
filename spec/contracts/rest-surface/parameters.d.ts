import { type GraphQLArgument, type GraphQLInputType } from 'graphql';
/** The most `key=value` pairs one query string or form body may hold. */
export declare const MAX_PARAMETERS = 1000;
/** A parameter the parser refuses. Its message is written for the caller. */
export declare class ParameterError extends Error {
    constructor(message: string);
}
/**
 * Whether an argument of this type can be given as parameters: a scalar or
 * enum, a list of them, or an input object whose fields are all one of those.
 * Anything else (a list of input objects, an input object holding another
 * input object or a list of lists) goes in a JSON body.
 */
export declare function takesParameters(type: GraphQLInputType): boolean;
/**
 * The variables a query string or form body (`application/x-www-form-urlencoded`)
 * gives for an operation whose arguments are `args`. A missing parameter is
 * left out (not given). Throws a ParameterError for anything it refuses.
 */
export declare function variablesFromParameters(args: readonly GraphQLArgument[], text: string): Record<string, unknown>;
