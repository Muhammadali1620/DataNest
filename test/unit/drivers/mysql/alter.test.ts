import { describe, expect, it } from 'vitest';
import { mysqlDialect } from '../../../../src/drivers/mysql/dialect';
import {
  NO_BACKGROUND,
  type TableBackground,
  type TableDesign,
  type TableOptionsDesign,
} from '../../../../src/shared/table-design';
import { added, column, ordersDesign, withColumn } from '../../../helpers/designs';

const table = { database: 'shop', name: 'orders' };
const before = ordersDesign();

function alter(after: TableDesign, from: TableDesign = before) {
  return mysqlDialect.ddl.alterTable(table, from, after, NO_BACKGROUND);
}

describe('mysql alterTable', () => {
  it('does nothing for an unchanged table', () => {
    expect(alter(structuredClone(before))).toEqual({ statements: [], notes: [], recovery: [] });
  });

  it('renames and redefines a column in place with CHANGE COLUMN', () => {
    const after = withColumn(before, 'note', {
      name: 'remark',
      type: 'text',
      length: '',
      nullable: false,
      defaultValue: "'-'",
      comment: 'free text',
    });
    expect(alter(after).statements).toEqual([
      // MySQL takes a TEXT default only as an expression in parentheses.
      "ALTER TABLE `shop`.`orders`\n  CHANGE COLUMN `note` `remark` text NOT NULL DEFAULT ('-') COMMENT 'free text'",
    ]);
  });

  it('adds a column after the one before it, or FIRST', () => {
    expect(alter({ ...before, columns: [...before.columns, added('total')] }).statements).toEqual([
      'ALTER TABLE `shop`.`orders`\n  ADD COLUMN `total` int AFTER `note`',
    ]);
    expect(alter({ ...before, columns: [added('rank'), ...before.columns] }).statements).toEqual([
      'ALTER TABLE `shop`.`orders`\n  ADD COLUMN `rank` int FIRST',
    ]);
  });

  it('moves only the columns that are out of place', () => {
    const [id, customer, note] = before.columns;
    if (id === undefined || customer === undefined || note === undefined) {
      throw new Error('three columns expected');
    }
    // Swapping two neighbours moves one of them, and only that one is rewritten.
    expect(alter({ ...before, columns: [id, note, customer] }).statements).toEqual([
      'ALTER TABLE `shop`.`orders`\n  CHANGE COLUMN `note` `note` varchar(40) AFTER `id`',
    ]);
    expect(alter({ ...before, columns: [note, id, customer] }).statements).toEqual([
      'ALTER TABLE `shop`.`orders`\n  CHANGE COLUMN `note` `note` varchar(40) FIRST',
    ]);
  });

  it('drops columns and indexes and adds indexes in the same ALTER', () => {
    const after: TableDesign = {
      ...before,
      columns: before.columns.filter((c) => c.name !== 'note'),
      indexes: [{ id: 'i2', name: 'uq_customer', columns: ['customer_id'], unique: true }],
    };
    expect(alter(after).statements).toEqual([
      [
        'ALTER TABLE `shop`.`orders`',
        '  DROP INDEX `ix_note`,',
        '  DROP COLUMN `note`,',
        '  ADD UNIQUE INDEX `uq_customer` (`customer_id`)',
      ].join('\n'),
    ]);
  });

  it('replaces the primary key with DROP and ADD PRIMARY KEY', () => {
    const after = withColumn(before, 'customer_id', { primaryKey: true, nullable: false });
    expect(alter(after).statements).toEqual([
      [
        'ALTER TABLE `shop`.`orders`',
        '  DROP PRIMARY KEY,',
        '  CHANGE COLUMN `customer_id` `customer_id` int NOT NULL,',
        '  ADD PRIMARY KEY (`id`, `customer_id`)',
      ].join('\n'),
    ]);
  });

  it('adds a primary key to a table without one, and removes one', () => {
    const keyless = withColumn(before, 'id', { primaryKey: false });
    expect(alter(before, keyless).statements[0]).not.toContain('DROP PRIMARY KEY');
    expect(alter(before, keyless).statements[0]).toContain('ADD PRIMARY KEY (`id`)');
    expect(alter(keyless).statements[0]).toContain('DROP PRIMARY KEY');
    expect(alter(keyless).statements[0]).not.toContain('ADD PRIMARY KEY');
  });

  it('drops changed keys before the main ALTER and adds them after it', () => {
    const after: TableDesign = {
      ...before,
      foreignKeys: before.foreignKeys.map((k) => ({
        ...k,
        onDelete: 'CASCADE',
        targetSchema: 'crm',
      })),
    };
    expect(alter(after).statements).toEqual([
      'ALTER TABLE `shop`.`orders`\n  DROP FOREIGN KEY `fk_customer`',
      'ALTER TABLE `shop`.`orders`\n  ADD CONSTRAINT `fk_customer` FOREIGN KEY (`customer_id`) REFERENCES `crm`.`customers` (`id`) ON DELETE CASCADE',
    ]);
  });

  it('changes the comment and renames the table last', () => {
    expect(alter({ ...before, name: 'purchases', comment: "it's" }).statements).toEqual([
      "ALTER TABLE `shop`.`orders`\n  COMMENT = 'it''s'",
      'RENAME TABLE `shop`.`orders` TO `shop`.`purchases`',
    ]);
  });

  it('writes auto numbering on a new key column', () => {
    const after = withColumn(before, 'id', { autoIncrement: true });
    expect(alter(after).statements).toEqual([
      'ALTER TABLE `shop`.`orders`\n  CHANGE COLUMN `id` `id` int AUTO_INCREMENT NOT NULL',
    ]);
  });

  it('keeps a column untouched when only its neighbour changes', () => {
    const after = withColumn(before, 'customer_id', { comment: 'buyer' });
    const [sql] = alter(after).statements;
    expect(sql).toContain('CHANGE COLUMN `customer_id`');
    expect(sql).not.toContain('`note`');
    expect(sql).not.toContain('`id`');
  });

  it('needs no recovery: MySQL DDL cannot be rolled back', () => {
    expect(alter({ ...before, name: 'x' }).recovery).toEqual([]);
    expect(column('x').original).toBe('x');
  });
});

