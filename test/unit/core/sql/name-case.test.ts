import { describe, expect, it, vi } from 'vitest';
import type { TableMention } from '../../../../src/core/sql/completion-context';
import {
  hasStrictNames,
  type KnownTable,
  needsQuotes,
  tidyNames,
} from '../../../../src/core/sql/name-case';
import type { DriverId } from '../../../../src/shared/connection';

const TABLES: Readonly<Record<string, readonly string[]>> = {
  packs: ['id', 'title', 'deletedAt', 'Status', 'order'],
  Users: ['id', 'fullName', 'packId'],
  logs: ['id', 'at'],
};

function lookup(tables: Readonly<Record<string, readonly string[]>> = TABLES, quote = '"') {
  return {
    table: vi.fn((mention: TableMention): Promise<KnownTable | undefined> => {
      const found = Object.entries(tables).filter(
        ([name]) => name.toLowerCase() === mention.name.toLowerCase(),
      );
      const [only] = found;
      return Promise.resolve(
        only === undefined || found.length > 1 ? undefined : { name: only[0], columns: only[1] },
      );
    }),
    quote: (name: string) => `${quote}${name}${quote}`,
  };
}

const pg = async (sql: string, driver: DriverId = 'postgres'): Promise<string> =>
  await tidyNames(sql, driver, lookup());

/** Statements that must come back as they were typed. */
async function untouched(...statements: string[]): Promise<void> {
  for (const sql of statements) {
    expect(await pg(sql)).toBe(sql);
  }
}

