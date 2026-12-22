// ALTER TABLE for MySQL, MariaDB and TiDB. DDL there is not transactional, so the plan
// keeps few statements: keys out, one ALTER for columns, indexes and the primary
// key (renames first where a column is placed after a renamed one), keys back in, then
// the rename.

import type { ColumnAttributes, TableRef } from '../../core/model/objects';
import { DbError } from '../../core/errors';
import { msg } from '../../core/user-message';
import type { ColumnDesign, TableBackground, TableDesign } from '../../shared/table-design';
import { diffTables, isEmptyDiff } from '../../shared/table-diff';
import { type AlterNote, type AlterPlan, EMPTY_PLAN } from '../driver';
import { columnList, foreignKeySql } from '../common/design-sql';
import { charsetOf, mysqlColumnSql, mysqlOptionClauses, renameAttributes } from './column';
import { quoteIdentifier, quoteString, quoteTable } from './quote';

/** Engines that have transactions and foreign keys. */
const FULL_ENGINES = new Set(['innodb', 'ndb', 'ndbcluster']);

/**
 * True when the server cannot turn one column into the other and it has to be dropped
 * and added again: `VIRTUAL` ↔ `STORED`, and an ordinary column ↔ a computed one. Only
 * a stored column becomes an ordinary one in place, keeping its values.
 */
function needsNewColumn(before: ColumnDesign, after: ColumnDesign): boolean {
  const from = before.generated;
  const to = after.generated;
  if (from === undefined || to === undefined) {
    return from !== to && !(from?.stored === true);
  }
  return from.stored !== to.stored;
}

/** The design where columns to create again are new ones, in their indexes and keys too. */
function withNewColumns(after: TableDesign, ids: ReadonlySet<string>): TableDesign {
  if (ids.size === 0) {
    return after;
  }
  const fresh = (id: string): string => (ids.has(id) ? `${id}-again` : id);
  return {
    ...after,
    columns: after.columns.map((column) => {
      if (!ids.has(column.id)) {
        return column;
      }
      const { original: _original, ...rest } = column;
      return { ...rest, id: fresh(column.id) };
    }),
    indexes: after.indexes.map((index) => ({ ...index, columns: index.columns.map(fresh) })),
    foreignKeys: after.foreignKeys.map((key) => ({ ...key, columns: key.columns.map(fresh) })),
  };
}

/**
 * Clauses that add and move columns. The final order is reached by walking the new
 * order and placing a column only where it does not already follow the right one,
 * so unchanged columns are not rewritten.
 */
function columnClauses(
  before: TableDesign,
  after: TableDesign,
  changed: ReadonlySet<string>,
  definition: (column: ColumnDesign) => string,
): string[] {
  const keptIds = new Set(after.columns.map((column) => column.id));
  const current = before.columns.filter((column) => keptIds.has(column.id)).map((c) => c.id);
  const clauses: string[] = [];
  after.columns.forEach((column, index) => {
    const previous = index === 0 ? undefined : after.columns[index - 1];
    const position =
      previous === undefined ? 'FIRST' : `AFTER ${quoteIdentifier(previous.name.trim())}`;
    const at = current.indexOf(column.id);
    const wanted = previous === undefined ? 0 : current.indexOf(previous.id) + 1;
    if (column.original === undefined || at === -1) {
      clauses.push(`ADD COLUMN ${definition(column)} ${position}`);
      current.splice(wanted, 0, column.id);
      return;
    }
    const moved = at !== wanted;
    if (moved) {
      current.splice(at, 1);
      current.splice(current.indexOf(previous?.id ?? '') + 1, 0, column.id);
    }
    if (moved || changed.has(column.id)) {
      clauses.push(
        `CHANGE COLUMN ${quoteIdentifier(column.original)} ${definition(column)}${moved ? ` ${position}` : ''}`,
      );
    }
  });
  return clauses;
}

