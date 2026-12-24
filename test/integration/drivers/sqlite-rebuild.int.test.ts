// The designer's rebuild of a real SQLite table keeps its CHECKs, WITHOUT ROWID / STRICT,
// indexes, triggers and views while the columns change.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Session } from '../../../src/drivers/driver';
import { createSqliteDriver } from '../../../src/drivers/sqlite';
import { designFromStructure } from '../../../src/services/table-structure';
import type { TableDesign } from '../../../src/shared/table-design';
import { buildSqliteWorker, type BuiltWorker } from '../../helpers/sqlite-worker';
import { firstColumn, runAll } from '../../helpers/driver-run';

describe('sqlite designer rebuild', () => {
  let worker: BuiltWorker;
  let driver: Driver;
  let session: Session;
  let dir: string;

  async function alter(
    table: string,
    edit: (design: TableDesign) => TableDesign,
  ): Promise<readonly string[]> {
    const structure = await session.metadata.describeTable({ name: table });
    const loaded = designFromStructure({ name: table }, structure);
    const plan = driver.dialect.ddl.alterTable(
      { name: table },
      loaded.design,
      edit(loaded.design),
      loaded.background,
    );
    try {
      for (const statement of plan.statements) {
        await runAll(session, statement);
      }
    } catch (error) {
      for (const statement of plan.recovery) {
        await runAll(session, statement).catch(() => undefined);
      }
      throw error;
    }
    return plan.statements;
  }

  async function createText(table: string): Promise<string> {
    const [text] = firstColumn(
      await runAll(session, `SELECT sql FROM sqlite_master WHERE name = '${table}'`),
    );
    return typeof text === 'string' ? text : '';
  }

  beforeAll(async () => {
    worker = await buildSqliteWorker();
    driver = createSqliteDriver({ workerPath: worker.workerPath });
    dir = mkdtempSync(join(tmpdir(), 'datanest-sqlite-rebuild-'));
    session = await driver.openSession({
      id: 'test-sqlite-rebuild',
      name: 'rebuild',
      driver: 'sqlite',
      file: join(dir, 'rebuild.db'),
    });
    await runAll(
      session,
      `CREATE TABLE products (
         id INTEGER PRIMARY KEY,
         price REAL NOT NULL CHECK (price > 0),
         qty INTEGER DEFAULT 1,
         note TEXT,
         CONSTRAINT qty_ok CHECK (qty >= 0),
         CONSTRAINT note_ok CHECK (note IS NULL OR length(note) < 50)
       )`,
    );
    await runAll(session, "INSERT INTO products (id, price, qty, note) VALUES (1, 5, 2, 'a')");
    await runAll(session, 'CREATE INDEX ix_price ON products (price)');
    await runAll(session, 'CREATE VIEW cheap AS SELECT id FROM products WHERE price < 6');
    await runAll(
      session,
      `CREATE TABLE strict_t (id INTEGER PRIMARY KEY, n INTEGER CHECK (n <> 13), s TEXT) STRICT`,
    );
    await runAll(session, `CREATE TABLE rowless (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID`);
  });

  afterAll(async () => {
    await session.close();
    worker.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps every check when a column changes type, and enforces them', async () => {
    await alter('products', (design) => ({
      ...design,
      columns: design.columns.map((c) => (c.name === 'qty' ? { ...c, type: 'bigint' } : c)),
    }));
    const text = await createText('products');
    expect(text).toMatch(/CHECK \(price > 0\)/);
    expect(text).toMatch(/qty_ok/);
    expect(text).toMatch(/note_ok/);
    await expect(
      runAll(session, 'INSERT INTO products (id, price, qty) VALUES (2, -1, 1)'),
    ).rejects.toThrow();
    await expect(
      runAll(session, 'INSERT INTO products (id, price, qty) VALUES (2, 1, -1)'),
    ).rejects.toThrow();
    expect(firstColumn(await runAll(session, 'SELECT id FROM cheap'))).toEqual([1]);
    expect(
      firstColumn(await runAll(session, "SELECT name FROM sqlite_master WHERE name='ix_price'")),
    ).toEqual(['ix_price']);
  });

  it('keeps a partial index partial, and a trigger right after a rename', async () => {
    for (const sql of [
      'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, age INTEGER, gone INTEGER DEFAULT 0)',
      'CREATE TABLE audit (id INTEGER PRIMARY KEY, name TEXT)',
      'CREATE UNIQUE INDEX ux_users ON users (name) WHERE gone = 0',
      'CREATE TRIGGER tr_users AFTER INSERT ON users BEGIN INSERT INTO audit (name) VALUES (NEW.name); END',
      "INSERT INTO users (name, gone) VALUES ('Ann', 1)",
    ]) {
      await runAll(session, sql);
    }
    await alter('users', (design) => ({
      ...design,
      columns: design.columns.map((c) =>
        c.name === 'name' ? { ...c, name: 'title' } : c.name === 'age' ? { ...c, type: 'text' } : c,
      ),
    }));
    // The same name again: one of the two is gone, so the index lets it in.
    await runAll(session, "INSERT INTO users (title) VALUES ('Ann')");
    await expect(runAll(session, "INSERT INTO users (title) VALUES ('Ann')")).rejects.toMatchObject(
      { code: 'constraint' },
    );
    expect(firstColumn(await runAll(session, 'SELECT name FROM audit'))).toEqual(['Ann', 'Ann']);
    expect(await createText('ux_users')).toMatch(/WHERE gone = 0$/u);
  });

  describe('keeps what only the CREATE text says (V17.4)', () => {
    beforeAll(async () => {
      for (const sql of [
        'CREATE TABLE owners (id INTEGER PRIMARY KEY, code TEXT UNIQUE)',
        `CREATE TABLE pets (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           name TEXT COLLATE NOCASE UNIQUE,
           born TEXT DEFAULT (datetime('now')),
           owner INTEGER REFERENCES owners (id) DEFERRABLE INITIALLY DEFERRED,
           code TEXT REFERENCES owners (code) ON DELETE CASCADE,
           tag TEXT,
           UNIQUE (tag COLLATE NOCASE)
         )`,
        'CREATE INDEX pets_born ON pets (born DESC, name)',
        "INSERT INTO pets (id, name, tag) VALUES (1, 'Rex', 'a'), (90, 'Tom', 'b')",
        'DELETE FROM pets WHERE id = 90',
        'CREATE TABLE seats (hall TEXT, place INTEGER, note TEXT, PRIMARY KEY (place, hall))',
      ]) {
        await runAll(session, sql);
      }
      await alter('pets', (design) => ({
        ...design,
        columns: design.columns.map((c) => (c.name === 'code' ? { ...c, type: 'varchar' } : c)),
      }));
      await alter('seats', (design) => ({
        ...design,
        columns: design.columns.map((c) => (c.name === 'note' ? { ...c, type: 'blob' } : c)),
      }));
    });

    it('collations, of columns and of a UNIQUE constraint', async () => {
      expect(firstColumn(await runAll(session, "SELECT id FROM pets WHERE name = 'REX'"))).toEqual([
        1,
      ]);
      await expect(runAll(session, "INSERT INTO pets (name) VALUES ('rEx')")).rejects.toThrow();
      await expect(runAll(session, "INSERT INTO pets (tag) VALUES ('A')")).rejects.toThrow();
    });

    it('the direction of an index', async () => {
      const rows = await runAll(
        session,
        'SELECT "desc" FROM pragma_index_xinfo(\'pets_born\') WHERE "key" = 1',
      );
      expect(firstColumn(rows)).toEqual([1, 0]);
    });

    it('a default that is an expression', async () => {
      await runAll(session, 'INSERT INTO pets (id) VALUES (5)');
      const [born] = firstColumn(await runAll(session, 'SELECT born FROM pets WHERE id = 5'));
      expect(born).toMatch(/^\d{4}-\d{2}-\d{2} /u);
    });

    it('the numbers AUTOINCREMENT has given out', async () => {
      await runAll(session, "INSERT INTO pets (name) VALUES ('Next')");
      const [id] = firstColumn(await runAll(session, "SELECT id FROM pets WHERE name = 'Next'"));
      expect(id).toBe(91);
    });

    it('a foreign key that waits for COMMIT, and only that one', async () => {
      expect(await createText('pets')).toMatch(
        /\("owner"\) REFERENCES "owners" \("id"\) DEFERRABLE INITIALLY DEFERRED/u,
      );
      await runAll(session, 'BEGIN');
      await runAll(session, "INSERT INTO pets (name, owner) VALUES ('Early', 7)");
      await runAll(session, 'INSERT INTO owners (id) VALUES (7)');
      await runAll(session, 'COMMIT');
      await expect(runAll(session, "INSERT INTO pets (code) VALUES ('none')")).rejects.toThrow();
    });

    it('the order of the primary key', async () => {
      expect((await session.metadata.describeTable({ name: 'seats' })).primaryKey).toEqual([
        'place',
        'hall',
      ]);
    });

    it('foreign keys switched on afterwards', async () => {
      expect(firstColumn(await runAll(session, 'PRAGMA foreign_keys'))).toEqual([1]);
    });

    it('the same after a change of a check, which rebuilds the table too', async () => {
      const structure = await session.metadata.describeTable({ name: 'pets' });
      const plan = driver.dialect.ddl.changeCheck?.({ name: 'pets' }, structure, {
        action: 'add',
        name: 'named',
        expression: "name <> ''",
      });
      await runAll(session, "INSERT INTO pets (id, name) VALUES (200, 'Last')");
      await runAll(session, 'DELETE FROM pets WHERE id = 200');
      for (const statement of plan?.statements ?? []) {
        await runAll(session, statement);
      }
      await runAll(session, "INSERT INTO pets (name) VALUES ('Newest')");
      const [id] = firstColumn(await runAll(session, "SELECT id FROM pets WHERE name = 'Newest'"));
      expect(id).toBe(201);
      expect(firstColumn(await runAll(session, 'PRAGMA foreign_keys'))).toEqual([1]);
    });
  });

  it('lists a full-text table without the tables it keeps its data in (V17.4)', async () => {
    await runAll(session, 'CREATE VIRTUAL TABLE notes_fts USING fts5(body)');
    const names = (await session.metadata.listTables({})).map((table) => table.name);
    expect(names.filter((name) => name.startsWith('notes_fts'))).toEqual(['notes_fts']);
  });

  it('follows a renamed column into the conditions', async () => {
    await alter('products', (design) => ({
      ...design,
      columns: design.columns.map((c) =>
        c.name === 'price' ? { ...c, name: 'cost', type: 'numeric' } : c,
      ),
    }));
    const text = await createText('products');
    expect(text).toMatch(/CHECK \("?cost"? > 0\)/);
    expect(text).not.toMatch(/\bprice\b/);
    await expect(
      runAll(session, 'INSERT INTO products (id, cost, qty) VALUES (3, -1, 1)'),
    ).rejects.toThrow();
  });

  it('drops the checks of a dropped column and keeps the rest', async () => {
    const statements = await alter('products', (design) => ({
      ...design,
      columns: design.columns.filter((c) => c.name !== 'note'),
    }));
    expect(statements.join('\n')).toContain('-- CHECK note_ok is dropped with the column note');
    const text = await createText('products');
    expect(text).not.toMatch(/note/);
    expect(text).toMatch(/qty_ok/);
    expect(firstColumn(await runAll(session, 'SELECT count(*) FROM products'))).toEqual([1]);
  });

  it('keeps STRICT and WITHOUT ROWID', async () => {
    await alter('strict_t', (design) => ({
      ...design,
      columns: design.columns.map((c) =>
        c.name === 's' ? { ...c, nullable: false, defaultValue: "''" } : c,
      ),
    }));
    const strict = await createText('strict_t');
    expect(strict).toMatch(/STRICT\s*$/);
    expect(strict).toMatch(/n <> 13/);
    await expect(runAll(session, "INSERT INTO strict_t (id, n) VALUES (1, 'x')")).rejects.toThrow();

    await alter('rowless', (design) => ({
      ...design,
      columns: design.columns.map((c) =>
        c.name === 'v' ? { ...c, type: 'varchar', length: '9' } : c,
      ),
    }));
    expect(await createText('rowless')).toMatch(/WITHOUT ROWID\s*$/);
  });
});
