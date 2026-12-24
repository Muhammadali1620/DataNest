import { describe, expect, it } from 'vitest';
import { movesSession, SessionPlaces } from '../../../src/services/session-places';

describe('movesSession', () => {
  it.each([
    'USE archive',
    "SET search_path = 'a'",
    'RESET ALL',
    'DISCARD ALL',
    '/* x */ use archive',
    "ATTACH 'x.db' AS x",
    "SELECT set_config('search_path', 'a', false)",
    'CREATE TEMPORARY TABLE t (a int)',
    'DROP TEMPORARY TABLE t',
    'SELECT * INTO TEMP t FROM x',
    'ALTER SESSION SET CURRENT_SCHEMA = shop',
  ])('says so of %s', (sql) => {
    expect(movesSession(sql, 'postgres')).toBe(true);
  });

  it.each([
    '',
    '-- USE archive',
    "SELECT 'USE archive'",
    'SELECT temp FROM weather',
    'UPDATE t SET a = 1',
    'ALTER TABLE t ADD b int',
    'CREATE TABLE t (a int)',
    'BEGIN',
  ])('does not say so of %j', (sql) => {
    expect(movesSession(sql, 'postgres')).toBe(false);
  });

  it('looks through a whole T-SQL batch, whose statements need no semicolon', () => {
    expect(movesSession('SELECT 1 USE archive', 'mssql')).toBe(true);
    expect(movesSession('SELECT * INTO #t FROM x', 'mssql')).toBe(true);
    expect(movesSession('EXEC sp_setapprole x', 'mssql')).toBe(true);
    expect(movesSession('SELECT * FROM #t', 'mssql')).toBe(false);
    expect(movesSession('UPDATE t SET a = 1', 'mssql')).toBe(false);
    expect(movesSession('SELECT a FROM t', 'mssql')).toBe(false);
  });
});

describe('SessionPlaces', () => {
  it('starts every session at 0 and gives each move a place of its own', () => {
    const places = new SessionPlaces();
    const [a, b] = [{}, {}];
    expect(places.of(a)).toBe(0);
    places.note(a, 'SELECT 1');
    expect(places.of(a)).toBe(0);
    places.note(a, 'USE x', 'mysql');
    const first = places.of(a);
    places.note(b, 'USE x', 'mysql');
    expect(first).not.toBe(0);
    expect(places.of(b)).not.toBe(first);
    places.note(a, 'USE x', 'mysql');
    expect(places.of(a)).not.toBe(first);
  });
});
