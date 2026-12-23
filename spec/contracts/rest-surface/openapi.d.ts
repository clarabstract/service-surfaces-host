import { type GraphQLField, type GraphQLSchema } from 'graphql';
import { type JsonSchema } from 'graphql-input-json-schema';
import type { OperationInfo, ResponseShape } from 'graphql-command-runner';
export declare const INPUT_SCALARS: Record<string, JsonSchema>;
/** The JSON Schema of an answer of this shape. */
export declare function shapeSchema(shape: ResponseShape): JsonSchema;
export interface DescribedOperation {
    info: OperationInfo;
    field: GraphQLField<unknown, unknown>;
    shape: ResponseShape;
    path: string;
}
/** The arguments only a JSON body can give, and a sentence saying so (empty when there are none). */
export declare function jsonOnlyNote(field: GraphQLField<unknown, unknown>): string;
/** The OpenAPI 3.1 document for the given operations. */
export declare function openApiDocument(schema: GraphQLSchema, serviceName: string, operations: readonly DescribedOperation[]): JsonSchema;
