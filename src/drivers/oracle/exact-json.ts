// Exact JSON from Oracle (D24). A JSON column (21c and newer) travels in Oracle's binary form,
// and node-oracledb decodes it into JS values: a NUMBER becomes a double, so `9007199254740993`
// loses its last digit, and a date becomes a JS Date in the local time zone. Asked for text
// instead, the server gives no more than a VARCHAR2 holds. So the decoder is asked for the
// digits: its two number readers hand out places in a list instead of numbers, and the tree
// it builds is written as JSON with the texts of that list.

// A plain require, not an import: the methods have to be replaced on the very class the
// driver's own modules use, which an import namespace does not allow.
// eslint-disable-next-line @typescript-eslint/no-require-imports
import osonModule = require('oracledb/lib/impl/datahandlers/oson');
import { decodeOracleDate, OracleDateText } from './exact-dates';

/** A JSON value as text, every number with the digits the server keeps. */
export class OracleJsonText {
  constructor(readonly text: string) {}
}

/** The readers of the driver's decoder that are looked up on the instance at each call. */
interface Decoder {
  parseOracleNumber: (this: unknown, bytes: Uint8Array) => string;
  parseBinaryFloat: (this: unknown, bytes: Uint8Array) => number;
  parseBinaryDouble: (this: unknown, bytes: Uint8Array) => number;
  parseOracleDate: (this: unknown, bytes: Uint8Array) => unknown;
}

/** A NUMBER as JSON writes it: Oracle leaves out the zero before the point. */
function numberText(text: string): string {
  return text.replace(/^(-?)\./u, '$10.');
}

/** A binary float; JSON has no word for infinity and NaN, so those are texts. */
function floatText(value: number): string {
  return Number.isFinite(value) ? String(value) : JSON.stringify(String(value));
}

/** `2024-02-29T23:59:59.5+03:00`, as JSON_SERIALIZE prints a date. */
function dateText(value: OracleDateText): string {
  const digits = String(value.nanos).padStart(9, '0').replace(/0+$/u, '').length;
  const [date = '', time = '', zone = ''] = value.format(value.nanos === 0 ? 0 : digits).split(' ');
  return `${date}T${time}${zone === 'UTC' ? 'Z' : zone}`;
}

function isPlain(value: object): value is Record<string, unknown> {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** The decoded tree as JSON text; a number in it is a place in `numbers`. */
function jsonOf(value: unknown, numbers: readonly string[]): string {
  if (typeof value === 'number') {
    return numbers[value] ?? 'null';
  }
  if (value === null || value === undefined) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => jsonOf(item, numbers)).join(',')}]`;
  }
  if (value instanceof OracleDateText) {
    return JSON.stringify(dateText(value));
  }
  if (value instanceof Uint8Array) {
    return JSON.stringify(Buffer.from(value).toString('hex').toUpperCase());
  }
  if (ArrayBuffer.isView(value)) {
    // A vector inside the document, decoded by a reader of its own: real numbers.
    return `[${Array.from(value as unknown as ArrayLike<number>)
      .map(floatText)
      .join(',')}]`;
  }
  if (typeof value === 'object' && isPlain(value)) {
    return `{${Object.entries(value)
      .map(([name, item]) => `${JSON.stringify(name)}:${jsonOf(item, numbers)}`)
      .join(',')}}`;
  }
  // Strings, booleans, and the driver's own objects for intervals.
  return JSON.stringify(value);
}

let installed = false;

/** Makes the thin driver decode JSON columns into OracleJsonText; safe to call more than once. */
export function installExactJson(): void {
  if (installed) {
    return;
  }
  installed = true;
  const prototype = osonModule.OsonDecoder.prototype as unknown as Decoder & {
    decode: (this: Decoder) => unknown;
  };
  const { decode, parseOracleNumber, parseBinaryFloat, parseBinaryDouble } = prototype;
  prototype.decode = function decodeExactly(this: Decoder): OracleJsonText {
    const numbers: string[] = [];
    const place = (text: string): number => numbers.push(text) - 1;
    // On the instance, not the class: other values go through the same methods.
    this.parseOracleNumber = (bytes) =>
      String(place(numberText(parseOracleNumber.call(this, bytes))));
    this.parseBinaryFloat = (bytes) => place(floatText(parseBinaryFloat.call(this, bytes)));
    this.parseBinaryDouble = (bytes) => place(floatText(parseBinaryDouble.call(this, bytes)));
    this.parseOracleDate = (bytes) => decodeOracleDate(bytes);
    return new OracleJsonText(jsonOf(decode.call(this), numbers));
  };
}
