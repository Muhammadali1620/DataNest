// CHECK constraints MariaDB keeps inside a column (`note INT CHECK (note > 0)`, and every
// JSON column). `DROP CONSTRAINT` does not know them: the column is written again without
// its check. Everything else goes through a plain ALTER TABLE.

import type { TableRef, TableStructure } from '../../core/model/objects';
import { type ColumnDesign, splitType } from '../../shared/table-design';
import type { AlterPlan } from '../driver';
import { mysqlColumnSql } from './column';
import { quoteIdentifier, quoteTable } from './quote';

export function mysqlChangeCheck(
  table: TableRef,
  structure: TableStructure,
  change: { readonly action: 'add' | 'drop'; readonly name: string },
): AlterPlan | undefined {
  if (change.action === 'add') {
    return undefined;
  }
  const named = (structure.checks ?? []).filter((check) => check.name === change.name);
  // A table's own check may have the name of a column: that one DROP CONSTRAINT does find.
  const owner = named.every((check) => check.column !== undefined) ? named[0]?.column : undefined;
  const detail = structure.columns.find((column) => column.name === owner);
  if (detail === undefined) {
    return undefined;
  }
  const column: ColumnDesign = {
    id: detail.name,
    original: detail.name,
    name: detail.name,
    ...splitType(detail.dataType),
    nullable: detail.nullable,
    defaultValue: detail.defaultExpression ?? '',
    autoIncrement: detail.autoIncrement,
    primaryKey: structure.primaryKey.includes(detail.name),
    comment: detail.comment ?? '',
    ...(detail.generation === undefined ? {} : { generated: detail.generation }),
  };
  const { check: _check, ...attributes } = detail.attributes ?? {};
  return {
    statements: [
      `ALTER TABLE ${quoteTable(table)}\n  CHANGE COLUMN ${quoteIdentifier(detail.name)} ${mysqlColumnSql(column, attributes, structure.options?.collation)}`,
    ],
    notes: [],
    recovery: [],
  };
}
