import type { DescField, DescMessage } from '@bufbuild/protobuf';
type Obj = Record<string, unknown>;
/** The contract doesn't fit the schema the runner serves: it is out of date. */
export declare class ContractMismatch extends Error {
    constructor(message: string);
}
export declare function fieldByName(desc: DescMessage, name: string): DescField | undefined;
/** The operation's variables from a request message: each set field under its GraphQL name. */
export declare function variablesFrom(message: Obj, desc: DescMessage): Obj;
/** The init of a message from a value of the generated response: each field under its GraphQL name. */
export declare function messageFrom(data: Obj, desc: DescMessage): Obj;
export {};
