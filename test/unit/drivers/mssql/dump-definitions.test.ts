import { describe, expect, it } from 'vitest';
import { readMssqlDefinition } from '../../../../src/drivers/mssql/definitions';
import {
  readMssqlRowsPlan,
  readMssqlIdentityPositions,
  readMssqlSequencePositions,
  readMssqlTableDump,
  readMssqlTypeDumps,
} from '../../../../src/drivers/mssql/dump-definitions';

function catalog(answers: Record<string, unknown[][]>) {
  const read = (sql: string) => {
    const key = Object.keys(answers).find((phrase) => sql.includes(phrase));
    return Promise.resolve(key === undefined ? [] : (answers[key] ?? []));
  };
  return { read };
}

describe('readMssqlTableDump', () => {
  it('puts keys and triggers after the rows and owns the triggers', async () => {
    const { read } = catalog({
      "OBJECT_ID(@p1, N'U')": [[1]],
      'sys.identity_columns': [
        ['id', 'int', false, false, null, null, null, false, null, null, null, 'x', false],
      ],
      'FROM sys.triggers tr WHERE tr.parent_id': [
        ['tr_a', 'CREATE TRIGGER tr_a ON t AFTER INSERT AS SELECT 1'],
      ],
    });
    const dump = await readMssqlTableDump(
      read,
      { schema: 'app', name: 't' },
      {
        listForeignKeys: () =>
          Promise.resolve([
            { name: 'fk', columns: ['id'], target: { name: 'u' }, targetColumns: ['id'] },
          ]),
      },
    );
    expect(dump).toEqual({
      before: [],
      create: ['CREATE TABLE [app].[t] (\n  [id] int NOT NULL\n)'],
      after: [
        'ALTER TABLE [app].[t] ADD CONSTRAINT [fk] FOREIGN KEY ([id]) REFERENCES [app].[u] ([id])',
        'CREATE TRIGGER tr_a ON t AFTER INSERT AS SELECT 1',
      ],
      owns: [{ kind: 'trigger', schema: 'app', name: 'tr_a', table: 't' }],
    });
  });

  it('owns triggers in dbo when the table names no schema', async () => {
    const { read } = catalog({
      "OBJECT_ID(@p1, N'U')": [[1]],
      'FROM sys.triggers tr WHERE tr.parent_id': [
        ['tr', 'CREATE TRIGGER tr ON t AFTER INSERT AS SELECT 1'],
      ],
    });
    const dump = await readMssqlTableDump(
      read,
      { name: 't' },
      { listForeignKeys: () => Promise.resolve([]) },
    );
    expect(dump.owns).toEqual([{ kind: 'trigger', schema: 'dbo', name: 'tr', table: 't' }]);
  });

  it('passes on a missing table', async () => {
    await expect(
      readMssqlTableDump(
        catalog({}).read,
        { name: 'x' },
        { listForeignKeys: () => Promise.resolve([]) },
      ),
    ).rejects.toMatchObject({ code: 'not-found' });
  });
});

