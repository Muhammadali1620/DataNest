import { describe, expect, it } from 'vitest';
import { sqliteDialect } from '../../../../src/drivers/sqlite/dialect';
import { designFromStructure } from '../../../../src/services/table-structure';
import {
  NO_BACKGROUND,
  type TableBackground,
  type TableDesign,
} from '../../../../src/shared/table-design';
import { added, column, ordersDesign, withColumn } from '../../../helpers/designs';
import { column as values, memorySqlite, type MemorySqlite } from '../../../helpers/sqlite-memory';

const table = { name: 'orders' };
const before = ordersDesign({
  columns: [
    column('id', { type: 'integer', primaryKey: true, nullable: false }),
    column('customer_id', { type: 'integer' }),
    column('note', { type: 'text' }),
  ],
});

function alter(after: TableDesign, background: TableBackground = NO_BACKGROUND) {
  return sqliteDialect.ddl.alterTable(table, before, after, background);
}

describe('sqlite alterTable in place', () => {
  it('does nothing for an unchanged table', () => {
    expect(alter(structuredClone(before)).statements).toEqual([]);
  });

  it('renames columns and the table, adds nullable columns and plain indexes', () => {
    const after: TableDesign = {
      ...withColumn(before, 'note', { name: 'remark' }),
      name: 'purchases',
      columns: [
        ...withColumn(before, 'note', { name: 'remark' }).columns,
        added('total', { type: 'real', defaultValue: '0', nullable: false }),
      ],
      indexes: [{ id: 'i2', name: 'ix_total', columns: ['new-total'], unique: false }],
    };
    expect(alter(after)).toEqual({
      statements: [
        'BEGIN',
        'DROP INDEX "ix_note"',
        'ALTER TABLE "orders" RENAME COLUMN "note" TO "remark"',
        'ALTER TABLE "orders" ADD COLUMN "total" real NOT NULL DEFAULT 0',
        'CREATE INDEX "ix_total" ON "orders" ("total")',
        'ALTER TABLE "orders" RENAME TO "purchases"',
        'COMMIT',
      ],
      notes: [],
      recovery: ['ROLLBACK'],
    });
  });

  it('names indexes of an attached database with the prefix', () => {
    const after = { ...before, indexes: [] };
    const plan = sqliteDialect.ddl.alterTable(
      { database: 'aux', name: 'orders' },
      before,
      after,
      NO_BACKGROUND,
    );
    expect(plan.statements).toContain('DROP INDEX "aux"."ix_note"');
  });
});

