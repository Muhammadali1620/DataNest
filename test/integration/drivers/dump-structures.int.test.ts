// Dumps of what a plain table is not (V17.4): partitions, inheritance, foreign tables,
// types built on types, sequences and routines that need each other. A script is right when
// it loads into an empty database, twice, and everything there is as it was.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TableInfo } from '../../../src/core/model/objects';
import type { Driver, Session } from '../../../src/drivers/driver';
import { driver as mysqlDriver } from '../../../src/drivers/mysql';
import { driver as postgresDriver } from '../../../src/drivers/postgres';
import type { SessionTarget } from '../../../src/services/connection-manager';
import { type ScriptChunk, ScriptRunner } from '../../../src/services/script-runner';
import { type DumpContent, SqlDumper } from '../../../src/services/sql-dump';
import type { ResolvedConnectionConfig } from '../../../src/shared/connection';
import { testDatabase } from '../../helpers/databases';
import { firstColumn, runAll } from '../../helpers/driver-run';
import { RecordingLogger } from '../../helpers/fakes';

class Server {
  constructor(
    readonly driver: Driver,
    readonly config: (database: string) => ResolvedConnectionConfig,
  ) {}

  manager(): ConstructorParameters<typeof SqlDumper>[0]['manager'] {
    const sessions = new Map<string, Session>();
    return {
      driverOf: () => Promise.resolve(this.driver),
      acquire: async (owner: string, target: SessionTarget) => {
        const session = await this.driver.openSession(this.config(target.database ?? ''));
        sessions.set(owner, session);
        return session;
      },
      release: async (owner: string) => {
        await sessions.get(owner)?.close();
        sessions.delete(owner);
      },
    };
  }

  async run(database: string, ...statements: string[]): Promise<void> {
    const session = await this.driver.openSession(this.config(database));
    try {
      for (const sql of statements) {
        await runAll(session, sql);
      }
    } finally {
      await session.close();
    }
  }

  /** Rows of a query as text, in a fixed order. */
  async rows(database: string, sql: string): Promise<string[]> {
    const session = await this.driver.openSession(this.config(database));
    try {
      return (await runAll(session, sql)).rows.map((row) => JSON.stringify(row)).sort();
    } finally {
      await session.close();
    }
  }

  async value(database: string, sql: string): Promise<unknown> {
    const session = await this.driver.openSession(this.config(database));
    try {
      return firstColumn(await runAll(session, sql))[0];
    } finally {
      await session.close();
    }
  }

  async dump(
    database: string,
    schema: string | undefined,
    options: {
      readonly only?: readonly string[];
      readonly content?: DumpContent;
      readonly dropFirst?: boolean;
    } = {},
  ): Promise<string> {
    const scope = schema === undefined ? { database } : { database, schema };
    const session = await this.driver.openSession(this.config(database));
    let relations: TableInfo[];
    try {
      relations = await session.metadata.listTables(scope);
    } finally {
      await session.close();
    }
    let script = '';
    await new SqlDumper({ manager: this.manager(), logger: new RecordingLogger() }).dump({
      target: { connectionId: 'c', database },
      scope,
      relations: relations.filter((table) => options.only?.includes(table.name) !== false),
      wholeScope: options.only === undefined,
      content: options.content ?? 'all',
      dropFirst: options.dropFirst ?? true,
      sink: {
        write: (text: string) => {
          script += text;
          return Promise.resolve();
        },
      },
      source: 'test',
    });
    return script;
  }

  async restore(database: string, script: string): Promise<void> {
    const report = await new ScriptRunner({
      manager: this.manager(),
      logger: new RecordingLogger(),
    }).run({
      target: { connectionId: 'c', database },
      chunks: parts(script),
      continueOnError: false,
    });
    expect(report.stoppedAt, JSON.stringify(report.stoppedAt)).toBeUndefined();
    expect(report.failedCount).toBe(0);
  }
}

async function* parts(text: string): AsyncGenerator<ScriptChunk> {
  for (let offset = 0; offset < text.length; offset += 4096) {
    await Promise.resolve();
    const piece = text.slice(offset, offset + 4096);
    yield { text: piece, bytes: piece.length };
  }
}

const SOURCE = 'datanest_dump_source';
const TARGET = 'datanest_dump_target';

