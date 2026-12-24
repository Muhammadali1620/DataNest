// The modules of node-oracledb's thin driver that exact-dates.ts and exact-json.ts reach
// into; the package ships no types for its internals.

declare module 'oracledb/lib/impl/datahandlers/buffer' {
  export const BaseBuffer: { prototype: Record<string, unknown> };
}

declare module 'oracledb/lib/impl/datahandlers/oson' {
  /** Reads Oracle's binary JSON; the instance is also the buffer it reads from. */
  export const OsonDecoder: {
    new (bytes: Buffer): { decode(): unknown };
    prototype: Record<string, unknown>;
  };
  /** Writes it; only the tests use it, to make the bytes the server would send. */
  export const OsonEncoder: new () => { encode(value: unknown, maxFieldNameSize: number): Buffer };
}