describe('system-versioned tables (V17.4)', () => {
  const NO_KEYS = { listForeignKeys: () => Promise.resolve([]) };
  const column = (name: string, type: string): unknown[] => [
    name,
    type,
    false,
    false,
    null,
    null,
    null,
    false,
    null,
    null,
    null,
    'x',
    false,
  ];
  const versioned = (retention: string | null, server = 16) =>
    catalog({
      TableTemporalType: [[2, server]],
      'FROM sys.tables t\n': [['old', 'was', 'since', true, 'till', false, retention]],
      "OBJECT_ID(@p1, N'U')": [[1]],
      'sys.identity_columns': [
        column('id', 'int'),
        column('since', 'datetime2(7)'),
        column('till', 'datetime2(7)'),
      ],
    });
  const table = { schema: 'app', name: 't' };
  const PERIOD = 'ALTER TABLE [app].[t] ADD PERIOD FOR SYSTEM_TIME ([since], [till])';
  const HIDE = 'ALTER TABLE [app].[t] ALTER COLUMN [since] ADD HIDDEN';

  it('are created plain and become versioned after the rows', async () => {
    const dump = await readMssqlTableDump(versioned('6 MONTHS').read, table, NO_KEYS);
    expect(dump.create).toEqual([
      'CREATE TABLE [app].[t] (\n  [id] int NOT NULL,\n  [since] datetime2(7) NOT NULL,\n  [till] datetime2(7) NOT NULL\n)',
    ]);
    expect(dump.links).toEqual([
      {
        to: { schema: 'old', name: 'was' },
        statements: [
          PERIOD,
          HIDE,
          'ALTER TABLE [app].[t] SET (SYSTEM_VERSIONING = ON (HISTORY_TABLE = [old].[was], HISTORY_RETENTION_PERIOD = 6 MONTHS))',
        ],
        otherwise: [
          PERIOD,
          HIDE,
          'ALTER TABLE [app].[t] SET (SYSTEM_VERSIONING = ON (HISTORY_RETENTION_PERIOD = 6 MONTHS))',
        ],
      },
    ]);
  });

  it('are written whole where the definition is shown', async () => {
    const [create] = await readMssqlDefinition(
      versioned(null).read,
      { kind: 'table', ...table },
      NO_KEYS,
    );
    expect(create).toBe(
      [
        'CREATE TABLE [app].[t] (',
        '  [id] int NOT NULL,',
        '  [since] datetime2(7) GENERATED ALWAYS AS ROW START HIDDEN NOT NULL,',
        '  [till] datetime2(7) GENERATED ALWAYS AS ROW END NOT NULL,',
        '  PERIOD FOR SYSTEM_TIME ([since], [till])',
        ') WITH (SYSTEM_VERSIONING = ON (HISTORY_TABLE = [old].[was]))',
      ].join('\n'),
    );
  });

  it('let rows with their period in while versioning is off', async () => {
    expect(await readMssqlRowsPlan(versioned(null).read, table)).toEqual({
      writable: ['since', 'till'],
      open: [
        'ALTER TABLE [app].[t] SET (SYSTEM_VERSIONING = OFF)',
        'ALTER TABLE [app].[t] DROP PERIOD FOR SYSTEM_TIME',
      ],
      close: [
        PERIOD,
        HIDE,
        'ALTER TABLE [app].[t] SET (SYSTEM_VERSIONING = ON (HISTORY_TABLE = [old].[was]))',
      ],
    });
  });

  it('need no plan when the table is a plain one, or its history', async () => {
    for (const kind of [0, 1, null]) {
      const { read } = catalog({ TableTemporalType: [[kind, 16]] });
      expect(await readMssqlRowsPlan(read, table)).toEqual({});
    }
    // The history is out of sight: the table is treated as a plain one.
    expect(await readMssqlRowsPlan(catalog({ TableTemporalType: [[2, 16]] }).read, table)).toEqual(
      {},
    );
  });

  it('do not ask a server before 2017 for the retention', async () => {
    const asked: string[] = [];
    const { read } = versioned(null, 13);
    await readMssqlRowsPlan((sql) => {
      asked.push(sql);
      return read(sql);
    }, table);
    expect(asked.join()).not.toContain('history_retention_period');
  });
});

describe('readMssqlTypeDumps (V17.4)', () => {
  const answers = {
    'FROM sys.types c': [
      ['Phone', false, false, 'varchar(20)'],
      ['Rate', false, true, 'decimal(9,3)'],
      ['IdList', true, false, null],
    ],
    'SELECT DISTINCT o.name': [
      ['people', 'Phone'],
      ['other', 'Rate'],
    ],
    'sys.identity_columns': [
      ['id', 'int', false, false, null, null, null, false, null, null, null, 'x', false],
    ],
    'FROM sys.key_constraints kc': [['PK__TT', 'PK', 'CLUSTERED', 'id', false, true]],
    'FROM sys.check_constraints': [['CK__TT', '([id]>(0))', true]],
  };

  it('writes alias types and table types of a whole schema', async () => {
    expect(await readMssqlTypeDumps(catalog(answers).read, { schema: 'app' })).toEqual([
      {
        name: 'Phone',
        create: 'CREATE TYPE [app].[Phone] FROM varchar(20) NOT NULL',
        drop: 'DROP TYPE IF EXISTS [app].[Phone]',
      },
      {
        name: 'Rate',
        create: 'CREATE TYPE [app].[Rate] FROM decimal(9,3) NULL',
        drop: 'DROP TYPE IF EXISTS [app].[Rate]',
      },
      {
        name: 'IdList',
        create:
          'CREATE TYPE [app].[IdList] AS TABLE (\n  [id] int NOT NULL,\n  PRIMARY KEY CLUSTERED ([id]),\n  CHECK ([id]>(0))\n)',
        drop: 'DROP TYPE IF EXISTS [app].[IdList]',
      },
    ]);
  });

  it('writes only the alias types the chosen tables use', async () => {
    const types = await readMssqlTypeDumps(catalog(answers).read, {}, ['people']);
    expect(types.map((type) => type.create)).toEqual([
      'CREATE TYPE [dbo].[Phone] FROM varchar(20) NOT NULL',
    ]);
  });
});

