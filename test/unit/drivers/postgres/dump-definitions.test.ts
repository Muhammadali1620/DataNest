import { describe, expect, it } from 'vitest';
import type { PgRowReader } from '../../../../src/drivers/postgres/definitions';
import {
  readPgRowsPlan,
  readPgSequencePositions,
  readPgTableDump,
  readPgTypeDumps,
} from '../../../../src/drivers/postgres/dump-definitions';
import type { PgFlavor } from '../../../../src/drivers/postgres/server';

/** A catalog that answers by a phrase of each query; the first phrase found wins. */
function catalog(answers: Record<string, unknown[][]>, flavor: PgFlavor = 'postgres') {
  const asked: { sql: string; params: unknown[] | undefined }[] = [];
  const read = Object.assign(
    (sql: string, params?: unknown[]) => {
      asked.push({ sql, params });
      const key = Object.keys(answers).find((phrase) => sql.includes(phrase));
      return Promise.resolve(key === undefined ? [] : (answers[key] ?? []));
    },
    { server: { flavor, version: 170_000 } },
  ) satisfies PgRowReader;
  return { read, asked };
}

const RELATION = "obj_description(c.oid, 'pg_class'),";
const COLUMNS = 'a.attnotnull,';
const KEYS = 'con.conparentid <> 0';
const TRIGGERS = 'pg_get_triggerdef';
const PARENTS = 'WHERE i.inhrelid = $1::oid';
const FOREIGN = 'FROM pg_foreign_table ft';

const ID = ['id', 'integer', true, null, '', '', null, null];
const table = { schema: 'shop', name: 'part' };

describe('readPgTableDump: partitions and inheritance (V17.4)', () => {
  const answers = {
    [RELATION]: [['42', 'p', null, null, 'r']],
    [COLUMNS]: [ID],
    [KEYS]: [
      ['fk_own', 'FOREIGN KEY (a) REFERENCES t(id)', false],
      ['fk_parent', 'FOREIGN KEY (b) REFERENCES t(id)', true],
    ],
    [TRIGGERS]: [
      ['CREATE TRIGGER own', false],
      ['CREATE TRIGGER of_parent', true],
    ],
  };
  const OWN = [
    'ALTER TABLE "shop"."part" ADD CONSTRAINT "fk_own" FOREIGN KEY (a) REFERENCES t(id)',
    'CREATE TRIGGER own',
  ];
  const INHERITED = [
    'ALTER TABLE "shop"."part" ADD CONSTRAINT "fk_parent" FOREIGN KEY (b) REFERENCES t(id)',
    'CREATE TRIGGER of_parent',
  ];

  it('attaches a partition, which brings the keys and triggers of its parent', async () => {
    const { read } = catalog({
      ...answers,
      [PARENTS]: [['shop', 'whole', 'FOR VALUES FROM (1) TO (2)']],
    });
    const dump = await readPgTableDump(read, table);
    expect(dump.after).toEqual(OWN);
    expect(dump.links).toEqual([
      {
        to: { schema: 'shop', name: 'whole' },
        statements: [
          'ALTER TABLE "shop"."whole" ATTACH PARTITION "shop"."part" FOR VALUES FROM (1) TO (2)',
        ],
        otherwise: INHERITED,
      },
    ]);
  });

  it('ties a table to each table it inherits from', async () => {
    const { read } = catalog({
      ...answers,
      [PARENTS]: [
        ['shop', 'a', null],
        ['old', 'b', null],
      ],
    });
    expect((await readPgTableDump(read, table)).links?.map((link) => link.statements)).toEqual([
      ['ALTER TABLE "shop"."part" INHERIT "shop"."a"'],
      ['ALTER TABLE "shop"."part" INHERIT "old"."b"'],
    ]);
  });

  it('has no links for a table on its own, and asks CockroachDB for none', async () => {
    const plain = await readPgTableDump(catalog(answers).read, table);
    expect(plain.links).toBeUndefined();
    expect(plain.after).toEqual([...OWN, ...INHERITED]);
    const cockroach = catalog(answers, 'cockroach');
    await readPgTableDump(cockroach.read, table);
    expect(cockroach.asked.some((query) => query.sql.includes('pg_inherits'))).toBe(false);
  });
});