describe('sqlite alterTable by rebuild', () => {
  const rebuilds = (after: TableDesign) => alter(after).notes.includes('rebuild');

  it('rebuilds for what ALTER TABLE cannot do in place', () => {
    expect(rebuilds(withColumn(before, 'note', { type: 'blob' }))).toBe(true);
    expect(rebuilds(withColumn(before, 'note', { nullable: false }))).toBe(true);
    expect(rebuilds(withColumn(before, 'note', { defaultValue: "''" }))).toBe(true);
    expect(rebuilds({ ...before, columns: before.columns.slice(0, 2) })).toBe(true);
    expect(rebuilds({ ...before, columns: [...before.columns].reverse() })).toBe(true);
    expect(rebuilds({ ...before, foreignKeys: [] })).toBe(true);
    expect(rebuilds(withColumn(before, 'customer_id', { primaryKey: true }))).toBe(true);
  });

  it('rebuilds to add a column ADD COLUMN cannot take', () => {
    const add = (column: ReturnType<typeof added>) => ({
      ...before,
      columns: [...before.columns, column],
    });
    expect(rebuilds(add(added('a', { nullable: false })))).toBe(true);
    expect(rebuilds(add(added('b', { defaultValue: 'CURRENT_TIMESTAMP' })))).toBe(true);
    expect(rebuilds(add(added('c', { primaryKey: true })))).toBe(true);
    expect(rebuilds(add(added('d', { nullable: false, defaultValue: 'NULL' })))).toBe(true);
    expect(rebuilds(add(added('e', { defaultValue: "'it''s'" })))).toBe(false);
    expect(rebuilds(add(added('f', { defaultValue: '-1.5' })))).toBe(false);
  });

  it('rebuilds to drop an automatic index', () => {
    const from = {
      ...before,
      indexes: [
        {
          id: 'i9',
          original: 'sqlite_autoindex_orders_1',
          name: 'sqlite_autoindex_orders_1',
          columns: ['note'],
          unique: true,
        },
      ],
    };
    const plan = sqliteDialect.ddl.alterTable(table, from, { ...from, indexes: [] }, NO_BACKGROUND);
    expect(plan.notes).toEqual(['rebuild']);
  });

  it('copies the rows into a new table, swaps it in, and recreates what was lost', () => {
    const after: TableDesign = {
      ...withColumn(before, 'note', { name: 'remark', type: 'varchar', length: '100' }),
      name: 'purchases',
      columns: [
        ...withColumn(before, 'note', {
          name: 'remark',
          type: 'varchar',
          length: '100',
        }).columns.filter((c) => c.name !== 'customer_id'),
        added('total', { type: 'real' }),
      ],
      foreignKeys: [],
    };
    const plan = alter(after, {
      ...NO_BACKGROUND,
      rebuildSql: ['CREATE TRIGGER t AFTER INSERT ON orders BEGIN SELECT note; END'],
    });
    expect(plan.statements).toEqual([
      'PRAGMA foreign_keys = OFF',
      'BEGIN',
      'PRAGMA legacy_alter_table = ON',
      'CREATE TABLE "purchases__datanest_rebuild" (\n  "id" integer NOT NULL,\n  "note" varchar(100),\n  "total" real,\n  PRIMARY KEY ("id")\n)',
      'INSERT INTO "purchases__datanest_rebuild" ("id", "note") SELECT "id", "note" FROM "orders"',
      'DROP TABLE "orders"',
      'ALTER TABLE "purchases__datanest_rebuild" RENAME TO "orders"',
      'PRAGMA legacy_alter_table = OFF',
      'CREATE INDEX "ix_note" ON "orders" ("note")',
      'CREATE TRIGGER t AFTER INSERT ON orders BEGIN SELECT note; END',
      // Renamed in place last, so SQLite carries the name into the trigger and the views.
      'ALTER TABLE "orders" RENAME COLUMN "note" TO "remark"',
      'ALTER TABLE "orders" RENAME TO "purchases"',
      'COMMIT',
      'PRAGMA foreign_keys = ON',
    ]);
    expect(plan.recovery).toEqual([
      'ROLLBACK',
      'PRAGMA legacy_alter_table = OFF',
      'PRAGMA foreign_keys = ON',
    ]);
  });

  it('refuses to rebuild a table with computed columns', () => {
    expect(() =>
      alter(withColumn(before, 'note', { type: 'blob' }), {
        ...NO_BACKGROUND,
        generatedColumns: ['twice'],
      }),
    ).toThrow(expect.objectContaining({ code: 'unsupported' }));
    // A change that needs no rebuild still works.
    expect(
      alter(withColumn(before, 'note', { name: 'x' }), {
        ...NO_BACKGROUND,
        generatedColumns: ['twice'],
      }).notes,
    ).toEqual([]);
  });
});