export function mysqlAlterTable(
  table: TableRef,
  before: TableDesign,
  wanted: TableDesign,
  background: TableBackground,
): AlterPlan {
  const old = new Map(before.columns.map((column) => [column.id, column]));
  const again = new Set<string>();
  const attributes = new Map<string, ColumnAttributes>();
  const notes = new Set<AlterNote>();
  for (const column of wanted.columns) {
    const previous = old.get(column.id);
    if (previous === undefined) {
      continue;
    }
    const stored = previous.original ?? previous.name;
    const renew = needsNewColumn(previous, column);
    if (renew) {
      refuseLostIndex(stored, background);
      again.add(column.id);
      if (previous.generated === undefined || column.generated === undefined) {
        notes.add('values-replaced');
      }
      if (column.generated?.stored !== false) {
        notes.add('table-rewrite');
      }
    }
    const kept = background.columnAttributes?.get(stored);
    if (kept !== undefined) {
      attributes.set(
        renew ? `${column.id}-again` : column.id,
        renameAttributes(kept, stored, column.name.trim()),
      );
    }
  }
  const after = withNewColumns(wanted, again);
  const diff = diffTables(before, after);
  if (isEmptyDiff(diff)) {
    return EMPTY_PLAN;
  }
  const pickedCollation = after.options?.collation.trim() ?? '';
  const tableCollation =
    pickedCollation === '' ? (before.options?.collation ?? '') : pickedCollation;
  const convert = diff.convertColumns && tableCollation !== '';
  const definition = (column: ColumnDesign): string =>
    mysqlColumnSql(
      column,
      // A converted column takes the table's collation, whatever it had.
      convert
        ? { ...attributes.get(column.id), collation: tableCollation }
        : attributes.get(column.id),
      tableCollation,
    );
  const target = quoteTable(table);
  const statements: string[] = [];
  if (diff.droppedKeys.length > 0) {
    // Keys go first: the columns and indexes they lean on may change below.
    statements.push(
      `ALTER TABLE ${target}\n  ${diff.droppedKeys
        .map((key) => `DROP FOREIGN KEY ${quoteIdentifier(key.original ?? key.name)}`)
        .join(',\n  ')}`,
    );
  }
  if (convert) {
    notes.add('table-rewrite');
    // On its own: the columns changed below are then written for the new collation.
    statements.push(
      `ALTER TABLE ${target}\n  CONVERT TO CHARACTER SET ${charsetOf(tableCollation)} COLLATE ${tableCollation}`,
    );
  }
  if (diff.options.includes('engine')) {
    notes.add('table-rewrite');
    if (!FULL_ENGINES.has(after.options?.engine.trim().toLowerCase() ?? '')) {
      notes.add('engine-limits');
    }
  }
  if (diff.options.includes('rowFormat')) {
    notes.add('table-rewrite');
  }
  let changed = new Set(diff.changed.map((change) => change.after.id));
  const keyColumns = after.columns.filter((column) => column.primaryKey).map((c) => c.id);
  let columns = columnClauses(before, after, changed, definition);
  // TiDB reads `AFTER x` by the names the table had before the statement, MySQL by those
  // after it: a column placed after a renamed one gets the rename in a statement first.
  const renames = after.columns.filter(
    (column) => column.original !== undefined && column.original !== column.name.trim(),
  );
  const leansOnRename = renames.some((column) =>
    columns.some(
      (clause) =>
        !clause.startsWith(`CHANGE COLUMN ${quoteIdentifier(column.original ?? '')} `) &&
        clause.endsWith(`AFTER ${quoteIdentifier(column.name.trim())}`),
    ),
  );
  if (leansOnRename) {
    statements.push(
      `ALTER TABLE ${target}\n  ${renames
        .map(
          (column) =>
            `CHANGE COLUMN ${quoteIdentifier(column.original ?? '')} ${definition(column)}`,
        )
        .join(',\n  ')}`,
    );
    const renamedIds = new Set(renames.map((column) => column.id));
    const renamed = (list: readonly ColumnDesign[]): ColumnDesign[] =>
      list.map((column) => {
        const now = renames.find((rename) => rename.id === column.id);
        return now === undefined ? column : { ...now, original: now.name.trim() };
      });
    changed = new Set([...changed].filter((id) => !renamedIds.has(id)));
    columns = columnClauses(
      { ...before, columns: renamed(before.columns) },
      { ...after, columns: renamed(after.columns) },
      changed,
      definition,
    );
  }
  const clauses = [
    ...diff.droppedIndexes.map(
      (index) => `DROP INDEX ${quoteIdentifier(index.original ?? index.name)}`,
    ),
    ...(diff.primaryKey && before.columns.some((column) => column.primaryKey)
      ? ['DROP PRIMARY KEY']
      : []),
    ...diff.dropped.map(
      (column) => `DROP COLUMN ${quoteIdentifier(column.original ?? column.name)}`,
    ),
    ...columns,
    ...(diff.primaryKey && keyColumns.length > 0
      ? [`ADD PRIMARY KEY ${columnList(after, keyColumns, quoteIdentifier)}`]
      : []),
    ...diff.addedIndexes.map(
      (index) =>
        `ADD ${index.unique ? 'UNIQUE ' : ''}INDEX ${quoteIdentifier(index.name.trim())} ${columnList(after, index.columns, quoteIdentifier)}`,
    ),
    ...mysqlOptionClauses(
      after,
      diff.options.filter((name) => !(convert && name === 'collation')),
    ),
    ...(diff.comment ? [`COMMENT = ${quoteString(after.comment)}`] : []),
  ];
  if (clauses.length > 0) {
    statements.push(`ALTER TABLE ${target}\n  ${clauses.join(',\n  ')}`);
  }
  if (diff.addedKeys.length > 0) {
    statements.push(
      `ALTER TABLE ${target}\n  ${diff.addedKeys
        .map(
          (key) =>
            `ADD ${foreignKeySql(
              after,
              key,
              quoteIdentifier,
              quoteTable({
                ...table,
                ...(key.targetSchema === undefined ? {} : { database: key.targetSchema }),
                name: key.targetTable.trim(),
              }),
            )}`,
        )
        .join(',\n  ')}`,
    );
  }
  if (diff.renamed) {
    statements.push(
      `RENAME TABLE ${target} TO ${quoteTable({ ...table, name: after.name.trim() })}`,
    );
  }
  return { statements, notes: [...notes], recovery: [] };
}

/**
 * Dropping a column takes it out of its indexes. The designed ones are created again; one
 * it only shows (FULLTEXT, a prefix) would quietly lose the column, so it stops the change.
 */
function refuseLostIndex(column: string, background: TableBackground): void {
  const index = background.fixedIndexes.find((candidate) =>
    candidate.columns?.some(
      (part) => part === column || part.startsWith(`${column}(`) || part === `${column} DESC`,
    ),
  );
  if (index !== undefined) {
    throw new DbError(
      'unsupported',
      msg(
        'The column "{0}" has to be created again, and the index "{1}" on it cannot be: drop the index first',
        column,
        index.name,
      ),
    );
  }
}
