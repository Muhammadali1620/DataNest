import { describe, expect, it } from 'vitest';
import {
  carrySequence,
  readCreateText,
  sqliteDefault,
  wrapsWhole,
} from '../../../../src/drivers/sqlite/create-text';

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
