import type { ExecutionResult, GraphQLSchema } from 'graphql';
import { type OperationInfo, type ResponseShape } from 'graphql-command-runner';
import { type JsonSchema } from 'graphql-input-json-schema';
/** What a tool call answers: the MCP `CallToolResult` this surface builds. */
export interface ToolResult {
    [key: string]: unknown;
    content: {
        type: 'text';
        text: string;
    }[];
    isError?: boolean;
}
/** One operation as a tool, built once at startup. */
export interface ToolDefinition {
    readonly operation: OperationInfo;
    /** The scope a call needs: the service's read scope for a query, its write scope for a mutation. */
    readonly scope: string;
    /** The operation's arguments as JSON Schema, without the tenant argument. */
    readonly inputSchema: JsonSchema;
    readonly annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
        idempotentHint: boolean;
    };
    /** The shape of the operation's generated response, which a result is sent in. */
    readonly shape: ResponseShape;
}
/**
 * The framework scalars' wire forms, as JSON Schema. The runner checks every
 * value again; these tell a client what to send.
 */
export declare const SCALAR_WIRE_FORMS: Readonly<Record<string, JsonSchema>>;
/** The name of the argument a caller in several tenants picks one with. */
export declare const TENANT_ARGUMENT = "tenant";
/**
 * Every operation as a tool. Throws, naming the operation, when one's
 * arguments can't be described (an unknown scalar, a recursive input type).
 */
export declare function defineTools(schema: GraphQLSchema, operations: readonly OperationInfo[], serviceName: string): ToolDefinition[];
/**
 * The tool's input schema for one caller: the operation's arguments, plus an
 * optional tenant argument, one of the caller's tenants, when the token lists
 * more than one.
 */
export declare function inputSchemaFor(tool: ToolDefinition, tenants: readonly string[]): JsonSchema;
/** A refused or failed tool call: an MCP tool error carrying `message`. */
export declare function toolError(message: string): ToolResult;
/**
 * The tool result for what the runner returned for one operation's generated
 * response document: the response as JSON text, each link as the linked
 * entity's bare ID; a declared error as a tool
 * error holding the whole response, so its type name and fields are there; a
 * query for one record that found none as a tool error holding the
 * framework's NotFound; any other error as a tool error with its message.
 */
export declare function toolResultOf(tool: ToolDefinition, result: ExecutionResult): ToolResult;
