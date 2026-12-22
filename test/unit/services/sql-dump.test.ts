import { describe, expect, it } from 'vitest';
import { DbError } from '../../../src/core/errors';
import type { TableStructure } from '../../../src/core/model/objects';
import type { Driver, Session } from '../../../src/drivers/driver';
import { INSERT_ROWS } from '../../../src/services/dump-script';
import { type DumpRequest, SqlDumper } from '../../../src/services/sql-dump';
import type { CellValue } from '../../../src/shared/cell-value';
import { FakeDriver, FakeSession } from '../../helpers/fake-driver';
import { RecordingLogger } from '../../helpers/fakes';

class MemorySink {
  text = '';

  write(text: string): Promise<void> {
    this.text += text;
    return Promise.resolve();
  }
}

const STRUCTURE: TableStructure = {
  columns: [
    { name: 'id', dataType: 'int', nullable: false, autoIncrement: true, generated: false },
    { name: 'name', dataType: 'text', nullable: true, autoIncrement: false, generated: false },
    { name: 'twice', dataType: 'int', nullable: true, autoIncrement: false, generated: true },
  ],
  primaryKey: ['id'],
  indexes: [],
  foreignKeys: [],
};

class Harness {
  readonly driver = new FakeDriver('postgres');
  readonly session = new FakeSession({ id: 'c', name: 'c', driver: 'postgres' });
  readonly released: string[] = [];
  readonly sink = new MemorySink();
  rows: CellValue[][] = [
    [1, "O'Brien"],
    [2, null],
  ];

  constructor() {
    const metadata = this.session.metadata;
    metadata.structure = STRUCTURE;
    metadata.tableDumps.set('orders', {
      before: ['CREATE SEQUENCE orders_id_seq'],
      create: ['CREATE TABLE orders (…)'],
      after: ['ALTER TABLE orders ADD CONSTRAINT fk', 'CREATE TRIGGER tr'],
      owns: [{ kind: 'sequence', name: 'orders_id_seq' }],
    });
    metadata.tableDumps.set('items', {
      before: [],
      create: ['CREATE TABLE items (…)'],
      after: [],
      owns: [],
    });
    metadata.definitions.set('view:top', ['CREATE VIEW top AS SELECT * FROM base']);
    metadata.definitions.set('view:base', ['CREATE VIEW base AS SELECT * FROM orders']);
    metadata.definitions.set('function:total', ['CREATE FUNCTION total() …']);
    metadata.definitions.set('sequence:invoice_seq', [
      'CREATE SEQUENCE invoice_seq',
      'ALTER SEQUENCE invoice_seq OWNED BY gone.id',
    ]);
    metadata.objects = [
      { kind: 'function', name: 'total' },
      { kind: 'sequence', name: 'orders_id_seq' },
      { kind: 'sequence', name: 'invoice_seq' },
    ];
    metadata.typeDumps = [{ name: 'mood', create: 'CREATE TYPE mood', drop: 'DROP TYPE mood' }];
    this.session.rowsFor = (sql) => (sql.startsWith('SELECT') ? this.rows : undefined);
    // Like PostgreSQL: a routine is placed by what it needs, schemas created when missing.
    this.driver.dialect = {
      ...this.driver.dialect,
      dump: {
        ...this.driver.dialect.dump,
        routinesFirst: false,
        createSchema: (name) => `CREATE SCHEMA ${name}`,
      },
    };
    this.driver.capabilities = {
      ...this.driver.capabilities,
      objectKinds: ['function', 'procedure', 'trigger', 'sequence'],
    };
  }

  dumper(): SqlDumper {
    return new SqlDumper({
      manager: {
        driverOf: () => Promise.resolve(this.driver as Driver),
        acquire: () => Promise.resolve(this.session as Session),
        release: (owner) => {
          this.released.push(owner);
          return Promise.resolve();
        },
      },
      logger: new RecordingLogger(),
      now: () => new Date('2026-10-29T10:00:00Z'),
    });
  }

