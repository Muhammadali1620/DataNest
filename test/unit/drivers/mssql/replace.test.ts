import { describe, expect, it } from 'vitest';
import type { ObjectRef } from '../../../../src/core/model/objects';
import { mssqlReplaceObject } from '../../../../src/drivers/mssql/replace';

/** The statements between BEGIN and COMMIT. */
function steps(object: ObjectRef, text: string | readonly string[], original?: string): string[] {
  const plan = mssqlReplaceObject(
    object,
    typeof text === 'string' ? [text] : text,
    original === undefined ? [] : [original],
  );
  expect(plan.statements[0]).toBe('BEGIN TRANSACTION');
  expect(plan.statements.at(-1)).toBe('COMMIT TRANSACTION');
  return plan.statements.slice(1, -1);
}

const view: ObjectRef = { kind: 'view', schema: 'dbo', name: 'v' };
const procedure: ObjectRef = { kind: 'procedure', schema: 'dbo', name: 'p' };
const fn: ObjectRef = { kind: 'function', schema: 'dbo', name: 'f' };

describe('mssqlReplaceObject', () => {
  it('alters inside one transaction, rolled back on failure', () => {
    // A drop would take the permissions granted on the view, and its triggers, along.
    expect(mssqlReplaceObject(view, ['CREATE VIEW dbo.v AS SELECT 1 AS a'])).toEqual({
      check: [],
      statements: [
        'BEGIN TRANSACTION',
        'CREATE OR ALTER VIEW dbo.v AS SELECT 1 AS a',
        'COMMIT TRANSACTION',
      ],
      recovery: ['IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION'],
    });
  });

  it('keeps the comments in front of CREATE, and the rest of the text as written', () => {
    expect(
      steps(
        procedure,
        '-- who: CREATE PROCEDURE x\n/* why */\ncreate  proc [DBO].[P] @a int AS\n  SELECT 1;',
      ),
    ).toEqual([
      '-- who: CREATE PROCEDURE x\n/* why */\ncreate OR ALTER  proc [DBO].[P] @a int AS\n  SELECT 1;',
    ]);
  });

  it('names the schema of the object where the text leaves it out', () => {
    expect(steps({ ...view, schema: 'sales' }, 'CREATE VIEW v AS SELECT 1 AS a')).toEqual([
      'CREATE OR ALTER VIEW [sales].v AS SELECT 1 AS a',
    ]);
    expect(steps({ kind: 'view', name: 'v' }, 'CREATE VIEW v AS SELECT 1 AS a')).toEqual([
      'CREATE OR ALTER VIEW v AS SELECT 1 AS a',
    ]);
  });

  it('runs CREATE OR ALTER and ALTER as they are written', () => {
    for (const sql of [
      '  create or alter procedure p as select 1',
      'ALTER PROCEDURE dbo.p AS SELECT 1',
      'CREATE OR ALTER PROCEDURE dbo.other AS SELECT 1',
    ]) {
      expect(steps(procedure, sql)).toEqual([sql]);
    }
    const trigger: ObjectRef = { kind: 'trigger', schema: 's', name: 't', table: 'x' };
    const altered = 'ALTER TRIGGER s.t ON s.x AFTER INSERT AS SELECT 1';
    expect(steps(trigger, altered)).toEqual([altered]);
  });

  it('drops the old object when the text gives it another name or schema', () => {
    expect(steps(view, 'CREATE VIEW dbo.w AS SELECT 1 AS a')).toEqual([
      'DROP VIEW IF EXISTS [dbo].[v]',
      'CREATE VIEW dbo.w AS SELECT 1 AS a',
    ]);
    expect(steps(view, 'CREATE VIEW sales.v AS SELECT 1 AS a')[0]).toBe(
      'DROP VIEW IF EXISTS [dbo].[v]',
    );
  });

  it('makes a trigger anew: it has no permissions, and may move to another table', () => {
    const sql = 'CREATE TRIGGER s.t ON s.y AFTER INSERT AS SELECT 1';
    expect(steps({ kind: 'trigger', schema: 's', name: 't', table: 'x' }, sql)).toEqual([
      'DROP TRIGGER IF EXISTS [s].[t]',
      sql,
    ]);
  });

  it('alters only the statement that makes the object', () => {
    expect(steps(view, ['SET ANSI_NULLS ON', 'CREATE VIEW dbo.v AS SELECT 1 AS a'])).toEqual([
      'SET ANSI_NULLS ON',
      'CREATE OR ALTER VIEW dbo.v AS SELECT 1 AS a',
    ]);
  });

  it('drops first when it cannot tell what the text makes', () => {
    for (const sql of [
      '',
      'CREATE',
      'CREATE VIEW',
      'CREATE TABLE v (a int)',
      'SELECT 1',
      "CREATE VIEW 'v'",
    ]) {
      expect(steps(view, sql)).toEqual(['DROP VIEW IF EXISTS [dbo].[v]', sql]);
    }
    expect(steps({ kind: 'function', name: 'f' }, 'CREATE VIEW f AS SELECT 1 AS a')[0]).toBe(
      'DROP FUNCTION IF EXISTS [f]',
    );
  });

  describe('functions', () => {
    const scalar = 'CREATE FUNCTION dbo.f(@a int) RETURNS int AS BEGIN RETURN 1 END';
    const inline = 'CREATE FUNCTION dbo.f(@a int) RETURNS TABLE AS RETURN (SELECT 1 AS a)';
    const table = 'CREATE FUNCTION dbo.f(@a int) RETURNS @t TABLE (a int) AS BEGIN RETURN END';

    it.each([scalar, inline, table])('alters one of the same kind: %s', (sql) => {
      expect(steps(fn, sql, sql)).toEqual([sql.replace('CREATE', 'CREATE OR ALTER')]);
    });

    it.each([
      [scalar, inline],
      [inline, table],
      [table, scalar],
    ])('makes anew one of another kind, which the server does not alter', (before, after) => {
      expect(steps(fn, after, before)).toEqual(['DROP FUNCTION IF EXISTS [dbo].[f]', after]);
    });

    it('alters when the old text is not known', () => {
      expect(steps(fn, inline)).toEqual([inline.replace('CREATE', 'CREATE OR ALTER')]);
      expect(steps(fn, inline, 'garbage')).toEqual([inline.replace('CREATE', 'CREATE OR ALTER')]);
    });
  });

  it.each(['table', 'sequence', 'event'] as const)('refuses to replace a %s this way', (kind) => {
    expect(() => mssqlReplaceObject({ kind, name: 'x' }, ['x'])).toThrow(
      /not edited as a definition/u,
    );
  });
});
