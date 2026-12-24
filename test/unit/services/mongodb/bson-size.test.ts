import { BSON } from 'mongodb';
import { describe, expect, it } from 'vitest';
import { doc, int32, type MongoValue, str } from '../../../../src/core/mongo/value';
import { toDriverDocument } from '../../../../src/drivers/mongodb/bson-write';
import { bsonSize } from '../../../../src/services/mongodb/bson-size';

const values: [string, MongoValue][] = [
  ['document', doc([['inner', doc([['deep', int32(1)]])]])],
  ['empty document', doc([])],
  ['array', { type: 'array', items: Array.from({ length: 12 }, (_, index) => int32(index)) }],
  ['null', { type: 'null' }],
  ['undefined', { type: 'undefined' }],
  ['bool', { type: 'bool', value: true }],
  ['int64', { type: 'int64', value: '9007199254740993' }],
  ['double', { type: 'double', value: '1.5' }],
  ['decimal', { type: 'decimal', value: '1.10' }],
  ['string', str('naïve ✓ 😀')],
  ['objectId', { type: 'objectId', value: '0123456789abcdef01234567' }],
  ['date', { type: 'date', value: '1700000000000' }],
  ['binary', { type: 'binary', subtype: 0, value: 'AAECAw==' }],
  ['old binary', { type: 'binary', subtype: 2, value: 'AAECAw==' }],
  ['regex', { type: 'regex', pattern: '^é', flags: 'i' }],
  ['timestamp', { type: 'timestamp', t: 5, i: 1 }],
  ['minKey', { type: 'minKey' }],
  ['maxKey', { type: 'maxKey' }],
  ['code', { type: 'code', value: 'return 1' }],
  ['code with scope', { type: 'code', value: 'return a', scope: doc([['a', int32(1)]]) }],
  ['symbol', { type: 'symbol', value: 'sym' }],
  ['dbPointer without a database', { type: 'dbPointer', ns: 'c', id: '0123456789abcdef01234567' }],
  ['dbPointer', { type: 'dbPointer', ns: 'db.c', id: '0123456789abcdef01234567' }],
];

describe('bsonSize', () => {
  it.each(values)('counts a %s as the driver writes it', (_name, value) => {
    const document = doc([
      ['поле', value],
      ['after', int32(1)],
    ]);
    expect(bsonSize(document)).toBe(BSON.serialize(toDriverDocument(document)).length);
  });
});