  request(overrides: Partial<DumpRequest> = {}): DumpRequest {
    return {
      target: { connectionId: 'c', database: 'shop' },
      scope: { database: 'shop', schema: 'sales' },
      relations: [
        { name: 'orders', kind: 'table' },
        { name: 'top', kind: 'view' },
        { name: 'base', kind: 'view' },
      ],
      wholeScope: true,
      content: 'all',
      dropFirst: true,
      sink: this.sink,
      source: 'Local / shop',
      ...overrides,
    };
  }

  /** Where each piece first appears in the script. */
  at(piece: string): number {
    const index = this.sink.text.indexOf(piece);
    expect(index, piece).toBeGreaterThanOrEqual(0);
    return index;
  }
}

describe('SqlDumper', () => {
  it('reads in a snapshot on its own session and lets it go', async () => {
    const harness = new Harness();
    await harness.dumper().dump(harness.request());
    const executed = harness.session.executed;
    expect(executed.slice(0, 2)).toEqual(['PREPARE READ', 'BEGIN SNAPSHOT']);
    expect(executed.at(-1)).toBe('END SNAPSHOT');
    expect(harness.released).toHaveLength(1);
    expect(harness.released[0]).toMatch(/^task:dump-/u);
  });

  it('writes the sections in an order that loads into an empty database', async () => {
    const harness = new Harness();
    const report = await harness.dumper().dump(harness.request());
    const order = [
      '-- DataNest dump',
      'HEADER 1;',
      'DROP VIEW IF EXISTS "top", "base";',
      'DROP TABLE IF EXISTS "orders";',
      'DROP FUNCTION IF EXISTS "total";',
      'DROP SEQUENCE IF EXISTS "invoice_seq";',
      'DROP TYPE mood;',
      'CREATE SCHEMA sales;',
      'CREATE TYPE mood;',
      'CREATE SEQUENCE invoice_seq;',
      'CREATE SEQUENCE orders_id_seq;',
      'CREATE FUNCTION total() …;',
      'CREATE TABLE orders (…);',
      'INSERT INTO "orders"',
      'RESET orders.id;',
      'CREATE VIEW base',
      'CREATE VIEW top',
      'ALTER TABLE orders ADD CONSTRAINT fk;',
      'CREATE TRIGGER tr;',
      'FOOTER;',
    ];
    const positions = order.map((piece) => harness.at(piece));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(report).toMatchObject({ tables: 1, views: 2, objects: 3, rows: 2, skipped: [] });
  });

  it('puts a routine among the views by what it needs, and drops it the other way round', async () => {
    const harness = new Harness();
    const { definitions } = harness.session.metadata;
    definitions.set('function:total', ['CREATE FUNCTION total(o base) …']);
    definitions.set('view:top', ['CREATE VIEW top AS SELECT total(o) FROM base o']);
    await harness.dumper().dump(harness.request());
    const order = [
      'DROP VIEW IF EXISTS "top";',
      'DROP FUNCTION IF EXISTS "total";',
      'DROP VIEW IF EXISTS "base";',
      'DROP TABLE IF EXISTS "orders";',
      'CREATE VIEW base',
      'CREATE FUNCTION total(o base)',
      'CREATE VIEW top',
    ].map((piece) => harness.at(piece));
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('puts every routine before the tables where bodies are not checked', async () => {
    const harness = new Harness();
    harness.session.metadata.definitions.set('function:total', [
      'CREATE FUNCTION total() RETURN (SELECT 1 FROM base, orders)',
    ]);
    harness.driver.dialect = {
      ...harness.driver.dialect,
      dump: { ...harness.driver.dialect.dump, routinesFirst: true },
    };
    await harness.dumper().dump(harness.request());
    expect(harness.at('CREATE FUNCTION total()')).toBeLessThan(harness.at('CREATE TABLE orders'));
  });

  describe('tables that are not on their own (V17.4)', () => {
    const plain = (name: string) => ({
      before: [],
      create: [`CREATE TABLE ${name} (…)`],
      after: [`AFTER ${name}`],
      owns: [],
    });

    function partitioned(): Harness {
      const harness = new Harness();
      const { metadata } = harness.session;
      metadata.tableDumps.set('parent', plain('parent'));
      metadata.tableDumps.set('a_part', {
        ...plain('a_part'),
        links: [
          {
            to: { schema: 'sales', name: 'parent' },
            statements: ['ATTACH a_part'],
            otherwise: ['KEYS OF a_part'],
          },
        ],
      });
      metadata.tableDumps.set('far', { ...plain('far'), drop: 'DROP FOREIGN TABLE far' });
      metadata.rowsPlan = (table) =>
        Promise.resolve(
          table.name === 'parent'
            ? {
                skip: true,
                partitions: [
                  { schema: 'sales', name: 'a_part' },
                  { schema: 'old', name: 'far' },
                ],
              }
            : {},
        );
      return harness;
    }

    it('takes partitions along with their parent and reads each row once', async () => {
      const harness = partitioned();
      const report = await harness
        .dumper()
        .dump(
          harness.request({ wholeScope: false, relations: [{ name: 'parent', kind: 'table' }] }),
        );
      expect(report.tables).toBe(3);
      expect(report.rows).toBe(4);
      expect(harness.sink.text).not.toContain('INSERT INTO "parent"');
      const order = [
        'DROP FOREIGN TABLE far;',
        'DROP TABLE IF EXISTS "parent", "a_part";',
        'CREATE SCHEMA sales;',
        'CREATE SCHEMA old;',
        'CREATE TABLE a_part',
        'INSERT INTO "a_part"',
        'ATTACH a_part;',
        'AFTER parent;',
      ].map((piece) => harness.at(piece));
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(harness.sink.text).not.toContain('KEYS OF a_part');
    });

    it('does not take a partition twice when it was chosen as well', async () => {
      const harness = partitioned();
      const report = await harness.dumper().dump(
        harness.request({
          wholeScope: false,
          relations: [
            { name: 'a_part', kind: 'table' },
            { name: 'parent', kind: 'table' },
          ],
        }),
      );
      expect(report.tables).toBe(3);
      expect(harness.sink.text.match(/CREATE TABLE a_part/gu)).toHaveLength(1);
    });

    it('writes what a partition needs on its own when its parent is not there', async () => {
      const harness = partitioned();
      await harness
        .dumper()
        .dump(
          harness.request({ wholeScope: false, relations: [{ name: 'a_part', kind: 'table' }] }),
        );
      expect(harness.sink.text).toContain('KEYS OF a_part;');
      expect(harness.sink.text).not.toContain('ATTACH a_part');
    });

    it('reads the rows from where the plan says, with the columns it can write', async () => {
      const harness = new Harness();
      harness.session.metadata.rowsPlan = () =>
        Promise.resolve({
          from: 'ONLY "orders"',
          writable: ['twice'],
          open: ['OPEN orders'],
          close: ['CLOSE orders'],
        });
      await harness.dumper().dump(harness.request({ content: 'data' }));
      expect(harness.session.executed).toContain('SELECT "id", "name", "twice" FROM ONLY "orders"');
      const order = ['OPEN orders;', 'INSERT INTO "orders"', 'CLOSE orders;'].map((piece) =>
        harness.at(piece),
      );
      expect(order).toEqual([...order].sort((a, b) => a - b));
      // A script that creates the table needs neither.
      const whole = new Harness();
      whole.session.metadata.rowsPlan = harness.session.metadata.rowsPlan;
      await whole.dumper().dump(whole.request());
      expect(whole.sink.text).not.toContain('OPEN orders');
      expect(whole.sink.text).not.toContain('CLOSE orders');
    });
  });

  describe('where sequences stand (V17.4)', () => {
    function positioned(): { harness: Harness; asked: unknown[] } {
      const harness = new Harness();
      const asked: unknown[] = [];
      harness.session.metadata.sequencePositions = (tables, sequences) => {
        asked.push([tables.map((table) => table.name), sequences.map((item) => item.name)]);
        return Promise.resolve(['MOVE invoice_seq']);
      };
      return { harness, asked };
    }

    it('is written after the rows, instead of a guess from the highest value', async () => {
      const { harness, asked } = positioned();
      await harness.dumper().dump(harness.request());
      expect(asked).toEqual([[['orders'], ['invoice_seq']]]);
      expect(harness.at('MOVE invoice_seq;')).toBeGreaterThan(harness.at('INSERT INTO "orders"'));
      expect(harness.sink.text).not.toContain('RESET orders.id');
    });

    it('goes with the rows, not with the structure', async () => {
      const structure = positioned();
      await structure.harness.dumper().dump(structure.harness.request({ content: 'structure' }));
      expect(structure.asked).toEqual([]);
      const data = positioned();
      await data.harness.dumper().dump(data.harness.request({ content: 'data' }));
      expect(data.harness.sink.text).toContain('MOVE invoice_seq;');
      expect(data.harness.sink.text).not.toContain('CREATE SEQUENCE');
      const chosen = positioned();
      await chosen.harness.dumper().dump(chosen.harness.request({ wholeScope: false }));
      expect(chosen.asked).toEqual([[['orders'], []]]);
    });
  });

  it('leaves out sequences a dumped table owns, and the owner of the others', async () => {
    const harness = new Harness();
    await harness.dumper().dump(harness.request());
    expect(harness.sink.text.match(/CREATE SEQUENCE orders_id_seq/gu)).toHaveLength(1);
    expect(harness.sink.text).not.toContain('OWNED BY gone.id');
  });

  it('writes rows without generated columns, with identity and sequences', async () => {
    const harness = new Harness();
    await harness.dumper().dump(harness.request({ content: 'data' }));
    expect(harness.sink.text).toContain(
      'INSERT INTO "orders" ("id", "name") IDENTITY VALUES (NULL, NULL), (NULL, NULL);',
    );
    expect(harness.session.executed).toContain('SELECT "id", "name" FROM "orders"');
    expect(harness.sink.text).not.toContain('CREATE TABLE');
    expect(harness.sink.text).not.toContain('DROP');
    expect(harness.sink.text).not.toContain('CREATE VIEW');
  });

  it('writes the values of spatial columns as geometries, and of text columns as text (V13.13)', async () => {
    const harness = new Harness();
    harness.session.metadata.structure = {
      ...STRUCTURE,
      columns: [
        { name: 'id', dataType: 'int', nullable: false, autoIncrement: false, generated: false },
        {
          name: 'place',
          dataType: 'point',
          nullable: true,
          autoIncrement: false,
          generated: false,
        },
        { name: 'note', dataType: 'text', nullable: true, autoIncrement: false, generated: false },
      ],
    };
    harness.driver.dialect = {
      ...harness.driver.dialect,
      literal: (value) => (typeof value === 'string' ? `'${value}'` : JSON.stringify(value)),
      spatialLiteral: (text) => `GEOM(${text})`,
    };
    harness.rows = [[1, 'SRID=4326;POINT(1 2)', 'SRID=4326;POINT(1 2)']];
    await harness.dumper().dump(harness.request({ content: 'data' }));
    expect(harness.sink.text).toContain(
      "VALUES (1, GEOM(SRID=4326;POINT(1 2)), 'SRID=4326;POINT(1 2)');",
    );
  });

  it('splits many rows into several INSERT statements', async () => {
    const harness = new Harness();
    harness.rows = Array.from({ length: INSERT_ROWS * 2 + 1 }, (_, i) => [i, 'x']);
    const report = await harness
      .dumper()
      .dump(harness.request({ content: 'data', relations: [{ name: 'orders', kind: 'table' }] }));
    expect(harness.sink.text.match(/INSERT INTO/gu)).toHaveLength(3);
    expect(report.rows).toBe(INSERT_ROWS * 2 + 1);
  });

  it('writes structure only without reading a single row', async () => {
    const harness = new Harness();
    const report = await harness.dumper().dump(harness.request({ content: 'structure' }));
    expect(harness.session.executed.some((sql) => sql.startsWith('SELECT'))).toBe(false);
    expect(harness.sink.text).not.toContain('INSERT INTO');
    expect(report.rows).toBe(0);
  });

  it('dumps only the chosen tables, with the types they use and nothing else of the scope', async () => {
    const harness = new Harness();
    await harness
      .dumper()
      .dump(harness.request({ wholeScope: false, relations: [{ name: 'items', kind: 'table' }] }));
    expect(harness.sink.text).not.toContain('CREATE FUNCTION');
    expect(harness.sink.text).not.toContain('invoice_seq');
    expect(harness.session.metadata.calls).toContain('listTypeDumps:shop/sales:items');
  });

  it('creates no DROP section when asked not to', async () => {
    const harness = new Harness();
    await harness.dumper().dump(harness.request({ dropFirst: false }));
    expect(harness.sink.text).not.toContain('DROP');
  });

  it('skips what the server will not show, and says so', async () => {
    const harness = new Harness();
    harness.session.metadata.definitions.delete('function:total');
    const getDefinition = harness.session.metadata.getDefinition.bind(harness.session.metadata);
    harness.session.metadata.getDefinition = (object) =>
      object.name === 'total'
        ? Promise.reject(new DbError('permission-denied', 'hidden from you'))
        : getDefinition(object);
    const report = await harness.dumper().dump(harness.request());
    expect(report.skipped).toEqual([
      { kind: 'function', name: 'total', reason: 'hidden from you' },
    ]);
    expect(harness.sink.text).toContain('-- Skipped function total: hidden from you');
    expect(report.objects).toBe(2);
  });

  it('fails on any other error, still ending the snapshot and releasing', async () => {
    const harness = new Harness();
    harness.session.metadata.tableDumps.delete('orders');
    await expect(harness.dumper().dump(harness.request())).rejects.toMatchObject({
      code: 'not-found',
    });
    expect(harness.session.executed.at(-1)).toBe('END SNAPSHOT');
    expect(harness.released).toHaveLength(1);
  });

  it('stops with a cancelled error once aborted, cancelling the running query', async () => {
    const harness = new Harness();
    const abort = new AbortController();
    harness.rows = Array.from({ length: 500 }, (_, i) => [i, 'x']);
    const dumped = harness.dumper().dump(
      harness.request({
        signal: abort.signal,
        onProgress: () => {
          abort.abort();
        },
      }),
    );
    await expect(dumped).rejects.toMatchObject({ code: 'cancelled' });
    expect(harness.session.cancelCount).toBe(1);
    expect(harness.released).toHaveLength(1);
  });

  it('leaves the Views section out when the server hides every view, and lists them', async () => {
    const harness = new Harness();
    harness.session.metadata.getDefinition = (object) =>
      object.kind === 'view'
        ? Promise.reject(new DbError('permission-denied', 'no rights'))
        : Promise.resolve(
            harness.session.metadata.definitions.get(`${object.kind}:${object.name}`) ?? [],
          );
    const report = await harness.dumper().dump(harness.request());
    expect(harness.sink.text).not.toContain('-- Views');
    expect(report.skipped.map((item) => item.name).sort()).toEqual(['base', 'top']);
    expect(report.views).toBe(2);
  });

  it('asks for a materialized view as one', async () => {
    const harness = new Harness();
    const asked: unknown[] = [];
    const getDefinition = harness.session.metadata.getDefinition.bind(harness.session.metadata);
    harness.session.metadata.getDefinition = (object) => {
      asked.push(object);
      return getDefinition(object);
    };
    await harness.dumper().dump(
      harness.request({
        relations: [
          { name: 'orders', kind: 'table' },
          { name: 'top', kind: 'view', materialized: true },
          { name: 'base', kind: 'view' },
        ],
      }),
    );
    expect(asked).toContainEqual(expect.objectContaining({ name: 'top', materialized: true }));
    expect(asked).toContainEqual(expect.not.objectContaining({ name: 'base', materialized: true }));
  });

  it('writes no rows for a table whose every column is computed', async () => {
    const harness = new Harness();
    harness.session.metadata.structure = {
      ...STRUCTURE,
      columns: STRUCTURE.columns.map((column) => ({ ...column, generated: true })),
    };
    const report = await harness.dumper().dump(harness.request({ content: 'data' }));
    expect(harness.sink.text).not.toContain('INSERT');
    expect(harness.sink.text).not.toContain('-- Rows of orders');
    expect(report.rows).toBe(0);
  });

  it('resets a sequence that fills a column through nextval()', async () => {
    const harness = new Harness();
    harness.session.metadata.structure = {
      ...STRUCTURE,
      columns: [
        {
          name: 'id',
          dataType: 'int',
          nullable: false,
          autoIncrement: false,
          generated: false,
          defaultExpression: "nextval('orders_id_seq'::regclass)",
        },
        { name: 'name', dataType: 'text', nullable: true, autoIncrement: false, generated: false },
      ],
    };
    harness.driver.dialect = {
      ...harness.driver.dialect,
      dump: {
        ...harness.driver.dialect.dump,
        resetSequence: (table, column) => `RESET ${table.schema ?? ''}.${table.name}.${column}`,
      },
    };
    await harness.dumper().dump(harness.request({ content: 'data' }));
    expect(harness.sink.text).toContain('RESET sales.orders.id');
    expect(harness.sink.text).not.toContain('RESET sales.orders.name');
  });

  it('fails when reading a definition fails for a reason other than rights', async () => {
    const harness = new Harness();
    harness.session.metadata.getDefinition = () =>
      Promise.reject(new DbError('connection-failed', 'server went away'));
    await expect(harness.dumper().dump(harness.request())).rejects.toMatchObject({
      code: 'connection-failed',
    });
    expect(harness.session.executed.at(-1)).toBe('END SNAPSHOT');
    expect(harness.released).toHaveLength(1);
  });

  it('logs a failed cancel and still stops as cancelled', async () => {
    const harness = new Harness();
    const logger = new RecordingLogger();
    const abort = new AbortController();
    harness.rows = Array.from({ length: 500 }, (_, i) => [i, 'x']);
    harness.session.cancel = () => Promise.reject(new Error('cancel refused'));
    const dumper = new SqlDumper({
      manager: {
        driverOf: () => Promise.resolve(harness.driver as Driver),
        acquire: () => Promise.resolve(harness.session as Session),
        release: () => Promise.resolve(),
      },
      logger,
    });
    const dumped = dumper.dump(
      harness.request({
        signal: abort.signal,
        onProgress: () => {
          abort.abort();
        },
      }),
    );
    await expect(dumped).rejects.toMatchObject({ code: 'cancelled' });
    await Promise.resolve();
    expect(
      logger.entries.some((entry) => entry.message.includes('Cancelling the dump query failed')),
    ).toBe(true);
  });

  it('dumps a database without schemas under bare table names', async () => {
    const harness = new Harness();
    await harness.dumper().dump(
      harness.request({
        scope: { database: 'shop' },
        target: { connectionId: 'c', database: 'shop' },
      }),
    );
    expect(harness.sink.text).not.toContain('CREATE SCHEMA');
    expect(harness.sink.text).toContain('INSERT INTO "orders"');
  });

  it('reports progress per table and row', async () => {
    const harness = new Harness();
    const seen: unknown[] = [];
    await harness.dumper().dump(
      harness.request({
        relations: [
          { name: 'orders', kind: 'table' },
          { name: 'items', kind: 'table' },
        ],
        onProgress: (progress) => seen.push(progress),
      }),
    );
    expect(seen).toEqual([
      { table: 'orders', rows: 2, tablesDone: 0, tablesTotal: 2 },
      { table: 'items', rows: 4, tablesDone: 1, tablesTotal: 2 },
    ]);
  });

  it('names the source, contents and time at the top', async () => {
    const harness = new Harness();
    await harness.dumper().dump(harness.request({ content: 'structure' }));
    expect(
      harness.sink.text.startsWith('-- DataNest dump\n-- Source: Local / shop (postgres)\n'),
    ).toBe(true);
    expect(harness.sink.text).toContain('-- Made: 2026-10-29T10:00:00.000Z');
    expect(harness.sink.text).toContain('-- Contents: structure only');
  });
});