describe('mysql alterTable: a column placed after a renamed one (V6.5)', () => {
  it('renames first, as TiDB reads AFTER by the names before the statement', () => {
    const renamed = withColumn(before, 'note', { name: 'remark' });
    const after = { ...renamed, columns: [...renamed.columns, added('total')] };
    expect(alter(after).statements).toEqual([
      'ALTER TABLE `shop`.`orders`\n  CHANGE COLUMN `note` `remark` varchar(40)',
      'ALTER TABLE `shop`.`orders`\n  ADD COLUMN `total` int AFTER `remark`',
    ]);
  });

  it('keeps one ALTER when nothing is placed after the renamed column', () => {
    const renamed = withColumn(before, 'customer_id', { name: 'client_id' });
    const after = { ...renamed, columns: [added('rank'), ...renamed.columns] };
    expect(alter(after).statements).toEqual([
      'ALTER TABLE `shop`.`orders`\n  ADD COLUMN `rank` int FIRST,\n  CHANGE COLUMN `customer_id` `client_id` int',
    ]);
  });

  it('moves a column after a renamed one once the rename is in', () => {
    const [id, customer, note] = withColumn(before, 'customer_id', { name: 'client_id' }).columns;
    if (id === undefined || customer === undefined || note === undefined) {
      throw new Error('three columns expected');
    }
    expect(alter({ ...before, columns: [customer, note, id] }).statements).toEqual([
      'ALTER TABLE `shop`.`orders`\n  CHANGE COLUMN `customer_id` `client_id` int',
      'ALTER TABLE `shop`.`orders`\n  CHANGE COLUMN `client_id` `client_id` int FIRST,\n  CHANGE COLUMN `note` `note` varchar(40) AFTER `client_id`',
    ]);
  });
});

