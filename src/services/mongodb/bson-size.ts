// How many bytes a value takes as BSON, counted without the driver, which this layer does
// not load: an insert has to be cut before the server's limit, not after it refuses one.

import type { MongoDocument, MongoValue } from '../../core/mongo/value';

const utf8 = (text: string): number => Buffer.byteLength(text, 'utf8');

/** A text with its length in front and a zero byte after it. */
const stringSize = (text: string): number => 4 + utf8(text) + 1;

/** An element is its type byte, its name with a zero byte, and the value. */
const elementSize = (name: string, value: MongoValue): number =>
  1 + utf8(name) + 1 + valueSize(value);

/** The size of a document: its length, its elements and the closing zero byte. */
export function bsonSize(document: MongoDocument): number {
  return document.fields.reduce((sum, [name, value]) => sum + elementSize(name, value), 5);
}

function valueSize(value: MongoValue): number {
  switch (value.type) {
    case 'document':
      return bsonSize(value);
    case 'array':
      // An array is a document whose names are the positions.
      return value.items.reduce((sum, item, index) => sum + elementSize(String(index), item), 5);
    case 'null':
    case 'undefined':
    case 'minKey':
    case 'maxKey':
      return 0;
    case 'bool':
      return 1;
    case 'int32':
      return 4;
    case 'int64':
    case 'double':
    case 'date':
    case 'timestamp':
      return 8;
    case 'decimal':
      return 16;
    case 'objectId':
      return 12;
    case 'string':
    case 'symbol':
      return stringSize(value.value);
    case 'binary':
      // Subtype 2 repeats the length inside.
      return 5 + Buffer.byteLength(value.value, 'base64') + (value.subtype === 2 ? 4 : 0);
    case 'regex':
      return utf8(value.pattern) + 1 + utf8(value.flags) + 1;
    case 'code':
      return value.scope === undefined
        ? stringSize(value.value)
        : 4 + stringSize(value.value) + bsonSize(value.scope);
    case 'dbPointer': {
      // Written as a DBRef: a document of `$ref`, `$id` and, for `db.collection`, `$db`.
      const [first = '', second, ...more] = value.ns.split('.');
      const named = second !== undefined && more.length === 0;
      return bsonSize({
        type: 'document',
        fields: [
          ['$ref', { type: 'string', value: named ? second : value.ns }],
          ['$id', { type: 'objectId', value: value.id }],
          ...(named ? ([['$db', { type: 'string', value: first }]] as const) : []),
        ],
      });
    }
  }
}