describe('readPgTableDump: foreign tables (V17.4)', () => {
  const relation = {
    [RELATION]: [['42', 'p', "it's far", null, 'f']],
    [COLUMNS]: [['id', 'integer', true, null, '', '', null, "column_name 'Id'"]],
  };

  it('writes the server, its extension and the options', async () => {
    const { read } = catalog({
      [FOREIGN]: [
        ['far', "table_name 'x'", 'odd', '1', 'postgres_fdw', "host 'h'", 'postgres_fdw', 'public'],
      ],
      ...relation,
    });
    const dump = await readPgTableDump(read, table);
    expect(dump.create).toEqual([
      'CREATE EXTENSION IF NOT EXISTS "postgres_fdw" WITH SCHEMA "public"',
      `CREATE SERVER IF NOT EXISTS "far" TYPE 'odd' VERSION '1' FOREIGN DATA WRAPPER "postgres_fdw" OPTIONS (host 'h')`,
      `CREATE FOREIGN TABLE "shop"."part" (\n  "id" integer OPTIONS (column_name 'Id') NOT NULL\n) SERVER "far" OPTIONS (table_name 'x')`,
      `COMMENT ON FOREIGN TABLE "shop"."part" IS 'it''s far'`,
    ]);
    expect(dump.drop).toBe('DROP FOREIGN TABLE IF EXISTS "shop"."part"');
  });

  it('leaves out what the server and the table do not set', async () => {
    const { read } = catalog({
      [FOREIGN]: [['far', null, null, null, 'mine', null, null, null]],
      ...relation,
    });
    const { create } = await readPgTableDump(read, table);
    expect(create[0]).toBe('CREATE SERVER IF NOT EXISTS "far" FOREIGN DATA WRAPPER "mine"');
    expect(create[1]).toMatch(/\) SERVER "far"$/u);
  });
});

describe('readPgRowsPlan (V17.4)', () => {
  const plan = async (rows: unknown[][], flavor?: PgFlavor) =>
    await readPgRowsPlan(catalog({ 'c.relkind::text, cn.nspname': rows }, flavor).read, table);

  it('leaves the rows of a partitioned table to its partitions', async () => {
    expect(
      await plan([
        ['p', 'shop', 'a'],
        ['p', 'old', 'b'],
      ]),
    ).toEqual({
      skip: true,
      partitions: [
        { schema: 'shop', name: 'a' },
        { schema: 'old', name: 'b' },
      ],
    });
    expect(await plan([['p', null, null]])).toEqual({ skip: true, partitions: [] });
  });

  it('reads only the rows of its own from a table others inherit from', async () => {
    expect(await plan([['r', 'shop', 'child']])).toEqual({ from: 'ONLY "shop"."part"' });
    expect(await plan([['r', null, null]])).toEqual({});
  });

  it('takes no rows from another server', async () => {
    expect(await plan([['f', null, null]])).toEqual({ skip: true });
  });

  it('is empty where the server has none of it', async () => {
    expect(await plan([['p', 'shop', 'a']], 'cockroach')).toEqual({});
  });
});

describe('readPgSequencePositions (V17.4)', () => {
  const OWNED = 'count(*) OVER';
  const PLACE = 'last_value::text';
  const sequence = { kind: 'sequence' as const, schema: 'shop', name: "s'1" };

  it('sets the sequence behind a column by the column', async () => {
    const { read } = catalog({
      [OWNED]: [['shop', 'part_id_seq', 'id', true, true]],
      [PLACE]: [['41', true, '1']],
    });
    expect(await readPgSequencePositions(read, [table], [])).toEqual([
      `SELECT pg_catalog.setval(pg_catalog.pg_get_serial_sequence('"shop"."part"', 'id'), 41, true)`,
    ]);
  });

  it('names the sequence when a column owns several', async () => {
    const { read } = catalog({
      [OWNED]: [
        ['shop', 'one', 'id', true, false],
        ['shop', 'two', 'id', true, false],
      ],
      [PLACE]: [['5', true, '1']],
    });
    expect(await readPgSequencePositions(read, [table], [])).toEqual([
      `SELECT pg_catalog.setval('"shop"."one"', 5, true)`,
      `SELECT pg_catalog.setval('"shop"."two"', 5, true)`,
    ]);
  });

  it('falls back to the highest value where the sequence may not be read', async () => {
    const { read, asked } = catalog({ [OWNED]: [['shop', 'part_id_seq', 'id', false, true]] });
    const [statement] = await readPgSequencePositions(read, [table], []);
    expect(statement).toContain('MAX("id")');
    expect(asked.some((query) => query.sql.includes(PLACE))).toBe(false);
  });

  it('leaves a sequence at its start alone, but not one moved without being used', async () => {
    const at = async (row: unknown[]): Promise<string[]> =>
      await readPgSequencePositions(
        catalog({ [PLACE]: [row], has_sequence_privilege: [[true]] }).read,
        [],
        [sequence],
      );
    expect(await at(['1', false, '1'])).toEqual([]);
    expect(await at(['500', false, '1'])).toEqual([
      `SELECT pg_catalog.setval('"shop"."s''1"', 500, false)`,
    ]);
    expect(await at(['1', true, '1'])).toEqual([
      `SELECT pg_catalog.setval('"shop"."s''1"', 1, true)`,
    ]);
  });

  it('says nothing about a sequence of its own the user may not read', async () => {
    const { read } = catalog({ has_sequence_privilege: [[false]], [PLACE]: [['9', true, '1']] });
    expect(await readPgSequencePositions(read, [], [sequence])).toEqual([]);
  });
});