describe('mysql alterTable: what the designer does not show', () => {
  const options = {
    engine: 'InnoDB',
    collation: 'utf8mb4_unicode_ci',
    rowFormat: '',
    autoIncrement: '',
  };
  const stored = { ...before, options };
  const background: TableBackground = {
    ...NO_BACKGROUND,
    columnAttributes: new Map([
      ['note', { collation: 'latin1_bin', invisible: true, check: "`note` <> ''" }],
    ]),
  };
  const run = (after: TableDesign, kept = background) =>
    mysqlDialect.ddl.alterTable(table, stored, after, kept).statements;

  it('writes collation, INVISIBLE and CHECK again when only the comment changes', () => {
    expect(run(withColumn(stored, 'note', { comment: 'c' }))).toEqual([
      "ALTER TABLE `shop`.`orders`\n  CHANGE COLUMN `note` `note` varchar(40) COLLATE latin1_bin INVISIBLE COMMENT 'c' CHECK (`note` <> '')",
    ]);
  });

  it('keeps them through a rename and a move', () => {
    const [id, customer, note] = withColumn(stored, 'note', { name: 'remark' }).columns;
    const [sql] = run({ ...stored, columns: [note, id, customer].flatMap((c) => c ?? []) });
    expect(sql).toContain(
      "CHANGE COLUMN `note` `remark` varchar(40) COLLATE latin1_bin INVISIBLE CHECK (`remark` <> '') FIRST",
    );
  });

  it('keeps the old collation of a changed column when the table gets another one', () => {
    const kept: TableBackground = {
      ...NO_BACKGROUND,
      columnAttributes: new Map([['note', { collation: 'utf8mb4_unicode_ci' }]]),
    };
    const after = withColumn(
      { ...stored, options: { ...options, collation: 'utf8mb4_bin' } },
      'note',
      { comment: 'c' },
    );
    expect(run(after, kept)).toEqual([
      "ALTER TABLE `shop`.`orders`\n  CHANGE COLUMN `note` `note` varchar(40) COLLATE utf8mb4_unicode_ci COMMENT 'c',\n  COLLATE = utf8mb4_bin",
    ]);
  });

  it('converts the columns first, and a column changed with them follows', () => {
    const wanted: TableOptionsDesign = {
      ...options,
      collation: 'latin1_bin',
      convertColumns: true,
    };
    const kept: TableBackground = {
      ...NO_BACKGROUND,
      columnAttributes: new Map([['note', { collation: 'ascii_bin' }]]),
    };
    const plan = mysqlDialect.ddl.alterTable(
      table,
      stored,
      withColumn({ ...stored, options: wanted }, 'note', { comment: 'c' }),
      kept,
    );
    expect(plan.statements).toEqual([
      'ALTER TABLE `shop`.`orders`\n  CONVERT TO CHARACTER SET latin1 COLLATE latin1_bin',
      "ALTER TABLE `shop`.`orders`\n  CHANGE COLUMN `note` `note` varchar(40) COMMENT 'c'",
    ]);
    expect(plan.notes).toEqual(['table-rewrite']);
  });
});

