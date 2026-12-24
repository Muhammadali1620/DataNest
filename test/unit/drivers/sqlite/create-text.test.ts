import { describe, expect, it } from 'vitest';
import {
  carrySequence,
  indexCondition,
  readCreateText,
  sqliteDefault,
  wrapsWhole,
} from '../../../../src/drivers/sqlite/create-text';

describe('indexCondition', () => {
  it('reads the condition of a partial index as it is written', () => {
    expect(indexCondition('CREATE UNIQUE INDEX ux ON users(email) WHERE deleted = 0')).toBe(
      'deleted = 0',
    );
    expect(
      indexCondition(
        "CREATE INDEX [where] ON t (lower(a), b DESC) -- WHERE no\n  where (a <> 'WHERE x') AND b IN (1, 2) ;\n",
      ),
    ).toBe("(a <> 'WHERE x') AND b IN (1, 2)");
  });

  it('finds none in an index over every row', () => {
    for (const sql of ['CREATE INDEX i ON t (a)', 'CREATE INDEX "WHERE" ON t (a, (b))', '']) {
      expect(indexCondition(sql)).toBeUndefined();
    }
    expect(indexCondition('CREATE INDEX i ON t (a) WHERE ')).toBeUndefined();
  });
});

describe('readCreateText (V17.4)', () => {
  it('reads collations by column, whatever the quotes', () => {
    const { collations } = readCreateText(`CREATE TABLE IF NOT EXISTS main."t" (
      id INTEGER PRIMARY KEY, -- COLLATE no
      "Full Name" TEXT NOT NULL COLLATE NOCASE CHECK (a COLLATE BINARY <> ''),
      [tag] TEXT collate "rtrim",
      \`note\` TEXT DEFAULT 'COLLATE NOCASE',
      UNIQUE (note COLLATE NOCASE)
    )`);
    expect([...collations]).toEqual([
      ['full name', 'NOCASE'],
      ['tag', 'rtrim'],
    ]);
  });

  it('tells the foreign keys that wait for COMMIT, in the order written', () => {
    const { deferredKeys } = readCreateText(`CREATE TABLE t (
      a INT REFERENCES x DEFERRABLE INITIALLY DEFERRED,
      b INT REFERENCES x (id) ON DELETE CASCADE,
      c INT REFERENCES x NOT DEFERRABLE INITIALLY DEFERRED,
      d INT REFERENCES x DEFERRABLE INITIALLY IMMEDIATE,
      CONSTRAINT k FOREIGN KEY (a, b) REFERENCES y (a, b) ON UPDATE SET NULL DEFERRABLE INITIALLY DEFERRED
    ) STRICT`);
    expect(deferredKeys).toEqual([true, false, false, false, true]);
  });

  it('finds nothing in a text without a column list', () => {
    for (const sql of ['', 'CREATE TABLE t', 'CREATE TABLE t (']) {
      expect(readCreateText(sql)).toEqual({ collations: new Map(), deferredKeys: [] });
    }
  });
});

describe('sqliteDefault', () => {
  it('leaves literals, keywords and parentheses as they are', () => {
    for (const text of [
      '1',
      '-1.5e3',
      '.5',
      '0xFF',
      "'it''s'",
      "x'00'",
      'NULL',
      'CURRENT_TIMESTAMP',
      '"abc"',
      "(datetime('now'))",
    ]) {
      expect(sqliteDefault(` ${text} `)).toBe(text);
    }
  });

  it('puts an expression in parentheses', () => {
    expect(sqliteDefault("datetime('now')")).toBe("(datetime('now'))");
    expect(sqliteDefault('(1) + (2)')).toBe('((1) + (2))');
    expect(sqliteDefault("'a' || 'b'")).toBe("('a' || 'b')");
  });
});

describe('wrapsWhole', () => {
  it('is false for text without or with an open parenthesis', () => {
    expect(wrapsWhole('a')).toBe(false);
    expect(wrapsWhole('(a')).toBe(false);
    expect(wrapsWhole('(a)')).toBe(true);
  });
});

describe('carrySequence', () => {
  it('names the counters of the attached file and escapes the names', () => {
    expect(carrySequence("o'k", 'copy')[1]).toBe(
      `INSERT INTO "sqlite_sequence" (name, seq) SELECT 'copy', seq FROM "sqlite_sequence" WHERE name = 'o''k'`,
    );
    expect(carrySequence('a', 'b', 'aux')[0]).toBe(
      `DELETE FROM "aux"."sqlite_sequence" WHERE name = 'b'`,
    );
  });
});