describe('sqlite rebuild keeps what the design does not describe', () => {
  const checks = [
    { name: 'unnamed_check_1', expression: '(customer_id > 0)' },
    { name: 'note_short', expression: "(length(note) < 100 AND note <> 'a)b')" },
  ];
  const background: TableBackground = {
    ...NO_BACKGROUND,
    checks,
    tableOptions: 'STRICT',
  };
  const create = (plan: { statements: readonly string[] }) =>
    plan.statements.find((s) => s.includes('CREATE TABLE')) ?? '';

  it('writes the checks and the table options into the new table', () => {
    const plan = alter(withColumn(before, 'note', { type: 'blob' }), background);
    expect(create(plan)).toBe(
      'CREATE TABLE "orders__datanest_rebuild" (\n  "id" integer NOT NULL,\n  "customer_id" integer,\n  "note" blob,\n  PRIMARY KEY ("id"),\n' +
        '  CONSTRAINT "fk_customer" FOREIGN KEY ("customer_id") REFERENCES "customers" ("id"),\n' +
        '  CHECK (customer_id > 0),\n  CONSTRAINT "note_short" CHECK (length(note) < 100 AND note <> \'a)b\')\n) STRICT',
    );
  });

  it('writes the condition with the old name of a column, which is renamed afterwards', () => {
    const rebuilt = alter(withColumn(before, 'note', { name: 'remark', type: 'blob' }), {
      ...NO_BACKGROUND,
      checks: [{ name: 'c', expression: '(note <> \'note\' AND length("note") > 0)' }],
    });
    expect(create(rebuilt)).toContain(
      `CONSTRAINT "c" CHECK (note <> 'note' AND length("note") > 0)`,
    );
    expect(rebuilt.statements).toContain('ALTER TABLE "orders" RENAME COLUMN "note" TO "remark"');
  });

  it('leaves out a check that reads a dropped column and says so', () => {
    const plan = alter({ ...before, columns: before.columns.slice(0, 2) }, background);
    const text = create(plan);
    expect(
      text.startsWith('-- CHECK note_short is dropped with the column note\nCREATE TABLE'),
    ).toBe(true);
    expect(text).toContain('CHECK (customer_id > 0)');
    expect(text).not.toContain('note_short" CHECK');
  });

  it('adds no comment and no options when there is nothing to carry', () => {
    const text = create(alter(withColumn(before, 'note', { type: 'blob' })));
    expect(text.startsWith('CREATE TABLE')).toBe(true);
    expect(text.endsWith('\n)')).toBe(true);
  });
});

