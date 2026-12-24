import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BaseBuffer } from 'oracledb/lib/impl/datahandlers/buffer';
import { OsonDecoder, OsonEncoder } from 'oracledb/lib/impl/datahandlers/oson';
import { installExactJson, OracleJsonText } from '../../../../src/drivers/oracle/exact-json';

/** An object the way the driver's encoder takes it: names and values apart. */
const object = (fields: Record<string, unknown>) => ({
  fields: Object.keys(fields),
  values: Object.values(fields),
});

/** The bytes a server would send for the value. */
const bytesOf = (value: unknown): Buffer => Buffer.from(new OsonEncoder().encode(value, 255));

function decoded(value: unknown): string {
  const result = new OsonDecoder(bytesOf(value)).decode();
  expect(result).toBeInstanceOf(OracleJsonText);
  return (result as OracleJsonText).text;
}

/** Makes the encoder write these digits for the number 7: a JS number could not hold them. */
function sevenIs(digits: string): void {
  const buffer = BaseBuffer.prototype as {
    writeOracleNumber: (this: unknown, text: string) => void;
  };
  const write = buffer.writeOracleNumber;
  vi.spyOn(buffer, 'writeOracleNumber').mockImplementation(function (this: unknown, text) {
    write.call(this, text === '7' ? digits : text);
  });
}

describe('installExactJson', () => {
  beforeAll(() => {
    installExactJson();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['9007199254740993', '9007199254740993'],
    ['-12345678901234567890123456789012345678', '-12345678901234567890123456789012345678'],
    ['0.12345678901234567890123', '0.12345678901234567890123'],
    ['-0.5', '-0.5'],
  ])('keeps every digit of %s', (digits, text) => {
    sevenIs(digits);
    expect(decoded(object({ id: 7, list: [1, 7, 2] }))).toBe(`{"id":${text},"list":[1,${text},2]}`);
  });

  it('writes documents as compact JSON, text escaped', () => {
    expect(
      decoded(
        object({
          nested: object({ list: [1, 2, 3], empty: [], none: object({}) }),
          unicode: '日本語 "x"\n',
          yes: true,
          no: false,
          nothing: null,
        }),
      ),
    ).toBe(
      '{"nested":{"list":[1,2,3],"empty":[],"none":{}},"unicode":"日本語 \\"x\\"\\n","yes":true,"no":false,"nothing":null}',
    );
  });

  it.each([
    ['text', '"text"'],
    [5, '5'],
    [0, '0'],
    [true, 'true'],
    [null, 'null'],
    [[], '[]'],
  ])('writes the scalar %j as JSON too', (value, text) => {
    expect(decoded(value)).toBe(text);
  });

  it('reads binary floats, with a text for what JSON has no number for', () => {
    // The encoder writes NaN as a BINARY_DOUBLE.
    expect(decoded([Number.NaN, 1])).toBe('["NaN",1]');
  });

  it('writes dates as the server keeps them, not in the zone of this machine', () => {
    vi.stubEnv('TZ', 'Asia/Tashkent');
    expect(decoded([new Date(Date.UTC(2024, 1, 29, 10, 0, 0))])).toMatch(
      /^\["2024-02-29T\d{2}:00:00"\]$/u,
    );
    expect(decoded([new Date(Date.UTC(2024, 1, 29, 10, 0, 0, 250))])).toMatch(
      /^\["2024-02-29T\d{2}:00:00\.25"\]$/u,
    );
  });

  it('writes raw bytes as hex', () => {
    expect(decoded([Buffer.from([0xde, 0xad])])).toBe('["DEAD"]');
  });

  it('decodes two documents apart, and changes nothing for other buffers', () => {
    const [first, second] = [bytesOf([1, 2]), bytesOf([3])].map((bytes) => new OsonDecoder(bytes));
    expect((second?.decode() as OracleJsonText).text).toBe('[3]');
    expect((first?.decode() as OracleJsonText).text).toBe('[1,2]');
    const parse = BaseBuffer.prototype.parseOracleNumber as (bytes: Uint8Array) => string;
    // 193 is the exponent of the first two digits, 43 the pair 42.
    expect(parse.call({}, Uint8Array.from([193, 43]))).toBe('42');
  });

  it('is installed once', () => {
    const method = OsonDecoder.prototype.decode;
    installExactJson();
    expect(OsonDecoder.prototype.decode).toBe(method);
  });

  it('leaves the error of bytes that are not JSON to the driver', () => {
    expect(() => new OsonDecoder(Buffer.from('not json at all')).decode()).toThrow(/NJS-/u);
  });
});
