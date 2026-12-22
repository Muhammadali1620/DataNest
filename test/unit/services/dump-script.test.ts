import { describe, expect, it } from 'vitest';
import {
  calledNames,
  commentLine,
  INSERT_CHARS,
  INSERT_ROWS,
  mentionedNames,
  orderPieces,
  orderViews,
  RowBatcher,
  insertStatement,
  scriptStatement,
} from '../../../src/services/dump-script';
import { splitStatements } from '../../../src/core/sql/split';

describe('scriptStatement: SQL Server (V6.2)', () => {
  it('puts every statement in a batch of its own', () => {
    expect(scriptStatement('  INSERT INTO [t] VALUES (1)  ', 'mssql')).toBe(
      'INSERT INTO [t] VALUES (1)\nGO\n',
    );
    expect(scriptStatement('CREATE VIEW v AS SELECT 1;', 'mssql')).toBe(
      'CREATE VIEW v AS SELECT 1;\nGO\n',
    );
  });

  it('reads bracketed names when ordering views', () => {
    expect(mentionedNames('SELECT * FROM [dbo].[Order]]s]', 'mssql')).toEqual(
      new Set(['select', 'from', 'dbo', 'order]s']),
    );
  });
});

describe('scriptStatement: Oracle (V6.4)', () => {
  it('ends every statement with a `/` line, as SQL*Plus runs it', () => {
    expect(scriptStatement('  INSERT INTO "T" VALUES (1)  ', 'oracle')).toBe(
      'INSERT INTO "T" VALUES (1)\n/\n',
    );
  });

  it('keeps the semicolon that PL/SQL needs and splits back into the same statements', () => {
    const body = 'CREATE OR REPLACE PROCEDURE p IS\nBEGIN\n  NULL;\nEND;';
    const script = [
      scriptStatement('CREATE TABLE "T" ("A" NUMBER)', 'oracle'),
      scriptStatement(body, 'oracle'),
      scriptStatement('INSERT INTO "T" VALUES (q\'[a;b]\')', 'oracle'),
    ].join('');
    expect(script).toBe(
      `CREATE TABLE "T" ("A" NUMBER)\n/\n${body}\n/\nINSERT INTO "T" VALUES (q'[a;b]')\n/\n`,
    );
    expect(splitStatements(script, 'oracle').map((statement) => statement.text)).toEqual([
      'CREATE TABLE "T" ("A" NUMBER)',
      body,
      'INSERT INTO "T" VALUES (q\'[a;b]\')',
    ]);
  });
});

describe('scriptStatement', () => {
  it('ends a statement with a semicolon and a line break', () => {
    expect(scriptStatement('  SELECT 1  ', 'postgres')).toBe('SELECT 1;\n');
  });

  it('wraps a MySQL body that holds semicolons in DELIMITER lines', () => {
    const body = 'CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END';
    const text = scriptStatement(body, 'mysql');
    expect(text).toBe(`DELIMITER //\n${body}//\nDELIMITER ;\n`);
    expect(splitStatements(text, 'mysql').map((statement) => statement.text)).toEqual([body]);
  });

  it('needs no DELIMITER for a single MySQL statement or other dialects', () => {
    expect(scriptStatement("SELECT ';'", 'mysql')).toBe("SELECT ';';\n");
    expect(scriptStatement('CREATE FUNCTION f() AS $$ SELECT 1; $$', 'postgres')).toBe(
      'CREATE FUNCTION f() AS $$ SELECT 1; $$;\n',
    );
  });
});

describe('commentLine', () => {
  it('keeps the comment on one line', () => {
    expect(commentLine('Table a\nDROP TABLE b')).toBe('-- Table a DROP TABLE b\n');
  });
});

describe('mentionedNames', () => {
  it('collects words and quoted names, but not strings or comments', () => {
    const names = mentionedNames(
      'SELECT a FROM "Orders" o JOIN `x``y` -- other\nWHERE b = \'items\'',
      undefined,
    );
    expect(names.has('orders')).toBe(true);
    expect(names.has('x`y')).toBe(true);
    expect(names.has('items')).toBe(false);
    expect(names.has('other')).toBe(false);
  });
});