describe('sqlite rebuild on a real database', () => {
  /** Loads the table as the designer does, edits it and runs the plan. */
  async function rebuild(
    { db, metadata }: MemorySqlite,
    name: string,
    edit: (design: TableDesign) => TableDesign,
  ): Promise<void> {
    const structure = await metadata.describeTable({ name });
    const { design, background } = designFromStructure({ name }, structure);
    const plan = sqliteDialect.ddl.alterTable({ name }, design, edit(design), background);
    expect(plan.notes).toEqual(['rebuild']);
    try {
      for (const statement of plan.statements) {
        db.exec(statement);
      }
    } catch (error) {
      for (const statement of plan.recovery) {
        db.exec(statement);
      }
      throw error;
    }
  }

  const sqlOf = ({ db }: MemorySqlite, name: string): unknown =>
    values(db, `SELECT sql FROM sqlite_master WHERE name = '${name}'`)[0];

  const USERS = `CREATE TABLE users (
      id INTEGER PRIMARY KEY, name TEXT, age INTEGER, deleted INTEGER DEFAULT 0,
      CONSTRAINT name_ok CHECK (name <> 'name')
    );
    CREATE TABLE audit (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TRIGGER tr AFTER INSERT ON users BEGIN INSERT INTO audit (name) VALUES (NEW.name); END;
    CREATE VIEW adults AS SELECT name FROM users WHERE age >= 18;
    CREATE UNIQUE INDEX ux ON users (name) WHERE deleted = 0;
    INSERT INTO users VALUES (1, 'Ann', 30, 0)`;

  it('keeps the condition of a partial index', async () => {
    const memory = memorySqlite(USERS);
    await rebuild(memory, 'users', (design) => withColumn(design, 'age', { type: 'text' }));
    expect(sqlOf(memory, 'ux')).toBe('CREATE UNIQUE INDEX ux ON users (name) WHERE deleted = 0');
    memory.db.exec("INSERT INTO users VALUES (2, 'Ann', 31, 1)");
    expect(() => {
      memory.db.exec("INSERT INTO users VALUES (3, 'Ann', 32, 0)");
    }).toThrow(/UNIQUE/u);
  });

  it('renames a column of this table only, not one of the same name in a trigger', async () => {
    const memory = memorySqlite(USERS);
    await rebuild(memory, 'users', (design) =>
      withColumn(withColumn(design, 'age', { type: 'text' }), 'name', { name: 'title' }),
    );
    memory.db.exec("INSERT INTO users (title, age) VALUES ('Bob', 40)");
    expect(values(memory.db, 'SELECT name FROM audit ORDER BY id')).toEqual(['Ann', 'Bob']);
    // The view, the index and the check follow the column too; the string does not.
    expect(values(memory.db, 'SELECT * FROM adults')).toEqual(['Ann', 'Bob']);
    expect(String(sqlOf(memory, 'ux'))).toMatch(/\("title"\) WHERE deleted = 0$/u);
    expect(() => {
      memory.db.exec("INSERT INTO users (title) VALUES ('name')");
    }).toThrow(/name_ok/u);
  });

  it('gives a new column the name a renamed one gave up', async () => {
    const memory = memorySqlite(USERS);
    await rebuild(memory, 'users', (design) => {
      const renamed = withColumn(design, 'name', { name: 'title' });
      return {
        ...renamed,
        columns: [...renamed.columns, added('Name', { type: 'text', defaultValue: "'x' || 'y'" })],
        indexes: [{ id: 'i', name: 'ix_new', columns: ['new-Name'], unique: false }],
      };
    });
    expect(values(memory.db, "SELECT name FROM pragma_table_info('users')")).toEqual([
      'id',
      'title',
      'age',
      'deleted',
      'Name',
    ]);
    expect(values(memory.db, 'SELECT "Name" FROM users')).toEqual(['xy']);
    expect(values(memory.db, "SELECT name FROM pragma_index_info('ix_new')")).toEqual(['Name']);
    memory.db.exec("INSERT INTO users (title) VALUES ('Bob')");
    expect(values(memory.db, 'SELECT name FROM audit WHERE id = 2')).toEqual(['Bob']);
  });

  it.each(['id', 'uid'])(
    'keeps a key into the table itself when the key column is renamed (written as %s)',
    async (target) => {
      const memory = memorySqlite(`
        CREATE TABLE tree (id INTEGER PRIMARY KEY, parent INTEGER REFERENCES tree (id), n TEXT);
        INSERT INTO tree VALUES (1, NULL, 'a'), (2, 1, 'b')`);
      await rebuild(memory, 'tree', (design) => ({
        ...withColumn(withColumn(design, 'id', { name: 'uid' }), 'n', { type: 'blob' }),
        foreignKeys: design.foreignKeys.map((key) => ({ ...key, targetColumns: [target] })),
      }));
      expect(values(memory.db, 'SELECT "to" FROM pragma_foreign_key_list(\'tree\')')).toEqual([
        'uid',
      ]);
      expect(values(memory.db, 'PRAGMA foreign_key_check')).toEqual([]);
      expect(() => {
        memory.db.exec("INSERT INTO tree VALUES (3, 99, 'c')");
      }).toThrow(/FOREIGN KEY/u);
    },
  );

  it('puts everything back when a view needs a column that is dropped with the rename', async () => {
    const memory = memorySqlite(USERS);
    await expect(
      rebuild(memory, 'users', (design) => {
        const renamed = withColumn(design, 'name', { name: 'title' });
        return { ...renamed, columns: renamed.columns.filter((c) => c.name !== 'age') };
      }),
    ).rejects.toThrow(/adults/u);
    expect(values(memory.db, 'SELECT name FROM users')).toEqual(['Ann']);
    expect(values(memory.db, 'SELECT * FROM adults')).toEqual(['Ann']);
  });
});