describe('postgres', () => {
  const db = testDatabase('postgres');
  const server = new Server(postgresDriver, (database) => ({
    id: 'dump-pg',
    name: 'pg',
    driver: 'postgres',
    host: db.host,
    port: db.port,
    user: db.user,
    password: db.password,
    database,
  }));
  const main = db.database;

  /** What the catalog says about the schema, for comparing two databases. */
  const shape = async (database: string): Promise<string[]> => [
    ...(await server.rows(
      database,
      `SELECT c.relname, c.relkind::text, pg_get_expr(c.relpartbound, c.oid),
              CASE WHEN c.relkind = 'p' THEN pg_get_partkeydef(c.oid) END,
              (SELECT string_agg(i.inhparent::regclass::text, ',' ORDER BY i.inhseqno)
               FROM pg_inherits i WHERE i.inhrelid = c.oid)
       FROM pg_class c WHERE c.relnamespace = 'shop'::regnamespace AND c.relkind <> 'c'`,
    )),
    ...(await server.rows(
      database,
      `SELECT conrelid::regclass::text, conname, contype::text, pg_get_constraintdef(oid), conparentid <> 0
       FROM pg_constraint WHERE connamespace = 'shop'::regnamespace AND contype <> 'n'`,
    )),
    ...(await server.rows(
      database,
      `SELECT tgrelid::regclass::text, tgname, pg_get_triggerdef(oid) FROM pg_trigger
       WHERE NOT tgisinternal
         AND tgrelid IN (SELECT oid FROM pg_class WHERE relnamespace = 'shop'::regnamespace)`,
    )),
    ...(await server.rows(
      database,
      `SELECT p.oid::regprocedure::text, pg_get_functiondef(p.oid) FROM pg_proc p
       WHERE p.pronamespace = 'shop'::regnamespace AND p.prokind IN ('f', 'p')`,
    )),
    ...(await server.rows(
      database,
      `SELECT attrelid::regclass::text, attname, format_type(atttypid, atttypmod), attidentity::text, attnotnull
       FROM pg_attribute WHERE attnum > 0 AND NOT attisdropped
         AND attrelid IN (SELECT oid FROM pg_class WHERE relnamespace = 'shop'::regnamespace
                          AND relkind IN ('r', 'p', 'v', 'm', 'f', 'c'))`,
    )),
    ...(await server.rows(
      database,
      `SELECT sequencename, last_value::text, start_value::text FROM pg_sequences WHERE schemaname = 'shop'`,
    )),
  ];

  const recreate = async (database: string): Promise<void> => {
    await server.run(main, `DROP DATABASE IF EXISTS ${database}`, `CREATE DATABASE ${database}`);
  };

  beforeAll(async () => {
    await recreate(SOURCE);
    await recreate(TARGET);
    await server.run(
      SOURCE,
      'CREATE SCHEMA shop',
      'CREATE SCHEMA archive',
      'CREATE EXTENSION postgres_fdw',
      `CREATE SERVER "far away" FOREIGN DATA WRAPPER postgres_fdw OPTIONS (host 'nowhere.invalid', dbname 'it''s')`,
      'SET search_path = shop',
      // Types built on types, named so that the alphabet gets them wrong.
      `CREATE TYPE z_mood AS ENUM ('ok', 'it''s bad')`,
      `CREATE DOMAIN y_short AS varchar(10) CONSTRAINT not_empty CHECK (VALUE <> '')`,
      'CREATE TYPE a_note AS (mood z_mood, words y_short[], "Said At" timestamp)',
      'CREATE DOMAIN b_notes AS a_note[]',
      'CREATE TYPE c_span AS RANGE (SUBTYPE = float8, SUBTYPE_DIFF = float8mi)',
      // A sequence that several tables share, far ahead of the rows.
      'CREATE SEQUENCE shared_ids START 100 INCREMENT 5',
      'CREATE SEQUENCE unused_ids START 7',
      'CREATE SEQUENCE moved_ids START 1',
      `SELECT setval('moved_ids', 500, false)`,
      // Called by a default and a check of a table.
      `CREATE FUNCTION checked(x int) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT x > 0'`,
      `CREATE FUNCTION a_default() RETURNS int LANGUAGE plpgsql AS 'BEGIN RETURN 5; END'`,
      `CREATE TABLE customers (id int PRIMARY KEY DEFAULT nextval('shared_ids'), level int DEFAULT a_default(),
         note a_note, more b_notes, span c_span, CHECK (checked(level)))`,
      `INSERT INTO customers (note, more, span) VALUES
         (ROW('ok', ARRAY['a','b']::y_short[], '2024-01-02'), NULL, '[1.5,2.5)'), (NULL, NULL, NULL)`,
      `SELECT nextval('shared_ids'), nextval('shared_ids')`,
      // Partitions of partitions, one of them in another schema and one sorting before its parent.
      `CREATE TABLE events (id bigint GENERATED ALWAYS AS IDENTITY, at date NOT NULL, kind text NOT NULL,
         customer int CONSTRAINT to_customer REFERENCES customers, PRIMARY KEY (id, at, kind),
         CONSTRAINT kind_said CHECK (kind <> '')) PARTITION BY RANGE (at)`,
      `CREATE TABLE a_2023 PARTITION OF events FOR VALUES FROM ('2023-01-01') TO ('2024-01-01')`,
      `CREATE TABLE events_2024 PARTITION OF events FOR VALUES FROM ('2024-01-01') TO ('2025-01-01')
         PARTITION BY LIST (kind)`,
      `CREATE TABLE events_2024_in PARTITION OF events_2024 FOR VALUES IN ('in')`,
      `CREATE TABLE archive.events_2024_rest PARTITION OF events_2024 DEFAULT`,
      `CREATE TABLE events_later PARTITION OF events DEFAULT`,
      'CREATE INDEX events_kind ON events (kind)',
      'CREATE INDEX only_2023 ON a_2023 (customer)',
      `CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN NEW.kind := lower(NEW.kind); RETURN NEW; END'`,
      'CREATE TRIGGER lower_kind BEFORE INSERT ON events FOR EACH ROW EXECUTE FUNCTION touch()',
      'CREATE TRIGGER own_2023 BEFORE UPDATE ON a_2023 FOR EACH ROW EXECUTE FUNCTION touch()',
      `INSERT INTO events (at, kind, customer) VALUES ('2023-05-01', 'IN', 100), ('2024-05-01', 'in', 105),
         ('2024-06-01', 'out', NULL), ('2030-01-01', 'x', NULL)`,
      `DELETE FROM events WHERE kind = 'x'`,
      // A key that points at a partitioned table.
      `CREATE TABLE a_reply (id serial PRIMARY KEY, event_id bigint, event_at date, event_kind text,
         CONSTRAINT to_event FOREIGN KEY (event_id, event_at, event_kind) REFERENCES events)`,
      `INSERT INTO a_reply (event_id, event_at, event_kind) VALUES (2, '2024-05-01', 'in')`,
      // Tables that inherit: the parent's rows are its own only.
      'CREATE TABLE people (name text NOT NULL, CONSTRAINT named CHECK (length(name) > 0))',
      'CREATE TABLE a_worker (salary numeric) INHERITS (people)',
      `INSERT INTO people VALUES ('Anna')`,
      `INSERT INTO a_worker VALUES ('Boris', 10.5)`,
      // A table on another server, which is not there.
      `CREATE FOREIGN TABLE far_orders (id int OPTIONS (column_name 'order id') NOT NULL, total numeric DEFAULT 0)
         SERVER "far away" OPTIONS (table_name 'orders')`,
      `COMMENT ON FOREIGN TABLE far_orders IS 'not ours'`,
      // Routines and views that need each other and the tables.
      `CREATE FUNCTION a_customer(c customers) RETURNS text LANGUAGE sql AS 'SELECT c.id::text'`,
      `CREATE FUNCTION all_customers() RETURNS SETOF customers LANGUAGE sql AS 'SELECT * FROM shop.customers'`,
      'CREATE VIEW b_customers AS SELECT id, a_customer(c) AS label FROM customers c',
      `CREATE FUNCTION count_labels() RETURNS bigint LANGUAGE sql
         BEGIN ATOMIC SELECT 1; SELECT CASE WHEN count(*) > 0 THEN count(*) ELSE 0 END FROM b_customers; END`,
      'CREATE VIEW a_total AS SELECT count_labels() AS labels',
      'CREATE MATERIALIZED VIEW a_kept AS SELECT labels FROM a_total',
      `CREATE PROCEDURE clean(d date DEFAULT now()) LANGUAGE sql BEGIN ATOMIC DELETE FROM events WHERE at < d; END`,
    );
  }, 60_000);

  afterAll(async () => {
    await server.run(
      main,
      `DROP DATABASE IF EXISTS ${SOURCE}`,
      `DROP DATABASE IF EXISTS ${TARGET}`,
    );
  });

  const TABLES = [
    'shop.customers',
    'shop.events',
    'ONLY shop.a_2023',
    'shop.events_2024_in',
    'archive.events_2024_rest',
    'shop.a_reply',
    'ONLY shop.people',
    'shop.a_worker',
    'shop.a_total',
    'shop.a_kept',
  ];
  const sameRows = async (tables: readonly string[]): Promise<void> => {
    for (const table of tables) {
      expect(await server.rows(TARGET, `SELECT * FROM ${table}`), table).toEqual(
        await server.rows(SOURCE, `SELECT * FROM ${table}`),
      );
    }
  };

  it('brings a schema back as it was, and again over itself', async () => {
    const script = await server.dump(SOURCE, 'shop');
    for (const pass of [1, 2]) {
      await server.restore(TARGET, script);
      await sameRows(TABLES);
      expect(await shape(TARGET), `pass ${pass}`).toEqual(await shape(SOURCE));
    }
    // Each row is written once, by the table that holds it.
    expect(script.match(/'2024-06-01'/gu)).toHaveLength(1);
    expect(script.match(/'Boris'/gu)).toHaveLength(1);
    // New rows go on from where the numbers stand, not from the highest one left.
    expect(
      await server.value(
        TARGET,
        `INSERT INTO shop.events (at, kind) VALUES ('2024-07-01', 'in') RETURNING id::int`,
      ),
    ).toBe(5);
    expect(await server.value(TARGET, `SELECT nextval('shop.shared_ids')::int`)).toBe(120);
    expect(await server.value(TARGET, `SELECT nextval('shop.unused_ids')::int`)).toBe(7);
    expect(await server.value(TARGET, `SELECT nextval('shop.moved_ids')::int`)).toBe(500);
  }, 60_000);

  it('takes the partitions along with a parent chosen alone', async () => {
    await recreate(TARGET);
    await server.run(
      TARGET,
      'CREATE SCHEMA shop',
      'CREATE TABLE shop.customers (id int PRIMARY KEY)',
      `CREATE FUNCTION shop.touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'`,
    );
    await server.run(TARGET, 'INSERT INTO shop.customers (id) VALUES (100), (105)');
    const script = await server.dump(SOURCE, 'shop', { only: ['events'] });
    await server.restore(TARGET, script);
    await sameRows(['shop.events', 'shop.a_2023', 'archive.events_2024_rest']);
    // Rows alone go into the tables that are there.
    await server.run(TARGET, 'DELETE FROM shop.events');
    await server.restore(
      TARGET,
      await server.dump(SOURCE, 'shop', { only: ['events'], content: 'data' }),
    );
    await sameRows(['shop.events', 'archive.events_2024_rest']);
  }, 60_000);

  it('writes a partition chosen alone as a table with its own keys and triggers', async () => {
    const script = await server.dump(SOURCE, 'shop', { only: ['a_2023'] });
    expect(script).not.toContain('ATTACH PARTITION');
    expect(script).toContain('ADD CONSTRAINT "to_customer" FOREIGN KEY');
    expect(script).toContain('CREATE TRIGGER lower_kind');
    await server.run(TARGET, 'DROP TABLE shop.events');
    await server.restore(TARGET, script);
    expect(await server.value(TARGET, 'SELECT count(*)::int FROM shop.a_2023')).toBe(1);
  }, 60_000);

  it('writes only the types the chosen tables use, down to the last one', async () => {
    const script = await server.dump(SOURCE, 'shop', { only: ['customers'] });
    const created = [...script.matchAll(/CREATE (?:TYPE|DOMAIN) "shop"\."(\w+)"/gu)].map(
      (m) => m[1],
    );
    expect(created).toEqual(['z_mood', 'y_short', 'a_note', 'b_notes', 'c_span']);
    expect(await server.dump(SOURCE, 'shop', { only: ['people'] })).not.toMatch(
      /CREATE (?:TYPE|DOMAIN)/u,
    );
  });
});