describe('tidyNames', () => {
  it('finds tables and columns with capitals typed in lower case', async () => {
    expect(await pg('select * from users where fullname = 1 order by packid')).toBe(
      'select * from "Users" where "fullName" = 1 order by "packId"',
    );
    expect(await pg('SELECT deletedAt FROM packs')).toBe('SELECT "deletedAt" FROM packs');
  });

  it('leaves what the server finds by itself, whatever the case', async () => {
    await untouched(
      'select * from "packs" limit 20',
      'SELECT ID, Title FROM PACKS WHERE Title IS NULL',
      'select "deletedAt" from packs',
      "select 'deletedat' from packs -- deletedat",
    );
  });

  it('puts right a quoted name in the wrong case', async () => {
    expect(await pg('select "DeletedAt" from "Packs"')).toBe('select "deletedAt" from "packs"');
  });

  it('reads aliases and tables before a dot', async () => {
    expect(await pg('select p.deletedat, u.id from packs p join users u on u.packid = p.id')).toBe(
      'select p."deletedAt", u.id from packs p join "Users" u on u."packId" = p.id',
    );
    expect(await pg('select users.fullname from users')).toBe(
      'select "Users"."fullName" from "Users"',
    );
    await untouched('select x.deletedat from packs p', 'select p.q.deletedat from packs p');
  });

  it('works in INSERT, UPDATE and DELETE', async () => {
    expect(await pg('insert into users (fullname) values (1) returning packid')).toBe(
      'insert into "Users" ("fullName") values (1) returning "packId"',
    );
    expect(await pg('update packs set deletedat = 1 where status = 2')).toBe(
      'update packs set "deletedAt" = 1 where "Status" = 2',
    );
    expect(await pg('delete from users where packid = 1')).toBe(
      'delete from "Users" where "packId" = 1',
    );
  });

  it('puts every statement of the text right, and nothing between them', async () => {
    expect(await pg('select deletedat from packs; -- deletedat\nselect * from users;')).toBe(
      'select "deletedAt" from packs; -- deletedat\nselect * from "Users";',
    );
  });

  it('does not touch names the statement gives itself', async () => {
    await untouched(
      'select count(*) as deletedat from packs order by deletedat',
      'select count(*) deletedat from packs order by deletedat',
      'with deletedat as (select id from packs) select * from deletedat',
      'select t.fullname from (select id as fullname from packs) t',
    );
  });

  it('does not touch variables, types, functions, arguments and keywords', async () => {
    await untouched(
      'select id from packs where title = :status',
      'select id from packs where title = ${status}',
      'select id::status from packs',
      "select status '2026-01-01' from packs",
      'select status(id) from packs',
      'select f(status => 1) from packs',
      'select extract(status from id) from packs',
      'select id from packs order by id',
    );
  });

  it('touches no bare name while a table is unknown', async () => {
    await untouched(
      'select deletedat from packs join missing on true',
      'select status from generate_series(1, 2)',
    );
    // With its table named, a column is certain.
    expect(await pg('select p.deletedat from packs p join missing on true')).toBe(
      'select p."deletedAt" from packs p join missing on true',
    );
  });

  it('is not misled by FROM and UPDATE that name no table', async () => {
    expect(await pg('select deletedat from packs where id is distinct from 1 for update')).toBe(
      'select "deletedAt" from packs where id is distinct from 1 for update',
    );
    expect(await pg('select extract(year from deletedat) from packs')).toBe(
      'select extract(year from "deletedAt") from packs',
    );
  });

  it('does not choose between names that differ only in case', async () => {
    const twice = lookup({ t: ['userName', 'UserName'] });
    expect(await tidyNames('select username from t', 'postgres', twice)).toBe(
      'select username from t',
    );
  });

  it('leaves definitions and other languages alone, asking nothing', async () => {
    const names = lookup();
    for (const [sql, driver] of [
      ['create table users (fullname text)', 'postgres'],
      ['drop table users', 'postgres'],
      ['select FullName from Users', 'sqlite'],
      ['select FullName from Users', 'mssql'],
      ['MATCH (u:users) RETURN u', 'neo4j'],
    ] as const) {
      expect(await tidyNames(sql, driver, names)).toBe(sql);
    }
    expect(names.table).not.toHaveBeenCalled();
  });

  it('follows the rules of each server', async () => {
    const upper = lookup({ PACKS: ['ID', 'deletedAt'] });
    expect(await tidyNames('select id, deletedat from packs', 'oracle', upper)).toBe(
      'select id, "deletedAt" from packs',
    );
    // MySQL: tables are files, columns are found in any case.
    const files = lookup({ packs: ['deletedAt'] }, '`');
    expect(await tidyNames('select Packs.deletedat from Packs', 'mysql', files)).toBe(
      'select `packs`.deletedat from `packs`',
    );
    const click = lookup({ events: ['EventDate', 'x'] }, '`');
    expect(
      await tidyNames(
        'select eventdate, arrayMap(X -> X + 1, a) from Events settings max_threads = 1',
        'clickhouse',
        click,
      ),
    ).toBe('select `EventDate`, arrayMap(X -> X + 1, a) from `events` settings max_threads = 1');
  });

  it('keeps an empty text and an unfinished one', async () => {
    await untouched('', '  ', ';', 'select', 'select * from', 'select "deletedat from packs');
  });
});

describe('needsQuotes', () => {
  it('is true for a name the server would read as another', () => {
    expect(needsQuotes('deletedAt', 'postgres')).toBe(true);
    expect(needsQuotes('deleted_at', 'postgres')).toBe(false);
    expect(needsQuotes('deleted_at', 'oracle')).toBe(true);
    expect(needsQuotes('DELETED_AT', 'oracle')).toBe(false);
    expect(needsQuotes('deletedAt', 'mysql')).toBe(false);
    expect(needsQuotes('deletedAt', undefined)).toBe(false);
  });

  it('is true for keywords and odd characters everywhere', () => {
    for (const name of ['order', 'user', 'my col', '1st', 'имя', 'a-b']) {
      expect(needsQuotes(name, 'mysql'), name).toBe(true);
    }
  });
});

describe('hasStrictNames', () => {
  it('names the servers where the case of a name matters', () => {
    expect(hasStrictNames('postgres')).toBe(true);
    expect(hasStrictNames('sqlite')).toBe(false);
  });
});
