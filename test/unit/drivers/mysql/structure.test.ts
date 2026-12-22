import { describe, expect, it } from 'vitest';
import {
  mysqlDefaultExpression,
  readMysqlStructure,
  unescapeExpression,
} from '../../../../src/drivers/mysql/structure';

describe('mysqlDefaultExpression', () => {
  it('has no default where the server reports NULL', () => {
    expect(mysqlDefaultExpression(undefined, '', 'varchar', false)).toBeUndefined();
    expect(mysqlDefaultExpression('NULL', '', 'varchar', true)).toBeUndefined();
  });

  it('quotes a MySQL text value and leaves numbers and bits bare', () => {
    expect(mysqlDefaultExpression("it's", '', 'varchar', false)).toBe("'it''s'");
    expect(mysqlDefaultExpression('a\\b', '', 'text', false)).toBe("'a\\\\b'");
    expect(mysqlDefaultExpression('0.00', '', 'decimal', false)).toBe('0.00');
    expect(mysqlDefaultExpression('5', '', 'INT', false)).toBe('5');
    expect(mysqlDefaultExpression("b'101'", '', 'bit', false)).toBe("b'101'");
    // A date is text to MySQL, so it needs quotes.
    expect(mysqlDefaultExpression('2024-01-01', '', 'date', false)).toBe("'2024-01-01'");
  });

  it('writes MySQL expression defaults bare or in parentheses', () => {
    expect(
      mysqlDefaultExpression('CURRENT_TIMESTAMP', 'DEFAULT_GENERATED', 'datetime', false),
    ).toBe('CURRENT_TIMESTAMP');
    expect(mysqlDefaultExpression('now(3)', 'DEFAULT_GENERATED', 'datetime', false)).toBe('now(3)');
    expect(mysqlDefaultExpression('uuid()', 'DEFAULT_GENERATED', 'varchar', false)).toBe(
      '(uuid())',
    );
  });

  it('takes the MariaDB value as the expression it already is', () => {
    expect(mysqlDefaultExpression("'it''s'", '', 'varchar', true)).toBe("'it''s'");
    expect(mysqlDefaultExpression('current_timestamp()', '', 'datetime', true)).toBe(
      'current_timestamp()',
    );
  });

  it('keeps ON UPDATE with the default, so a rewrite does not lose it', () => {
    expect(
      mysqlDefaultExpression(
        'CURRENT_TIMESTAMP',
        'DEFAULT_GENERATED on update CURRENT_TIMESTAMP',
        'timestamp',
        false,
      ),
    ).toBe('CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP');
    expect(
      mysqlDefaultExpression(undefined, 'on update current_timestamp(3)', 'datetime', true),
    ).toBe('NULL ON UPDATE current_timestamp(3)');
  });
});

describe('readMysqlStructure: checks', () => {
  const reader = {
    listIndexes: () => Promise.resolve([]),
    listForeignKeys: () => Promise.resolve([]),
  };

  function server(version: string, checks: unknown[][] | Error) {
    const asked: string[] = [];
    const read = (sql: string): Promise<unknown[][]> => {
      asked.push(sql);
      if (sql.includes('FROM information_schema.COLUMNS')) {
        return Promise.resolve([['id', 'int', 'NO', null, '', '', 'int']]);
      }
      if (sql.includes('SELECT VERSION()')) {
        return Promise.resolve([[version]]);
      }
      if (sql.includes('CHECK_CONSTRAINTS')) {
        return checks instanceof Error ? Promise.reject(checks) : Promise.resolve(checks);
      }
      return Promise.resolve([]);
    };
    return { read, asked };
  }

  it('reads checks of MySQL through the table constraints', async () => {
    const { read, asked } = server('8.0.36', [['ck', '(`id` > 0)']]);
    const structure = await readMysqlStructure(read, { database: 's', name: 't' }, reader);
    expect(structure.checks).toEqual([{ name: 'ck', expression: '(`id` > 0)' }]);
    expect(asked.some((sql) => sql.includes('TABLE_CONSTRAINTS'))).toBe(true);
  });

  it('reads checks of MariaDB straight from its view', async () => {
    const { read, asked } = server('10.11.2-MariaDB', [['ck', '`id` > 0']]);
    const structure = await readMysqlStructure(read, { name: 't' }, reader);
    expect(structure.checks).toEqual([{ name: 'ck', expression: '`id` > 0' }]);
    expect(asked.some((sql) => sql.includes('TABLE_CONSTRAINTS'))).toBe(false);
  });

  it('shows no checks on a server that has no such view', async () => {
    const { read } = server('5.7.40', new Error("Table 'CHECK_CONSTRAINTS' doesn't exist"));
    const structure = await readMysqlStructure(read, { name: 't' }, reader);
    expect(structure.checks).toEqual([]);
  });
});

