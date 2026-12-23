import { type GraphQLLeafType, type GraphQLObjectType, type GraphQLSchema } from 'graphql';
export type Shape = {
    nullable: boolean;
} & ({
    kind: 'leaf';
    type: GraphQLLeafType;
} | {
    kind: 'typename';
    name: string;
}
/** An entity reached from inside another entity: sent as its bare ID. */
 | {
    kind: 'link';
    type: GraphQLObjectType;
} | {
    kind: 'list';
    item: Shape;
} | ObjectShape
/** A payload's declared errors: one object shape per member type. */
 | {
    kind: 'abstract';
    members: ReadonlyMap<string, ObjectShape>;
});
export interface ObjectShape {
    kind: 'object';
    type: GraphQLObjectType;
    fields: readonly (readonly [key: string, shape: Shape])[];
}
/** The shape of the answer to an operation's generated response document. */
export declare function responseShape(schema: GraphQLSchema, responseDocument: string): Shape;
/** The answer's body: `value` as the runner returned it, with each link turned into the linked entity's bare ID. */
export declare function toBody(shape: Shape, value: unknown): unknown;
/** The type names of the declared errors a payload shape can carry in its `errors` list. */
export declare function declaredErrorNames(shape: Shape): string[];
