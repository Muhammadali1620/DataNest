import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TableRef } from '../../../../src/core/model/objects';
import { mysqlDialect } from '../../../../src/drivers/mysql/dialect';
import { postgresDialect } from '../../../../src/drivers/postgres/dialect';
import { MetadataCache } from '../../../../src/services/metadata-cache';
import { resultGridProtocol } from '../../../../src/shared/protocols/result-grid';
import { MAX_SQL_HINTS } from '../../../../src/shared/sql-hints';
import { plainSnippet, SqlLine } from '../../../../src/vscode/panels/sql-line-model';
import { RecordingLogger } from '../../../helpers/fakes';

const COLUMNS: Readonly<Record<string, readonly string[]>> = {
  packs: ['id', 'title', 'deletedAt'],
  Users: ['id', 'fullName'],
};
const PLACE = { documentUri: 'table:packs', target: { connectionId: 'c1' }, owner: 'table:packs' };
const EDITOR = 'editor:table:packs';

function setup(driver: 'postgres' | 'mysql' | 'sqlite' = 'postgres') {
  const metadata = {
    listTables: vi.fn((_scope: unknown) =>
      Promise.resolve(Object.keys(COLUMNS).map((name) => ({ name, kind: 'table' as const }))),
    ),
    listColumns: vi.fn((table: TableRef) =>
      Promise.resolve(
        (COLUMNS[table.name] ?? []).map((name) => ({
          name,
          dataType: 'text',
          nullable: true,
          primaryKey: name === 'id',
        })),
      ),
    ),
    currentScope: vi.fn((_table: TableRef) => Promise.resolve({ schema: 'app' })),
  };
  const held = new Set<string>([PLACE.owner]);
  const manager = {
    holds: vi.fn((owner: string) => held.has(owner)),
    sessionOf: vi.fn((_owner: string): unknown => undefined),
    acquire: vi.fn((_owner: string, _target: unknown) => Promise.resolve({ metadata })),
    driverOf: vi.fn(() =>
      Promise.resolve({
        dialect: driver === 'mysql' ? mysqlDialect : postgresDialect,
        capabilities: { schemas: driver === 'postgres' },
      }),
    ),
  };
  const state = { enabled: true };
  const logger = new RecordingLogger();
  const line = new SqlLine({
    manager: manager as never,
    store: { get: (id: string) => (id === 'c1' ? { driver } : undefined) } as never,
    cache: new MetadataCache({ logger }),
    logger,
    enabled: () => state.enabled,
  });
  const at = async (text: string) => {
    const answer = await line.hints(PLACE, text.replace('|', ''), text.indexOf('|'));
    // What the page gets must pass the protocol.
    return resultGridProtocol.host.requests.sqlHints.result.parse(answer);
  };
  return { line, at, metadata, manager, held, state };
}

describe('SqlLine.hints', () => {
  let kit: ReturnType<typeof setup>;
  beforeEach(() => {
    kit = setup();
  });

  it('offers the clause after the table, typed in lower case', async () => {
    const hints = await kit.at('SELECT * FROM "packs" wh| LIMIT 20');
    expect(hints).toMatchObject({ from: 22, to: 24 });
    expect(hints.items[0]).toEqual({ kind: 'keyword', label: 'WHERE', insert: 'WHERE' });
    expect((await kit.at('select * from packs o|')).items.map((item) => item.label)).toContain(
      'ORDER BY',
    );
  });

  it('offers columns with their type and table, quoted only where they must be', async () => {
    const { items } = await kit.at('select * from packs where d|');
    expect(items[0]).toEqual({
      kind: 'column',
      label: 'deletedAt',
      insert: '"deletedAt"',
      description: 'packs',
      detail: 'text',
    });
    expect((await kit.at('select * from packs where ti|')).items[0]?.insert).toBe('title');
  });

  it('offers tables after FROM and replaces a whole quoted name', async () => {
    expect((await kit.at('select * from us|')).items).toEqual([
      { kind: 'table', label: 'Users', insert: '"Users"' },
    ]);
    const inside = await kit.at('select * from "pa|x" limit 1');
    expect(inside).toEqual({
      from: 14,
      to: 19,
      items: [{ kind: 'table', label: 'packs', insert: '"packs"' }],
    });
    // A quote just opened swallows the rest of the text; only what is typed is replaced.
    expect(await kit.at('select * from "pa| limit 1')).toMatchObject({ from: 14, to: 17 });
    expect((await kit.at('select * from "packs"|')).items).toEqual([]);
  });

  it('offers no keywords inside quotes', async () => {
    const { items } = await kit.at('select "t|" from packs');
    expect(new Set(items.map((item) => item.kind))).toEqual(new Set(['column']));
  });

  it('writes the names of the statement itself as it writes them', async () => {
    const own = await kit.at('with X as (select 1 as Total) select X.T| from X');
    expect(own.items[0]).toMatchObject({ label: 'Total', insert: 'Total' });
    const quoted = await kit.at('with x as (select 1 as "Total") select x.T| from x');
    expect(quoted.items[0]).toMatchObject({ label: 'Total', insert: '"Total"' });
  });

  it('gives a function as plain text with its first argument to select', async () => {
    const { items } = await kit.at('select coal| from packs');
    expect(items[0]).toMatchObject({
      kind: 'function',
      insert: 'COALESCE(value, fallback)',
      selectFrom: 9,
      selectTo: 14,
    });
  });

  it('says nothing in a string, for an unknown connection and when turned off', async () => {
    expect((await kit.at("select 'pa|'")).items).toEqual([]);
    const lost = { ...PLACE, target: { connectionId: 'gone' } };
    expect((await kit.line.hints(lost, 'sel', 3)).items).toEqual([]);
    kit.state.enabled = false;
    expect((await kit.at('sel|')).items).toEqual([]);
    expect(kit.manager.acquire).not.toHaveBeenCalled();
  });

  it('sends no more than the protocol takes', async () => {
    kit.metadata.listTables.mockResolvedValue(
      Array.from({ length: 500 }, (_, index) => ({ name: `t${index}`, kind: 'table' as const })),
    );
    expect((await kit.at('select * from |')).items).toHaveLength(MAX_SQL_HINTS);
  });

  it('still offers keywords when the server cannot be reached', async () => {
    kit.manager.acquire.mockRejectedValue(new Error('refused'));
    kit.manager.driverOf.mockRejectedValue(new Error('no driver'));
    expect((await kit.at('sel|')).items.map((item) => item.label)).toContain('SELECT');
  });

  it('goes on when the server refuses to list its tables', async () => {
    kit.metadata.listTables.mockRejectedValue(new Error('denied'));
    expect((await kit.at('sel|')).items.map((item) => item.label)).toContain('SELECT');
  });
});

