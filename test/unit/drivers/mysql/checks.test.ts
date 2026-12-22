import { describe, expect, it } from 'vitest';
import type { TableStructure } from '../../../../src/core/model/objects';
import { mysqlChangeCheck } from '../../../../src/drivers/mysql/checks';
import { mysqlDialect } from '../../../../src/drivers/mysql/dialect';
import { checkPlanFor } from '../../../../src/services/table-checks';

const table = { database: 'shop', name: 't' };
const structure: TableStructure = {
  columns: [
    {
      name: 'doc',
      dataType: 'longtext',
      nullable: false,
      autoIncrement: false,
      generated: false,
      defaultExpression: "'{}'",
      comment: 'body',
      attributes: { collation: 'utf8mb4_bin', invisible: true, check: 'json_valid(`doc`)' },
    },
  ],
  primaryKey: [],
  indexes: [],
  foreignKeys: [],
  options: { engine: 'InnoDB', collation: 'utf8mb4_unicode_ci', rowFormat: '', autoIncrement: '' },
  checks: [
    { name: 'doc', expression: 'json_valid(`doc`)', column: 'doc' },
    { name: 'ck_table', expression: '1 = 1' },
  ],
};

describe('mysqlChangeCheck', () => {
  it('drops a check of a column by writing the column without it', () => {
    expect(mysqlChangeCheck(table, structure, { action: 'drop', name: 'doc' })?.statements).toEqual(
      [
        "ALTER TABLE `shop`.`t`\n  CHANGE COLUMN `doc` `doc` longtext COLLATE utf8mb4_bin NOT NULL DEFAULT ('{}') INVISIBLE COMMENT 'body'",
      ],
    );
  });

  it('leaves a check of the table, and adding, to a plain ALTER TABLE', () => {
    expect(
      mysqlChangeCheck(table, structure, { action: 'drop', name: 'ck_table' }),
    ).toBeUndefined();
    expect(mysqlChangeCheck(table, structure, { action: 'drop', name: 'gone' })).toBeUndefined();
    expect(mysqlChangeCheck(table, structure, { action: 'add', name: 'doc' })).toBeUndefined();
    expect(
      checkPlanFor(mysqlDialect, table, structure, { action: 'drop', name: 'ck_table' }).statements,
    ).toEqual(['ALTER TABLE `shop`.`t` DROP CONSTRAINT `ck_table`']);
  });

  it('prefers the check of the table when a column check has the same name', () => {
    const both = {
      ...structure,
      checks: [...(structure.checks ?? []), { name: 'doc', expression: '1 = 1' }],
    };
    expect(mysqlChangeCheck(table, both, { action: 'drop', name: 'doc' })).toBeUndefined();
  });
});