describe('mysql alterTable: computed columns', () => {
  const virtual = { expression: '`customer_id` * 2', stored: false };
  const withTwice: TableDesign = {
    ...before,
    columns: [...before.columns, column('twice', { generated: virtual })],
    indexes: [
      ...before.indexes,
      { id: 'i2', original: 'ix_twice', name: 'ix_twice', columns: ['twice'], unique: false },
    ],
  };
  const plan = (after: TableDesign, from = withTwice, kept = NO_BACKGROUND) =>
    mysqlDialect.ddl.alterTable(table, from, after, kept);

  it('adds one', () => {
    const after = {
      ...before,
      columns: [...before.columns, added('twice', { generated: virtual })],
    };
    expect(alter(after).statements).toEqual([
      'ALTER TABLE `shop`.`orders`\n  ADD COLUMN `twice` int GENERATED ALWAYS AS (`customer_id` * 2) VIRTUAL AFTER `note`',
    ]);
  });

  it('changes the expression in place', () => {
    const { statements, notes } = plan(
      withColumn(withTwice, 'twice', { generated: { expression: '7', stored: false } }),
    );
    expect(statements).toEqual([
      'ALTER TABLE `shop`.`orders`\n  CHANGE COLUMN `twice` `twice` int GENERATED ALWAYS AS (7) VIRTUAL',
    ]);
    expect(notes).toEqual([]);
  });

  it('creates it again with its index to go from virtual to stored; no values are lost', () => {
    const { statements, notes } = plan(
      withColumn(withTwice, 'twice', { generated: { ...virtual, stored: true } }),
    );
    expect(statements).toEqual([
      [
        'ALTER TABLE `shop`.`orders`',
        '  DROP INDEX `ix_twice`,',
        '  DROP COLUMN `twice`,',
        '  ADD COLUMN `twice` int GENERATED ALWAYS AS (`customer_id` * 2) STORED AFTER `note`,',
        '  ADD INDEX `ix_twice` (`twice`)',
      ].join('\n'),
    ]);
    expect(notes).toEqual(['table-rewrite']);
  });

  it('warns when an ordinary column becomes computed or a virtual one ordinary', () => {
    const made = plan(withColumn(before, 'note', { generated: virtual }), before);
    expect(made.notes).toEqual(['values-replaced']);
    expect(made.statements[0]).toContain('DROP COLUMN `note`');
    const { generated: _generated, ...ordinary } = column('twice');
    const back = plan({
      ...withTwice,
      columns: withTwice.columns.map((c) => (c.name === 'twice' ? ordinary : c)),
    });
    expect(back.notes).toEqual(['values-replaced', 'table-rewrite']);
  });

  it('turns a stored column into an ordinary one in place, keeping its values', () => {
    const from = withColumn(withTwice, 'twice', { generated: { ...virtual, stored: true } });
    const after = { ...from, columns: [...before.columns, column('twice')] };
    expect(plan(after, from)).toMatchObject({
      statements: ['ALTER TABLE `shop`.`orders`\n  CHANGE COLUMN `twice` `twice` int'],
      notes: [],
    });
  });

  it('refuses to create a column again under an index it cannot write', () => {
    const stored = withColumn(withTwice, 'twice', { generated: { ...virtual, stored: true } });
    for (const part of ['twice', 'twice(5)', 'twice DESC']) {
      expect(() =>
        plan(stored, withTwice, {
          ...NO_BACKGROUND,
          fixedIndexes: [{ name: 'ft', description: 'x', columns: ['note', part] }],
        }),
      ).toThrow(/"ft"/);
    }
    expect(() =>
      plan(stored, withTwice, {
        ...NO_BACKGROUND,
        fixedIndexes: [{ name: 'ft', description: 'x', columns: ['twice_more'] }],
      }),
    ).not.toThrow();
  });
});

describe('mysql alterTable: table properties', () => {
  const options = {
    engine: 'InnoDB',
    collation: 'utf8mb4_bin',
    rowFormat: 'COMPACT',
    autoIncrement: '5',
  };
  const plan = (patch: Partial<TableOptionsDesign>) =>
    mysqlDialect.ddl.alterTable(
      table,
      { ...before, options },
      { ...before, options: { ...options, ...patch } },
      NO_BACKGROUND,
    );

  it('writes only what changed', () => {
    expect(plan({}).statements).toEqual([]);
    expect(plan({ engine: 'innodb', rowFormat: 'compact' }).statements).toEqual([]);
    expect(plan({ autoIncrement: '100' })).toMatchObject({
      statements: ['ALTER TABLE `shop`.`orders`\n  AUTO_INCREMENT = 100'],
      notes: [],
    });
  });

  it('says that an engine rewrites the table and what it cannot do', () => {
    expect(plan({ engine: 'MyISAM' })).toMatchObject({
      statements: ['ALTER TABLE `shop`.`orders`\n  ENGINE = MyISAM'],
      notes: ['table-rewrite', 'engine-limits'],
    });
  });

  it('leaves an emptied property alone but resets an emptied row format', () => {
    expect(plan({ engine: '', collation: '', autoIncrement: '' }).statements).toEqual([]);
    expect(plan({ rowFormat: '' }).statements).toEqual([
      'ALTER TABLE `shop`.`orders`\n  ROW_FORMAT = DEFAULT',
    ]);
  });
});
