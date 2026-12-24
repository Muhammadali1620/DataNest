// Dumps of SQL Server (V5.2 on V6.2), checked the way the others are: the script is
// run on an empty database, everything must come back, and a second run over itself
// must work too.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Session } from '../../../src/drivers/driver';
import { driver } from '../../../src/drivers/mssql';
import type { SessionTarget } from '../../../src/services/connection-manager';
import { type ScriptChunk, ScriptRunner } from '../../../src/services/script-runner';
import { type DumpContent, SqlDumper } from '../../../src/services/sql-dump';
import type { ResolvedConnectionConfig } from '../../../src/shared/connection';
import { testDatabase } from '../../helpers/databases';
import { firstColumn, runAll } from '../../helpers/driver-run';
import { RecordingLogger } from '../../helpers/fakes';

const RESTORE = 'datanest_restore';

function config(database?: string): ResolvedConnectionConfig {
  const db = testDatabase('mssql');
  return {
    id: 'dump-mssql',
    name: 'mssql',
    driver: 'mssql',
    host: db.host,
    port: db.port,
    user: db.user,
    password: db.password,
    database: database ?? db.database,
  };
}

function manager(): ConstructorParameters<typeof SqlDumper>[0]['manager'] {
  const sessions = new Map<string, Session>();
  return {
    driverOf: () => Promise.resolve(driver),
    acquire: async (owner: string, target: SessionTarget) => {
      const session = await driver.openSession(config(target.database));
      sessions.set(owner, session);
      return session;
    },
    release: async (owner: string) => {
      await sessions.get(owner)?.close();
      sessions.delete(owner);
    },
  };
}

async function use<T>(database: string | undefined, run: (session: Session) => Promise<T>) {
  const session = await driver.openSession(config(database));
  try {
    return await run(session);
  } finally {
    await session.close();
  }
}

interface DumpOptions {
  readonly dropFirst?: boolean;
  readonly database?: string;
  readonly only?: readonly string[];
  readonly content?: DumpContent;
}