describe('the session the SQL line looks through', () => {
  it('is the one the text runs on, else the one that read the table', async () => {
    const { at, manager, held } = setup();
    await at('select |');
    expect(manager.acquire).toHaveBeenLastCalledWith(PLACE.owner, PLACE.target);
    held.add(EDITOR);
    await at('select |');
    expect(manager.acquire).toHaveBeenLastCalledWith(EDITOR, PLACE.target);
  });

  it('is opened when there is none', async () => {
    const { at, manager, held } = setup();
    held.clear();
    await at('select |');
    expect(manager.acquire).toHaveBeenCalledWith(EDITOR, PLACE.target);
  });

  it('is never taken away from another database', async () => {
    const { at, line, manager, held } = setup();
    held.clear();
    manager.sessionOf.mockReturnValue({});
    expect((await at('sel|')).items.map((item) => item.label)).toContain('SELECT');
    expect(await line.tidy(PLACE, 'select * from users')).toBe('select * from users');
    expect(manager.acquire).not.toHaveBeenCalled();
  });
});

describe('SqlLine.tidy', () => {
  it('spells the names as the server does, where its search path leads', async () => {
    const { line, metadata } = setup();
    expect(await line.tidy(PLACE, 'select fullname from users')).toBe(
      'select "fullName" from "Users"',
    );
    expect(metadata.listTables).toHaveBeenCalledWith({ schema: 'app' });
    expect(metadata.listColumns).toHaveBeenCalledWith({ schema: 'app', name: 'Users' });
    await line.tidy(PLACE, 'select * from other.users');
    expect(metadata.listTables).toHaveBeenCalledWith({ schema: 'other' });
  });

  it('reads the part before a table as a database in MySQL', async () => {
    const { line, metadata } = setup('mysql');
    metadata.currentScope.mockResolvedValue({} as never);
    const place = { ...PLACE, target: { connectionId: 'c1', database: 'shop' } };
    expect(await line.tidy(place, 'select * from other.Packs')).toBe('select * from other.`packs`');
    expect(metadata.listTables).toHaveBeenCalledWith({ database: 'other' });
  });

  it('gives the text back when it can tell nothing', async () => {
    const sql = 'select fullname from users';
    const { line, metadata, manager } = setup();
    expect(await line.tidy(PLACE, 'select * from nowhere')).toBe('select * from nowhere');
    expect(await line.tidy(PLACE, ' ')).toBe(' ');
    metadata.currentScope.mockRejectedValueOnce(new Error('denied'));
    expect(await line.tidy(PLACE, sql)).toBe(sql);
    manager.driverOf.mockRejectedValueOnce(new Error('no driver'));
    expect(await line.tidy(PLACE, sql)).toBe(sql);
    manager.acquire.mockRejectedValueOnce(new Error('refused'));
    expect(await line.tidy(PLACE, sql)).toBe(sql);
    expect(await line.tidy({ ...PLACE, target: { connectionId: 'gone' } }, sql)).toBe(sql);
  });

  it('asks nothing where the server finds names in any case', async () => {
    const { line, manager } = setup('sqlite');
    expect(await line.tidy(PLACE, 'select FULLNAME from USERS')).toBe('select FULLNAME from USERS');
    expect(manager.acquire).not.toHaveBeenCalled();
  });
});

describe('plainSnippet', () => {
  it('drops the marks of the editor and selects the first stop', () => {
    expect(plainSnippet('SELECT ${1:*}\nFROM ${2:table};')).toEqual({
      text: 'SELECT *\nFROM table;',
      select: [7, 8],
    });
    expect(plainSnippet('A ${2:b} ${1:c}')).toEqual({ text: 'A b c', select: [4, 5] });
    expect(plainSnippet('C ${1|ONE,ALL|};$0')).toEqual({ text: 'C ONE;', select: [2, 5] });
    expect(plainSnippet('f($1)')).toEqual({ text: 'f()', select: [2, 2] });
    expect(plainSnippet('NOW()')).toEqual({ text: 'NOW()' });
  });
});