describe('readPgTypeDumps (V17.4)', () => {
  const TYPES = 't.typname, t.typtype::text';
  const answers = {
    [TYPES]: [
      ['1', 'mood', 'e', "'ok', 'bad'", null, false, null, null],
      ['2', 'a_list', 'd', null, 'shop.b_pair[]', true, "'{}'", 'CONSTRAINT c CHECK (true)'],
      ['3', 'b_pair', 'c', null, null, false, null, null],
      ['4', 'span', 'r', null, null, false, null, null],
      ['5', 'plain', 'd', null, 'text', false, null, null],
    ],
    'ft.typcollation': [
      ['3', 'mood', 'shop.mood', null],
      ['3', 'Said by', 'text', 'pg_catalog."C"'],
    ],
    'r.rngsubopc': [['4', 'text', 'pg_catalog."C"', 'pg_catalog.text_pattern_ops', null]],
    'UNION ALL': [
      ['2', '3'],
      ['3', '1'],
      ['3', '25'],
      ['5', '25'],
    ],
    'SELECT DISTINCT': [['2'], ['25']],
  };

  it('writes each type after the ones it is built on', async () => {
    const types = await readPgTypeDumps(catalog(answers).read, 'shop');
    expect(types).toEqual([
      {
        name: 'mood',
        create: `CREATE TYPE "shop"."mood" AS ENUM ('ok', 'bad')`,
        drop: 'DROP TYPE IF EXISTS "shop"."mood"',
      },
      {
        name: 'b_pair',
        create:
          'CREATE TYPE "shop"."b_pair" AS ("mood" shop.mood, "Said by" text COLLATE pg_catalog."C")',
        drop: 'DROP TYPE IF EXISTS "shop"."b_pair"',
      },
      {
        name: 'a_list',
        create: `CREATE DOMAIN "shop"."a_list" AS shop.b_pair[] DEFAULT '{}' NOT NULL CONSTRAINT c CHECK (true)`,
        drop: 'DROP DOMAIN IF EXISTS "shop"."a_list"',
      },
      {
        name: 'span',
        create:
          'CREATE TYPE "shop"."span" AS RANGE (SUBTYPE = text, COLLATION = pg_catalog."C", SUBTYPE_OPCLASS = pg_catalog.text_pattern_ops)',
        drop: 'DROP TYPE IF EXISTS "shop"."span"',
      },
      {
        name: 'plain',
        create: 'CREATE DOMAIN "shop"."plain" AS text',
        drop: 'DROP DOMAIN IF EXISTS "shop"."plain"',
      },
    ]);
  });

  it('takes only what the chosen tables use, through other types as well', async () => {
    const { read, asked } = catalog(answers);
    const types = await readPgTypeDumps(read, 'shop', ['t']);
    expect(types.map((type) => type.name)).toEqual(['mood', 'b_pair', 'a_list']);
    expect(asked.at(-1)?.params).toEqual(['shop', ['t']]);
  });

  it('asks nothing more when the schema has no types, or no composite ones', async () => {
    const none = catalog({});
    expect(await readPgTypeDumps(none.read, undefined)).toEqual([]);
    expect(none.asked.map((query) => query.params)).toEqual([['public']]);
    const simple = catalog({ [TYPES]: [['1', 'mood', 'e', "'ok'", null, false, null, null]] });
    expect(await readPgTypeDumps(simple.read, 'shop')).toHaveLength(1);
    expect(simple.asked.some((query) => query.sql.includes('pg_range'))).toBe(false);
  });
});