describe('mariadb', () => {
  const db = testDatabase('mariadb');
  const server = new Server(mysqlDriver, (database) => ({
    id: 'dump-maria',
    name: 'maria',
    driver: 'mysql',
    host: db.host,
    port: db.port,
    user: 'root',
    password: 'datanest_root',
    database,
  }));
  const main = db.database;

  beforeAll(async () => {
    await server.run(
      main,
      ...[SOURCE, TARGET].flatMap((name) => [
        `DROP DATABASE IF EXISTS ${name}`,
        `CREATE DATABASE ${name}`,
      ]),
    );
    await server.run(
      SOURCE,
      'CREATE SEQUENCE s START WITH 5 INCREMENT BY 3 CACHE 10',
      'CREATE SEQUENCE unused START WITH 9',
      'CREATE TABLE t (id int PRIMARY KEY DEFAULT nextval(s), txt varchar(40))',
      `INSERT INTO t (txt) VALUES ('nextval(\`${SOURCE}\`.\`s\`)'), ('b')`,
      `CREATE TABLE versioned (id int PRIMARY KEY, a timestamp(6) GENERATED ALWAYS AS ROW START,
         b timestamp(6) GENERATED ALWAYS AS ROW END, PERIOD FOR SYSTEM_TIME (a, b)) WITH SYSTEM VERSIONING`,
      'INSERT INTO versioned (id) VALUES (1), (2)',
      'CREATE FUNCTION twice(x int) RETURNS int DETERMINISTIC RETURN x * 2',
      'CREATE VIEW doubled AS SELECT twice(id) AS d FROM t',
      'CREATE FUNCTION all_doubled() RETURNS int READS SQL DATA RETURN (SELECT sum(d) FROM doubled)',
      'CREATE VIEW a_sum AS SELECT all_doubled() AS total',
    );
  }, 60_000);

  afterAll(async () => {
    await server.run(
      main,
      `DROP DATABASE IF EXISTS ${SOURCE}`,
      `DROP DATABASE IF EXISTS ${TARGET}`,
    );
  });

  it('brings back sequences where they stand and views that call functions', async () => {
    const script = await server.dump(SOURCE, undefined);
    for (const pass of [1, 2]) {
      await server.restore(TARGET, script);
      for (const query of ['SELECT * FROM t', 'SELECT id FROM versioned', 'SELECT * FROM a_sum']) {
        expect(await server.rows(TARGET, query), `${query}, pass ${pass}`).toEqual(
          await server.rows(SOURCE, query),
        );
      }
      // A number once given out, or cached to be, does not come again.
      await server.run(TARGET, "INSERT INTO t (txt) VALUES ('new')");
      expect(await server.value(TARGET, "SELECT id FROM t WHERE txt = 'new'")).toBe(35);
      expect(Number(await server.value(TARGET, 'SELECT nextval(unused)'))).toBe(9);
    }
    // The table draws from the sequence beside it, not from the one it was copied from.
    const [create] = await server.rows(TARGET, 'SHOW CREATE TABLE t');
    expect(create).toContain(`nextval(\`${TARGET}\`.\`s\`)`);
  }, 60_000);
});