describe('orderViews', () => {
  const view = (name: string, sql: string) => ({ name, sql });

  it('puts a view after the views it uses', () => {
    const views = [
      view('c', 'SELECT * FROM b'),
      view('b', 'SELECT * FROM a'),
      view('a', 'SELECT * FROM t'),
      view('d', 'SELECT 1'),
    ];
    expect(orderViews(views, 'postgres').map((v) => v.name)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('matches quoted and differently cased names', () => {
    const views = [view('Top', 'SELECT * FROM "Base"'), view('Base', 'SELECT 1')];
    expect(orderViews(views, 'postgres').map((v) => v.name)).toEqual(['Base', 'Top']);
  });

  it('keeps the given order for a cycle and for unrelated views', () => {
    const views = [view('x', 'SELECT * FROM y'), view('y', 'SELECT * FROM x'), view('z', '1')];
    expect(orderViews(views, 'mysql').map((v) => v.name)).toEqual(['y', 'x', 'z']);
    expect(orderViews([], 'mysql')).toEqual([]);
  });

  it('ignores a view that mentions its own name', () => {
    expect(orderViews([view('v', 'SELECT v FROM t')], 'sqlite').map((v) => v.name)).toEqual(['v']);
  });
});

describe('calledNames (V17.4)', () => {
  it('collects the names an opening parenthesis follows', () => {
    expect(
      calledNames('CHECK ([dbo].[Is Ok] ([a]) = 1 AND f /* x */ (2) > total) -- g(1)', 'mssql'),
    ).toEqual(new Set(['check', 'is ok', 'f']));
    expect(calledNames('x', undefined)).toEqual(new Set());
  });
});

describe('orderPieces (V17.4)', () => {
  const routine = (name: string, ...statements: string[]) => ({
    kind: 'routine' as const,
    name,
    statements,
  });
  const view = (name: string, sql: string) => ({
    kind: 'view' as const,
    name,
    statements: [`CREATE VIEW ${name} AS ${sql}`],
  });
  const names = (order: ReturnType<typeof orderPieces>) => ({
    early: order.early.map((piece) => piece.name),
    late: order.late.map((piece) => piece.name),
  });
  const orders = { name: 'orders', statements: ['CREATE TABLE orders (total int)'] };

  it('puts a routine that names no table before the tables, one that does after', () => {
    const pieces = [
      routine('uses_table', 'CREATE FUNCTION uses_table(o orders) RETURNS int AS $$ x $$'),
      routine('in_text', 'CREATE FUNCTION in_text() RETURNS int AS $$ SELECT 1 FROM orders $$'),
      routine('through', 'CREATE FUNCTION through() BEGIN ATOMIC SELECT uses_table(NULL); END'),
    ];
    expect(names(orderPieces(pieces, [orders], 'postgres'))).toEqual({
      early: ['in_text'],
      late: ['uses_table', 'through'],
    });
  });

  it('puts what a table calls first, with what that calls in turn', () => {
    const pieces = [
      routine('a_check', 'CREATE FUNCTION a_check(@x int) AS BEGIN RETURN dbo.z_part(@x) END'),
      routine(
        'z_part',
        'CREATE FUNCTION z_part(@x int) AS BEGIN RETURN (SELECT 1 FROM orders) END',
      ),
      routine('other', 'CREATE FUNCTION other() AS BEGIN RETURN (SELECT 1 FROM orders) END'),
    ];
    const table = {
      name: 'orders',
      statements: ['CREATE TABLE orders (n int CHECK (dbo.a_check(n) = 1))'],
    };
    expect(names(orderPieces(pieces, [table], 'mssql'))).toEqual({
      early: ['z_part', 'a_check'],
      late: ['other'],
    });
  });

  it('puts views and routines among each other by what they need', () => {
    const pieces = [
      routine('count_b', 'CREATE FUNCTION count_b() RETURNS TABLE AS RETURN SELECT * FROM b'),
      view('a', 'SELECT * FROM count_b()'),
      view('b', 'SELECT label(id) FROM orders'),
      routine('label', 'CREATE FUNCTION label(@id int) AS BEGIN RETURN (SELECT 1 FROM orders) END'),
    ];
    expect(names(orderPieces(pieces, [orders], 'mssql'))).toEqual({
      early: [],
      late: ['label', 'b', 'count_b', 'a'],
    });
  });

  it('does not take a column named like a routine for a call, except in Oracle', () => {
    const pieces = [
      view('v', 'SELECT today FROM orders'),
      routine('today', 'CREATE FUNCTION today RETURN DATE IS BEGIN SELECT 1 FROM orders; END'),
    ];
    expect(names(orderPieces(pieces, [orders], 'mssql')).late).toEqual(['v', 'today']);
    expect(names(orderPieces(pieces, [orders], 'oracle')).late).toEqual(['today', 'v']);
  });

  it('keeps every overload and every member of a circle, once', () => {
    const pieces = [
      routine('f', 'CREATE FUNCTION f(a orders) BEGIN ATOMIC SELECT g(1); END'),
      routine('f', 'CREATE FUNCTION f(a orders, b int) RETURNS int'),
      routine('g', 'CREATE FUNCTION g(a int) BEGIN ATOMIC SELECT f(NULL); END'),
    ];
    const order = names(orderPieces(pieces, [orders], 'postgres'));
    expect(order.early).toEqual([]);
    expect([...order.late].sort()).toEqual(['f', 'f', 'g']);
    expect(orderPieces([], [], 'postgres')).toEqual({ early: [], late: [] });
  });
});

describe('RowBatcher', () => {
  it('hands out a group every INSERT_ROWS rows', () => {
    const batcher = new RowBatcher();
    const groups: string[][] = [];
    for (let i = 0; i < INSERT_ROWS * 2 + 5; i += 1) {
      const group = batcher.add(`(${i})`);
      if (group !== undefined) {
        groups.push(group);
      }
    }
    expect(groups.map((group) => group.length)).toEqual([INSERT_ROWS, INSERT_ROWS]);
    expect(batcher.take()).toHaveLength(5);
    expect(batcher.take()).toEqual([]);
  });

  it('closes a group early once it holds many characters', () => {
    const batcher = new RowBatcher();
    const big = `('${'x'.repeat(INSERT_CHARS / 2)}')`;
    expect(batcher.add(big)).toBeUndefined();
    expect(batcher.add(big)).toHaveLength(2);
  });
});

describe('insertStatement (V6.4)', () => {
  it('ends an INSERT with a semicolon, and an Oracle one, which may be a block, with /', () => {
    expect(insertStatement('INSERT INTO t VALUES (1) ', 'mysql')).toBe(
      'INSERT INTO t VALUES (1);\n',
    );
    expect(insertStatement('INSERT INTO t VALUES (1)', 'mssql')).toBe(
      'INSERT INTO t VALUES (1);\n',
    );
    expect(insertStatement('BEGIN\n  INSERT INTO t VALUES (1);\nEND;', 'oracle')).toBe(
      'BEGIN\n  INSERT INTO t VALUES (1);\nEND;\n/\n',
    );
  });

  it('writes Oracle blocks that the splitter reads back one by one', () => {
    const block = 'BEGIN\n  INSERT INTO t VALUES (1);\n  INSERT INTO t VALUES (2);\nEND;';
    const script =
      insertStatement(block, 'oracle') + insertStatement('INSERT INTO t VALUES (3)', 'oracle');
    expect(splitStatements(script, 'oracle').map((statement) => statement.text)).toEqual([
      block,
      'INSERT INTO t VALUES (3)',
    ]);
  });
});
