import { describe, expect, it } from 'vitest';
import { tidyWhere, type WhereNames } from '../../../../src/core/sql/where-text';

const COLUMNS = ['id', 'file_id', 'deletedAt', 'status', 'date', 'text', 'order', 'my col', 'data'];

function names(columns: readonly string[] = COLUMNS): WhereNames {
  return {
    columns,
    quote: (name) => `"${name.replaceAll('"', '""')}"`,
    literal: (text) => `'${text.replaceAll("'", "''")}'`,
  };
}

const pg = (text: string, columns?: readonly string[]): string =>
  tidyWhere(text, 'postgres', names(columns));

describe('tidyWhere', () => {
  it('drops a leading WHERE or AND and the semicolons at the end', () => {
    expect(pg('where id = 1;')).toBe('"id" = 1');
    expect(pg('  WHERE  id = 1 ; ; ')).toBe('"id" = 1');
    expect(pg('and id = 1')).toBe('"id" = 1');
    expect(pg('id = 1; -- done')).toBe('"id" = 1');
    expect(pg(' ; ')).toBe('');
    expect(pg('where')).toBe('');
    expect(pg('')).toBe('');
  });

  it('leaves a semicolon inside for the check that refuses it', () => {
    expect(pg('id = 1; DROP TABLE x')).toBe('"id" = 1; DROP TABLE x');
    expect(pg("status = ';'")).toBe(`"status" = ';'`);
  });

  it('finds a column in any case and quotes it', () => {
    expect(pg('deletedAt = 0')).toBe('"deletedAt" = 0');
    expect(pg('DELETEDAT = 0 and ID > 5')).toBe('"deletedAt" = 0 and "id" > 5');
    expect(pg('"deletedat" = 0')).toBe('"deletedAt" = 0');
    expect(pg('files.deletedat = 0')).toBe('files."deletedAt" = 0');
    expect(pg("lower(STATUS) = 'new'")).toBe(`lower("status") = 'new'`);
  });

  it('does not choose between columns that differ only in case', () => {
    expect(pg('NAME = 1', ['name', 'Name'])).toBe('NAME = 1');
    expect(pg('Name = 1', ['name', 'Name'])).toBe('"Name" = 1');
  });

  it('quotes a column named like a keyword only where a name stands', () => {
    expect(pg('order = 1')).toBe('"order" = 1');
    expect(pg('end = 1 or (from is null)', ['end', 'from'])).toBe('"end" = 1 or ("from" is null)');
    expect(pg('case when id = 1 then 2 else 3 end = 3', ['id', 'end'])).toBe(
      'case when "id" = 1 then 2 else 3 end = 3',
    );
    expect(pg('id in (1) and not id like 2', ['id', 'in', 'like', 'not', 'and'])).toBe(
      '"id" in (1) and not "id" like 2',
    );
  });

  it('puts the quotes a one-word value lacks', () => {
    expect(pg('status = new')).toBe(`"status" = 'new'`);
    expect(pg('status != Открыт')).toBe(`"status" != 'Открыт'`);
    expect(pg('status in (new, old, 3)')).toBe(`"status" in ('new', 'old', 3)`);
    expect(pg('status like abc')).toBe(`"status" like 'abc'`);
    expect(pg('status between a and b and id = 1')).toBe(
      `"status" between 'a' and 'b' and "id" = 1`,
    );
  });

  it('keeps words that are values of their own, functions and columns', () => {
    for (const text of ['null', 'TRUE', 'current_date', 'now()', 'any(x)', "date '2026-01-01'"]) {
      expect(pg(`id = ${text}`)).toBe(`"id" = ${text}`);
    }
    expect(pg('id = file_id')).toBe('"id" = "file_id"');
    expect(pg('a = b', [])).toBe('a = b');
  });

  it('reads "text" as a value where no such column exists', () => {
    expect(pg('status = "new"')).toBe(`"status" = 'new'`);
    expect(pg('status in ("a", "b")')).toBe(`"status" in ('a', 'b')`);
    expect(pg('id = "file_id"')).toBe('"id" = "file_id"');
    expect(pg('"nope" = 1')).toBe('"nope" = 1');
    // In MySQL the double quotes are a text already.
    expect(tidyWhere('status = "new"', 'mysql', names())).toBe('"status" = "new"');
  });

  it('writes a bare date as text, but leaves arithmetic alone', () => {
    expect(pg('date > 2026-12-01')).toBe(`"date" > '2026-12-01'`);
    expect(pg('date between 2026-12-01 and 2026-12-31 10:30')).toBe(
      `"date" between '2026-12-01' and '2026-12-31 10:30'`,
    );
    expect(pg('id > 2026 - 12 - 01')).toBe('"id" > 2026 - 12 - 01');
    expect(pg('id > 5-1')).toBe('"id" > 5-1');
    expect(pg('id + 2026-12-01 > 0')).toBe('"id" + 2026-12-01 > 0');
  });

  it('passes the compared column to the literal', () => {
    const seen: (string | undefined)[] = [];
    tidyWhere('STATUS = new and id = x', 'cassandra', {
      ...names(),
      literal: (text, column) => {
        seen.push(column);
        return `<${text}>`;
      },
    });
    expect(seen).toEqual(['status', 'id']);
  });

  it('turns == into =, and leaves the other operators', () => {
    expect(pg('id == 1')).toBe('"id" = 1');
    expect(pg('id >= 1 and id <= 2 and id != 3 and id <> 4')).toBe(
      '"id" >= 1 and "id" <= 2 and "id" != 3 and "id" <> 4',
    );
  });

  it('does not take a type, a unit or a JSON key for a column', () => {
    expect(pg("id::text = 'a'")).toBe(`"id"::text = 'a'`);
    expect(pg("cast(id as text) = 'a'")).toBe(`cast("id" as text) = 'a'`);
    expect(pg("date '2026-01-01' < date")).toBe(`date '2026-01-01' < "date"`);
    expect(pg("data->>'status' = 'new'")).toBe(`"data"->>'status' = 'new'`);
    expect(pg('data->status is null', ['data'])).toBe('"data"->status is null');
    expect(pg('extract(date from id) = 1')).toBe('extract(date from "id") = 1');
  });

  it('reads backticks as a column name in every database', () => {
    expect(pg('`my col` = 1')).toBe('"my col" = 1');
    expect(pg('`other` = 1')).toBe('`other` = 1');
    expect(pg('`my col = 1')).toContain('`');
    expect(tidyWhere('`my col` = 1', 'mysql', names())).toBe('`my col` = 1');
  });

  it('leaves strings, comments and unclosed quotes as they are', () => {
    expect(pg("status = 'ID = STATUS'")).toBe(`"status" = 'ID = STATUS'`);
    expect(pg('id = 1 /* STATUS */')).toBe('"id" = 1 /* STATUS */');
    expect(pg("status = 'abc")).toBe(`"status" = 'abc`);
  });

  it('does not touch a condition with a query of its own, or another language', () => {
    const inner = 'ID in (select ID from other where STATUS = new)';
    expect(pg(`where ${inner};`)).toBe(inner);
    expect(tidyWhere('ID = new', 'neo4j', names())).toBe('ID = new');
    expect(tidyWhere('ID = new', 'loki', names())).toBe('ID = new');
  });
});