describe('readMysqlStructure: computed columns, attributes and properties', () => {
  const reader = {
    listIndexes: () => Promise.resolve([]),
    listForeignKeys: () => Promise.resolve([]),
  };

  /** Answers by the first matching piece of SQL; an Error stands for a missing view. */
  function answering(answers: readonly (readonly [string, unknown[][] | Error])[]) {
    return (sql: string): Promise<unknown[][]> => {
      const found = answers.find(([piece]) => sql.includes(piece))?.[1] ?? [];
      return found instanceof Error ? Promise.reject(found) : Promise.resolve(found);
    };
  }

  const describeWith = async (answers: readonly (readonly [string, unknown[][] | Error])[]) =>
    await readMysqlStructure(answering(answers), { database: 's', name: 't' }, reader);

  it('reads expressions, and MySQL strings inside them without the extra escapes', async () => {
    const columns = [
      ['v', 'int', 'YES', null, 'VIRTUAL GENERATED', '', 'int', null],
      ['s', 'varchar(9)', 'YES', null, 'STORED GENERATED INVISIBLE', '', 'varchar', 'latin1_bin'],
    ];
    const generation = [
      ['v', '(`a` * 2)'],
      ['s', "concat(`a`,_utf8mb4\\'x\\')"],
    ];
    const mysql = await describeWith([
      ['GENERATION_EXPRESSION', generation],
      ['information_schema.COLUMNS', columns],
      ['VERSION()', [['8.4.0']]],
    ]);
    expect(mysql.columns[0]).toMatchObject({
      generated: true,
      generation: { expression: '(`a` * 2)', stored: false },
    });
    expect(mysql.columns[0]?.attributes).toBeUndefined();
    expect(mysql.columns[1]).toMatchObject({
      generation: { expression: "concat(`a`,_utf8mb4'x')", stored: true },
      attributes: { collation: 'latin1_bin', invisible: true },
    });
  });

  it('leaves the columns of a server that hides the expression alone', async () => {
    const structure = await describeWith([
      ['GENERATION_EXPRESSION', new Error('Unknown column')],
      [
        'information_schema.COLUMNS',
        [['v', 'int', 'YES', null, 'PERSISTENT GENERATED', '', 'int', null]],
      ],
      ['VERSION()', [['10.1.0-MariaDB']]],
    ]);
    expect(structure.columns[0]?.generated).toBe(true);
    expect(structure.columns[0]?.generation).toBeUndefined();
  });

  it('tells a check of a column from one of the table, also before MariaDB says which', async () => {
    const columns = [['doc', 'longtext', 'YES', null, '', '', 'longtext', 'utf8mb4_bin']];
    const levels = await describeWith([
      [
        'LEVEL',
        [
          ['doc', 'json_valid(`doc`)', 'Column'],
          ['ck', '1 = 1', 'Table'],
        ],
      ],
      ['information_schema.COLUMNS', columns],
      ['VERSION()', [['11.4.2-MariaDB']]],
    ]);
    expect(levels.checks).toEqual([
      { name: 'doc', expression: 'json_valid(`doc`)', column: 'doc' },
      { name: 'ck', expression: '1 = 1' },
    ]);
    expect(levels.columns[0]?.attributes?.check).toBe('json_valid(`doc`)');
    const old = await describeWith([
      ['LEVEL', new Error("Unknown column 'LEVEL'")],
      [
        'CHECK_CONSTRAINTS',
        [
          ['doc', 'json_valid(`doc`)', null],
          ['ck', '1 = 1', null],
        ],
      ],
      ['information_schema.COLUMNS', columns],
      ['VERSION()', [['10.4.2-MariaDB']]],
    ]);
    expect(old.checks).toEqual(levels.checks);
  });

  it('reads the reference system of a spatial column where the server has one', async () => {
    const columns = [['p', 'point', 'NO', null, '', '', 'point', null]];
    const mysql = await describeWith([
      ['ST_GEOMETRY_COLUMNS', [['p', 4326]]],
      ['information_schema.COLUMNS', columns],
    ]);
    expect(mysql.columns[0]?.attributes).toEqual({ srid: 4326 });
    const other = await describeWith([
      ['ST_GEOMETRY_COLUMNS', new Error('no such view')],
      ['information_schema.COLUMNS', columns],
    ]);
    expect(other.columns[0]?.attributes).toBeUndefined();
  });

  it('reads the properties of a table and none of a view', async () => {
    const columns = [['id', 'int', 'NO', null, '', '', 'int', null]];
    const read = async (row: unknown[]) =>
      (
        await describeWith([
          ['information_schema.COLUMNS', columns],
          ['information_schema.TABLES', [row]],
        ])
      ).options;
    expect(
      await read([
        '',
        'BASE TABLE',
        'InnoDB',
        'utf8mb4_bin',
        'row_format=COMPACT stats_persistent=1',
        12n,
      ]),
    ).toEqual({
      engine: 'InnoDB',
      collation: 'utf8mb4_bin',
      rowFormat: 'COMPACT',
      autoIncrement: '12',
    });
    expect(await read(['', 'BASE TABLE', 'InnoDB', 'utf8mb4_bin', '', null])).toEqual({
      engine: 'InnoDB',
      collation: 'utf8mb4_bin',
      rowFormat: '',
      autoIncrement: '',
    });
    expect(await read(['VIEW', 'VIEW', null, null, null, null])).toBeUndefined();
  });
});

describe('unescapeExpression', () => {
  it('undoes one level of escaping', () => {
    expect(unescapeExpression("_utf8mb4\\'it\\\\\\'s\\'")).toBe("_utf8mb4'it\\'s'");
    expect(unescapeExpression('`a` + 1')).toBe('`a` + 1');
    expect(unescapeExpression("concat('a\\\\', 'b')")).toBe("concat('a\\\\', 'b')");
    expect(
      mysqlDefaultExpression("concat(_utf8mb4\\'a\\')", 'DEFAULT_GENERATED', 'varchar', false),
    ).toBe("(concat(_utf8mb4'a'))");
  });
});