describe('mysql', () => {
  const db = testDatabase('mysql');
  const server = new Server(mysqlDriver, (database) => ({
    id: 'dump-mysql',
    name: 'mysql',
    driver: 'mysql',
    host: db.host,
    port: db.port,
    user: 'root',
    password: 'datanest_root',
    database,
  }));
  const main = db.database;

  afterAll(async () => {
    await server.run(
      main,
      `DROP DATABASE IF EXISTS ${SOURCE}`,
      `DROP DATABASE IF EXISTS ${TARGET}`,
    );
  });

  it('puts functions before the views that call them', async () => {
    await server.run(
      main,
      ...[SOURCE, TARGET].flatMap((name) => [
        `DROP DATABASE IF EXISTS ${name}`,
        `CREATE DATABASE ${name}`,
      ]),
    );
    await server.run(
      SOURCE,
      'CREATE TABLE t (id int PRIMARY KEY) PARTITION BY HASH (id) PARTITIONS 3',
      'INSERT INTO t VALUES (1), (2), (3)',
      'CREATE FUNCTION twice(x int) RETURNS int DETERMINISTIC RETURN x * 2',
      'CREATE VIEW doubled AS SELECT twice(id) AS d FROM t',
      'CREATE FUNCTION all_doubled() RETURNS int READS SQL DATA RETURN (SELECT sum(d) FROM doubled)',
      'CREATE VIEW a_sum AS SELECT all_doubled() AS total',
    );
    const script = await server.dump(SOURCE, undefined);
    for (const pass of [1, 2]) {
      await server.restore(TARGET, script);
      expect(await server.rows(TARGET, 'SELECT * FROM a_sum'), `pass ${pass}`).toEqual(
        await server.rows(SOURCE, 'SELECT * FROM a_sum'),
      );
    }
    expect(Number(await server.value(TARGET, 'SELECT total FROM a_sum'))).toBe(12);
  }, 60_000);
});