async function dump(schema: string, options: DumpOptions = {}): Promise<string> {
  const { database, only } = options;
  const scope = { schema };
  const relations = (
    await use(database, async (session) => session.metadata.listTables(scope))
  ).filter((table) => only?.includes(table.name) !== false);
  let script = '';
  await new SqlDumper({ manager: manager(), logger: new RecordingLogger() }).dump({
    target: { connectionId: 'c', ...(database === undefined ? {} : { database }) },
    scope,
    relations,
    wholeScope: only === undefined,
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

async function* parts(text: string): AsyncGenerator<ScriptChunk> {
  for (let offset = 0; offset < text.length; offset += 4096) {
    await Promise.resolve();
    const piece = text.slice(offset, offset + 4096);
    yield { text: piece, bytes: piece.length };
  }
}

async function restore(script: string): Promise<void> {
  const report = await new ScriptRunner({ manager: manager(), logger: new RecordingLogger() }).run({
    target: { connectionId: 'c', database: RESTORE },
    chunks: parts(script),
    continueOnError: false,
  });
  expect(report.stoppedAt, JSON.stringify(report.stoppedAt)).toBeUndefined();
  expect(report.failedCount).toBe(0);
}

async function rowsOf(database: string | undefined, table: string): Promise<string[]> {
  return await use(database, async (session) =>
    (await runAll(session, `SELECT * FROM ${table}`)).rows.map((row) => JSON.stringify(row)).sort(),
  );
}

describe('dumps of SQL Server', () => {
  let dbo = '';

  beforeAll(async () => {
    await use('master', async (session) => {
      await runAll(session, `DROP DATABASE IF EXISTS ${RESTORE}`);
      await runAll(session, `CREATE DATABASE ${RESTORE}`);
    });
    dbo = await dump('dbo');
  });

  afterAll(async () => {
    await use('master', async (session) => {
      await runAll(session, `ALTER DATABASE ${RESTORE} SET SINGLE_USER WITH ROLLBACK IMMEDIATE`);
      await runAll(session, `DROP DATABASE IF EXISTS ${RESTORE}`);
    });
  });

  it('writes every statement in a batch of its own, as sqlcmd reads it', () => {
    expect(dbo).toContain('\nGO\n');
    expect(dbo).toMatch(/SET IDENTITY_INSERT \[dbo\]\.\[customers\] ON;\nINSERT INTO/u);
    expect(dbo).toContain('DROP TABLE IF EXISTS');
    expect(dbo).not.toMatch(/CONSTRAINT \[(PK|DF|FK)__/u);
  });

  it('restores dbo on an empty database with the same rows and objects', async () => {
    await restore(dbo);
    for (const table of [
      'customers',
      'products',
      'orders',
      'order_items',
      'all_types',
      'big_table',
    ]) {
      expect(await rowsOf(RESTORE, table), table).toEqual(await rowsOf(undefined, table));
    }
    await use(RESTORE, async (session) => {
      expect(firstColumn(await runAll(session, 'SELECT dbo.order_total(1)'))).toEqual([
        { kind: 'decimal', text: '88.99' },
      ]);
      expect(firstColumn(await runAll(session, 'SELECT COUNT(*) FROM order_totals'))).toEqual([8]);
      expect(
        firstColumn(await runAll(session, 'SELECT NEXT VALUE FOR invoice_number_seq')),
      ).toEqual([1000]);
      // The trigger came back after the rows, and it works.
      await expect(
        runAll(session, 'INSERT INTO order_items VALUES (3, 1, 0, 1)'),
      ).rejects.toMatchObject({ code: 'constraint' });
      // Identity numbering goes on from where the source stands, deleted rows included (V18.5).
      const [last] = await use(undefined, async (source) =>
        firstColumn(await runAll(source, "SELECT CAST(IDENT_CURRENT('dbo.customers') AS int)")),
      );
      await runAll(session, "INSERT INTO customers (email) VALUES (N'new@example.com')");
      expect(
        firstColumn(
          await runAll(session, "SELECT id FROM customers WHERE email = N'new@example.com'"),
        ),
      ).toEqual([Number(last) + 1]);
      const description = await session.metadata.describeTable({
        schema: 'dbo',
        name: 'customers',
      });
      expect(description.comment).toBe('Shop customers');
      await expect(
        runAll(session, "INSERT INTO orders (customer_id, ordered_at) VALUES (999, '2024-01-01')"),
      ).rejects.toMatchObject({ code: 'constraint', driverCode: 547 });
    });
  });

  it('runs again over what it made', async () => {
    await restore(dbo);
    expect(await rowsOf(RESTORE, 'orders')).toEqual(await rowsOf(undefined, 'orders'));
  });

  it('restores another schema into a database that does not have it yet', async () => {
    await restore(await dump('inventory'));
    expect(await rowsOf(RESTORE, 'inventory.stock_levels')).toEqual(
      await rowsOf(undefined, 'inventory.stock_levels'),
    );
  });
});

describe('dumps of what a plain table is not (V17.4)', () => {
  const SOURCE = 'datanest_dump_source';
  const READ = `SELECT id, phone, note, [from], till, CONVERT(varchar(30), [from], 121) FROM shop.people`;
  const HISTORY = `SELECT id, phone, CONVERT(varchar(30), [from], 121), CONVERT(varchar(30), till, 121) FROM shop.a_people_was`;

  const run = async (database: string, ...statements: string[]): Promise<void> => {
    await use(database, async (session) => {
      for (const sql of statements) {
        await runAll(session, sql);
      }
    });
  };
  const rows = async (database: string, sql: string): Promise<string[]> =>
    await use(database, async (session) =>
      (await runAll(session, sql)).rows.map((row) => JSON.stringify(row)).sort(),
    );
  const remake = async (database: string): Promise<void> => {
    await run(
      'master',
      `IF DB_ID('${database}') IS NOT NULL ALTER DATABASE ${database} SET SINGLE_USER WITH ROLLBACK IMMEDIATE`,
      `DROP DATABASE IF EXISTS ${database}`,
      `CREATE DATABASE ${database}`,
    );
  };
  const shape = async (database: string): Promise<string[]> =>
    await rows(
      database,
      `SELECT t.name, t.temporal_type_desc, OBJECT_NAME(t.history_table_id), c.name, y.name,
              c.is_nullable, c.is_hidden, c.generated_always_type_desc
       FROM sys.tables t JOIN sys.columns c ON c.object_id = t.object_id
       JOIN sys.types y ON y.user_type_id = c.user_type_id`,
    );

  beforeAll(async () => {
    await remake(SOURCE);
    await remake(RESTORE);
    await run(
      SOURCE,
      'CREATE SCHEMA shop',
      'CREATE TYPE shop.Phone FROM varchar(20) NOT NULL',
      'CREATE TYPE shop.Unused FROM decimal(9, 3)',
      `CREATE TYPE shop.IdList AS TABLE (id int NOT NULL PRIMARY KEY, code nvarchar(10) NULL CHECK (code <> N''))`,
      'CREATE SEQUENCE shop.numbers AS int START WITH 5 INCREMENT BY 2',
      'CREATE SEQUENCE shop.unused AS int START WITH 9',
      'CREATE SEQUENCE shop.round AS tinyint START WITH 3 MINVALUE 1 MAXVALUE 3 CYCLE',
      'CREATE FUNCTION shop.positive(@x int) RETURNS bit AS BEGIN RETURN IIF(@x > 0, 1, 0) END',
      `CREATE TABLE shop.people (
         id int IDENTITY PRIMARY KEY, phone shop.Phone,
         note varchar(20) NULL, level int NOT NULL DEFAULT 1 CHECK (shop.positive(level) = 1),
         [from] datetime2 GENERATED ALWAYS AS ROW START HIDDEN NOT NULL CONSTRAINT df_from DEFAULT SYSUTCDATETIME(),
         till datetime2 GENERATED ALWAYS AS ROW END NOT NULL,
         PERIOD FOR SYSTEM_TIME ([from], till))
       WITH (SYSTEM_VERSIONING = ON (HISTORY_TABLE = shop.a_people_was, HISTORY_RETENTION_PERIOD = 6 MONTHS))`,
      `INSERT INTO shop.people (phone) VALUES ('1'), ('2')`,
      `UPDATE shop.people SET phone = '22', note = 'moved' WHERE id = 2`,
      `CREATE TABLE shop.stamped (id int PRIMARY KEY DEFAULT (NEXT VALUE FOR shop.numbers), version rowversion, txt varchar(10))`,
      `INSERT INTO shop.stamped (txt) VALUES ('a'), ('b')`,
      'SELECT NEXT VALUE FOR shop.round',
      // Views and functions that need each other, named against the alphabet.
      'CREATE FUNCTION shop.label(@id int) RETURNS varchar(30) AS BEGIN RETURN (SELECT phone FROM shop.people WHERE id = @id) END',
      'CREATE VIEW shop.b_labels AS SELECT id, shop.label(id) AS label FROM shop.people',
      'CREATE FUNCTION shop.labelled() RETURNS TABLE AS RETURN SELECT label FROM shop.b_labels',
      'CREATE VIEW shop.a_all AS SELECT label FROM shop.labelled()',
      'CREATE PROCEDURE shop.take @ids shop.IdList READONLY AS SELECT id FROM @ids',
    );
  }, 60_000);

  afterAll(async () => {
    await run(
      'master',
      ...[SOURCE, RESTORE].flatMap((name) => [
        `ALTER DATABASE ${name} SET SINGLE_USER WITH ROLLBACK IMMEDIATE`,
        `DROP DATABASE ${name}`,
      ]),
    );
  });

  it('brings back a temporal table with its history, rowversion, types and order', async () => {
    const script = await dump('shop', { database: SOURCE });
    for (const pass of [1, 2]) {
      await restore(script);
      for (const query of [
        READ,
        HISTORY,
        'SELECT id, txt FROM shop.stamped',
        'SELECT * FROM shop.a_all',
      ]) {
        expect(await rows(RESTORE, query), `${query}, pass ${pass}`).toEqual(
          await rows(SOURCE, query),
        );
      }
      expect(await shape(RESTORE)).toEqual(await shape(SOURCE));
    }
    await run(
      RESTORE,
      `INSERT INTO shop.stamped (txt) VALUES ('new')`,
      // Versioning goes on: the old row moves to the history.
      `UPDATE shop.people SET phone = '11' WHERE id = 1`,
      'DECLARE @ids shop.IdList; INSERT INTO @ids (id) VALUES (1); EXEC shop.take @ids',
    );
    expect(await rows(RESTORE, `SELECT id FROM shop.stamped WHERE txt = 'new'`)).toEqual(['[9]']);
    expect(await rows(RESTORE, 'SELECT COUNT(*) FROM shop.a_people_was')).toEqual(['[2]']);
    expect(await rows(RESTORE, 'SELECT NEXT VALUE FOR shop.unused')).toEqual(['[9]']);
    // At its end the sequence starts over.
    expect(await rows(RESTORE, 'SELECT NEXT VALUE FOR shop.round')).toEqual(['[1]']);
    expect(
      await rows(RESTORE, `SELECT history_retention_period FROM sys.tables WHERE name = 'people'`),
    ).toEqual(['[6]']);
  }, 60_000);

  it('puts rows into a temporal table that is there', async () => {
    await restore(await dump('shop', { database: SOURCE, content: 'structure' }));
    await restore(await dump('shop', { database: SOURCE, content: 'data' }));
    expect(await rows(RESTORE, READ)).toEqual(await rows(SOURCE, READ));
    expect(await rows(RESTORE, HISTORY)).toEqual(await rows(SOURCE, HISTORY));
    expect(await shape(RESTORE)).toEqual(await shape(SOURCE));
  }, 60_000);

  it('gives a temporal table chosen alone a history of its own', async () => {
    const script = await dump('shop', { database: SOURCE, only: ['people'] });
    expect(script).toContain('CREATE TYPE [shop].[Phone]');
    expect(script).not.toContain('[Unused]');
    expect(script).not.toContain('IdList');
    await remake(RESTORE);
    await run(
      RESTORE,
      'CREATE SCHEMA shop',
      'CREATE FUNCTION shop.positive(@x int) RETURNS bit AS BEGIN RETURN 1 END',
    );
    await restore(script);
    expect(await rows(RESTORE, READ)).toEqual(await rows(SOURCE, READ));
    expect(await rows(RESTORE, `SELECT COUNT(*) FROM sys.tables WHERE temporal_type = 2`)).toEqual([
      '[1]',
    ]);
  }, 60_000);

  it('shows a temporal table as one that can be created', async () => {
    const statements = await use(SOURCE, async (session) =>
      session.metadata.getDefinition({ kind: 'table', schema: 'shop', name: 'people' }),
    );
    expect(statements[0]).toContain('GENERATED ALWAYS AS ROW START HIDDEN NOT NULL');
    await remake(RESTORE);
    await run(
      RESTORE,
      'CREATE SCHEMA shop',
      'CREATE TYPE shop.Phone FROM varchar(20) NOT NULL',
      'CREATE FUNCTION shop.positive(@x int) RETURNS bit AS BEGIN RETURN 1 END',
      ...statements,
    );
    expect((await shape(RESTORE)).filter((row) => row.startsWith('["people"'))).toEqual(
      (await shape(SOURCE)).filter((row) => row.startsWith('["people"')),
    );
  }, 60_000);
});

describe('identity numbers in a dump (V18.5)', () => {
  const SOURCE_TABLES = ['id_gone', 'id_empty', 'id_new', 'id_step'];
  const RESTORED = 'datanest_identity';

  /** Runs statements one by one in a database. */
  const all = async (
    database: string | undefined,
    statements: readonly string[],
  ): Promise<void> => {
    await use(database, async (session) => {
      for (const statement of statements) {
        await runAll(session, statement);
      }
    });
  };
  const dropTables = SOURCE_TABLES.map((table) => `DROP TABLE IF EXISTS dbo.${table}`);

  beforeAll(async () => {
    await all('master', [`DROP DATABASE IF EXISTS ${RESTORED}`, `CREATE DATABASE ${RESTORED}`]);
    await all(undefined, [
      ...dropTables,
      'CREATE TABLE dbo.id_gone (id int IDENTITY(1,1) PRIMARY KEY, note varchar(10))',
      'CREATE TABLE dbo.id_empty (id bigint IDENTITY(5,5) PRIMARY KEY, note varchar(10))',
      'CREATE TABLE dbo.id_new (id int IDENTITY(7,1) PRIMARY KEY, note varchar(10))',
      'CREATE TABLE dbo.id_step (id decimal(9,0) IDENTITY(-1,-3) PRIMARY KEY, note varchar(10))',
      "INSERT INTO dbo.id_gone (note) VALUES ('a'), ('b'), ('c')",
      'DELETE FROM dbo.id_gone WHERE id > 1',
      "INSERT INTO dbo.id_empty (note) VALUES ('a'), ('b')",
      'DELETE FROM dbo.id_empty',
      "INSERT INTO dbo.id_step (note) VALUES ('a'), ('b')",
    ]);
  });

  afterAll(async () => {
    await all(undefined, dropTables);
    await all('master', [
      `ALTER DATABASE ${RESTORED} SET SINGLE_USER WITH ROLLBACK IMMEDIATE`,
      `DROP DATABASE IF EXISTS ${RESTORED}`,
    ]);
  });

  /** The number the next row of each table gets. */
  const next = async (): Promise<Record<string, unknown>> =>
    await use(RESTORED, async (session) => {
      const found: Record<string, unknown> = {};
      for (const table of SOURCE_TABLES) {
        const inserted = await runAll(
          session,
          `INSERT INTO dbo.${table} (note) OUTPUT CAST(inserted.id AS varchar(40)) VALUES ('next')`,
        );
        found[table] = inserted.rows[0]?.[0];
      }
      return found;
    });

  const load = async (script: string): Promise<void> => {
    const report = await new ScriptRunner({
      manager: manager(),
      logger: new RecordingLogger(),
    }).run({
      target: { connectionId: 'c', database: RESTORED },
      chunks: parts(script),
      continueOnError: false,
    });
    expect(report.stoppedAt, JSON.stringify(report.stoppedAt)).toBeUndefined();
  };

  it('never gives a deleted number out again, in new tables and in used ones', async () => {
    const wanted = { id_gone: '4', id_empty: '15', id_new: '7', id_step: '-7' };
    await load(await dump('dbo', { only: SOURCE_TABLES }));
    expect(await next()).toEqual(wanted);
    // Rows alone, into tables that had rows before.
    await all(
      RESTORED,
      SOURCE_TABLES.map((table) => `DELETE FROM dbo.${table}`),
    );
    await load(await dump('dbo', { only: SOURCE_TABLES, content: 'data', dropFirst: false }));
    expect(await next()).toEqual({ ...wanted, id_new: '8' });
  }, 60_000);
});
