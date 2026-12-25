// The SQL line above a result against real servers (V19.1): names typed in any case must run,
// and what it suggests must be SQL the server takes.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { splitStatements } from '../../../src/core/sql/split';
import type { Driver } from '../../../src/drivers/driver';
import { driver as mysqlDriver } from '../../../src/drivers/mysql';
import { driver as postgresDriver } from '../../../src/drivers/postgres';
import { ConnectionManager } from '../../../src/services/connection-manager';
import { ConnectionStore } from '../../../src/services/connection-store';
import { MetadataCache } from '../../../src/services/metadata-cache';
import { QueryRunner } from '../../../src/services/query-runner';
import { ResultStore } from '../../../src/services/result-store';
import { cellText } from '../../../src/shared/cell-text';
import { SqlLine } from '../../../src/vscode/panels/sql-line-model';
import { testDatabase, type TestDatabaseId } from '../../helpers/databases';
import { FakeMemento, FakeSecretStorage, RecordingLogger } from '../../helpers/fakes';

const DOCUMENT = 'untitled:SqlLine.sql';

describe.each<{ id: TestDatabaseId; driver: 'mysql' | 'postgres'; implementation: Driver }>([
  { id: 'postgres', driver: 'postgres', implementation: postgresDriver },
  { id: 'mysql', driver: 'mysql', implementation: mysqlDriver },
  { id: 'mariadb', driver: 'mysql', implementation: mysqlDriver },
])('the SQL line on $id', ({ id, driver, implementation }) => {
  const quote = (name: string): string => implementation.dialect.quoteIdentifier(name);
  const table = quote('LinePacks');
  let manager: ConnectionManager;
  let results: ResultStore;
  let runner: QueryRunner;
  let line: SqlLine;
  let target: { connectionId: string };

  /** Runs a text as it is; the first column of the last result, or the server's message. */
  async function run(sql: string): Promise<string[] | string> {
    const outcome = await runner.run({
      documentUri: DOCUMENT,
      target,
      statements: splitStatements(sql, driver),
    });
    const failed = outcome.results.find((result) => result.error !== undefined);
    const last = outcome.results.at(-1);
    return (
      failed?.error?.message ??
      (last === undefined ? [] : (results.window(last.id, 0, 100)?.rows ?? [])).map((row) =>
        cellText(row[0] ?? null),
      )
    );
  }

  const place = () => ({ documentUri: DOCUMENT, target });

  /** Runs a text the way the line does. */
  const runTyped = async (sql: string): Promise<string[] | string> =>
    await run(await line.tidy(place(), sql));

  beforeAll(async () => {
    const db = testDatabase(id);
    const logger = new RecordingLogger();
    const store = new ConnectionStore({
      state: new FakeMemento(),
      secrets: new FakeSecretStorage(),
      logger,
    });
    manager = new ConnectionManager({
      store,
      drivers: { get: () => Promise.resolve(implementation) },
      logger,
    });
    results = new ResultStore();
    const cache = new MetadataCache({ logger });
    runner = new QueryRunner({
      manager,
      results,
      cache,
      limits: { rowLimit: () => 1000 },
      logger,
    });
    line = new SqlLine({ manager, store, cache, logger, enabled: () => true });
    const config = await store.add(
      { name: id, driver, host: db.host, port: db.port, user: db.user, database: db.database },
      db.password,
    );
    target = { connectionId: config.id };
    for (const sql of [
      `DROP TABLE IF EXISTS ${table}`,
      `CREATE TABLE ${table} (id INT PRIMARY KEY, ${quote('deletedAt')} INT, ${quote('order')} INT)`,
      `INSERT INTO ${table} VALUES (1, 0, 30), (2, 7, 20), (3, 0, 10)`,
    ]) {
      expect(await run(sql)).toEqual([]);
    }
  }, 60_000);

  afterAll(async () => {
    await run(`DROP TABLE IF EXISTS ${table}`);
    manager.dispose();
  });

  it('runs a statement typed in lower case', async () => {
    expect(await runTyped('select id from linepacks where deletedat = 0 order by id')).toEqual([
      '1',
      '3',
    ]);
    expect(
      await runTyped('select lp.deletedat from linepacks lp where lp.deletedat > 0 limit 5'),
    ).toEqual(['7']);
    expect(
      await runTyped('select linepacks.id from linepacks where linepacks.deletedat = 7'),
    ).toEqual(['2']);
    expect(await runTyped('update linepacks set deletedat = 8 where id = 2')).toEqual([]);
    expect(await runTyped('select deletedat from linepacks where id = 2')).toEqual(['8']);
  });

  it('keeps names the statement gives itself', async () => {
    expect(
      await runTyped('select count(*) as deletedat from linepacks order by deletedat'),
    ).toEqual(['3']);
    expect(
      await runTyped(
        'with deletedat as (select id from linepacks) select id from deletedat where id = 1',
      ),
    ).toEqual(['1']);
  });

  it('lets the server speak about a name that does not exist', async () => {
    expect(await runTyped('select nosuch from linepacks')).toContain('nosuch');
  });

  it('suggests SQL the server takes', async () => {
    const take = async (text: string): Promise<string> => {
      const offset = text.indexOf('|');
      const sql = text.replace('|', '');
      const hints = await line.hints(place(), sql, offset);
      const [first] = hints.items;
      expect(first, text).toBeDefined();
      return sql.slice(0, hints.from) + (first?.insert ?? '') + sql.slice(hints.to);
    };
    const from = await take('select id from linep|');
    expect(from).toBe(`select id from ${driver === 'postgres' ? '"LinePacks"' : 'LinePacks'}`);
    const where = await take(`${from} wh| id < 3 order by id`);
    expect(where).toContain(' WHERE id < 3');
    const column = await take(where.replace('id < 3', 'dele| = 0'));
    expect(await run(column)).toEqual(['1', '3']);
    // A column named like a keyword comes in quotes.
    expect(await run(await take(`select ord| from ${table} where id = 1`))).toEqual(['30']);
  });
});