describe('readMssqlSequencePositions (V17.4)', () => {
  const at = async (row: unknown[], version = 16): Promise<string[]> =>
    await readMssqlSequencePositions(
      catalog({ ProductMajorVersion: [[version]], 'FROM sys.sequences s': [row] }).read,
      [{ kind: 'sequence', schema: 'app', name: 's' }],
    );

  it('goes on with the next number', async () => {
    expect(await at(['7', '2', '1', '100', false])).toEqual([
      'ALTER SEQUENCE [app].[s] RESTART WITH 9',
    ]);
    expect(await at(['9223372036854775000', '7', '1', '9223372036854775807', false])).toEqual([
      'ALTER SEQUENCE [app].[s] RESTART WITH 9223372036854775007',
    ]);
  });

  it('leaves one that was never used, or has nothing left, alone', async () => {
    expect(await at([null, '1', '1', '100', false])).toEqual([]);
    expect(await at(['100', '1', '1', '100', false])).toEqual([]);
    expect(await at([])).toEqual([]);
  });

  it('starts one that cycles over, from the end it counts from', async () => {
    expect(await at(['100', '1', '1', '100', true])).toEqual([
      'ALTER SEQUENCE [app].[s] RESTART WITH 1',
    ]);
    expect(await at(['1', '-1', '1', '100', true])).toEqual([
      'ALTER SEQUENCE [app].[s] RESTART WITH 100',
    ]);
  });

  it('asks an older server only for what its catalog has', async () => {
    const asked: string[] = [];
    await readMssqlSequencePositions(
      (sql) => {
        asked.push(sql);
        return Promise.resolve(sql.includes('ProductMajorVersion') ? [[13]] : []);
      },
      [{ kind: 'sequence', name: 's' }],
    );
    expect(asked.join()).not.toContain('last_used_value');
    expect(await readMssqlSequencePositions(() => Promise.reject(new Error('asked')), [])).toEqual(
      [],
    );
  });
});

describe('readMssqlIdentityPositions (V18.5)', () => {
  const at = async (row: unknown[] | undefined): Promise<string[]> =>
    await readMssqlIdentityPositions(
      catalog({ 'FROM sys.identity_columns i': row === undefined ? [] : [row] }).read,
      [{ schema: 'app', name: "o'r" }],
    );
  const reseed = (number: string): string =>
    `DBCC CHECKIDENT (N'[app].[o''r]', RESEED, ${number}) WITH NO_INFOMSGS`;

  it('goes on after the last number, whether the new table got rows or not', async () => {
    const [statement] = await at(['41', '1', 'int', 10]);
    expect(statement).toBe(
      `IF EXISTS (SELECT 1 FROM sys.identity_columns WHERE object_id = OBJECT_ID(N'[app].[o''r]') AND last_value IS NULL)
  ${reseed('42')}
ELSE
  ${reseed('41')}`,
    );
  });

  it('keeps the step, counting down, and numbers past 2^53', async () => {
    expect((await at(['-10', '-5', 'int', 10]))[0]).toContain(reseed('-15'));
    expect((await at(['9223372036854775000', '7', 'bigint', 19]))[0]).toContain(
      reseed('9223372036854775007'),
    );
  });

  it('names no number the type cannot hold', async () => {
    expect(await at(['255', '1', 'tinyint', 3])).toEqual([reseed('255')]);
    expect(await at(['99', '1', 'decimal', 2])).toEqual([reseed('99')]);
    expect((await at(['98', '1', 'numeric', 2]))[0]).toContain(reseed('99'));
  });

  it('leaves a table that never had a row, or has no identity, alone', async () => {
    expect(await at([null, '1', 'int', 10])).toEqual([]);
    expect(await at(undefined)).toEqual([]);
    expect(await readMssqlIdentityPositions(() => Promise.reject(new Error('asked')), [])).toEqual(
      [],
    );
  });
});
