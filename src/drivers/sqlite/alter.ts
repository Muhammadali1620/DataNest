// ALTER TABLE for SQLite. Renames, new nullable columns and plain indexes change in
// place; anything else (types, keys, order, dropped columns) rebuilds the table the
// way the SQLite documentation describes: a new table, the rows copied over, the
// old one dropped, the new one renamed, its indexes and triggers created again. Columns are
// renamed last, in place: SQLite then rewrites checks, triggers and views itself, and knows
// a column of this table from one of the same name in another.

import { DbError } from '../../core/errors';
import { unquote } from '../../core/sql/completion-context';
import { syntaxOf, textOf, tokenize } from '../../core/sql/tokenizer';
import type { TableRef } from '../../core/model/objects';
import type { ColumnDesign, TableBackground, TableDesign } from '../../shared/table-design';
import { diffTables, isEmptyDiff, type TableDiff } from '../../shared/table-diff';
import { type AlterPlan, EMPTY_PLAN } from '../driver';
import { columnSql, createIndexSql } from '../common/design-sql';
import { isUnnamedSqliteCheck } from './checks';
import { carrySequence } from './create-text';
import { sqliteCreateTable } from './create-table';
import { quoteIdentifier, quoteTable } from './quote';
import { msg } from '../../core/user-message';

/** A default ADD COLUMN accepts: a constant, never an expression such as CURRENT_TIMESTAMP. */
const CONSTANT = /^(-?\d+(\.\d+)?|'([^']|'')*'|null|true|false)$/i;

/** Automatic indexes behind UNIQUE and PRIMARY KEY cannot be dropped on their own. */
function isAutomatic(name: string | undefined): boolean {
  return name?.startsWith('sqlite_autoindex_') === true;
}

/** True when ADD COLUMN can add this column without a rebuild. */
function addsInPlace(column: ColumnDesign): boolean {
  const value = column.defaultValue.trim();
  if (column.primaryKey || column.autoIncrement || (value !== '' && !CONSTANT.test(value))) {
    return false;
  }
  return column.nullable || (value !== '' && value.toLowerCase() !== 'null');
}

/** Lower-cased names of the identifiers an expression mentions. */
function wordsIn(sql: string): Set<string> {
  const found = new Set<string>();
  for (const token of tokenize(sql, syntaxOf('sqlite'))) {
    if (token.kind === 'word' || token.kind === 'quoted-identifier') {
      found.add(unquote(textOf(sql, token)).toLowerCase());
    }
  }
  return found;
}

/**
 * The CHECKs a rebuild writes back: each one as it was, or left out (with a comment for
 * the preview) when it reads a column the change drops.
 */
function carriedChecks(
  background: TableBackground,
  dropped: ReadonlySet<string>,
): { constraints: string[]; comments: string[] } {
  const constraints: string[] = [];
  const comments: string[] = [];
  for (const check of background.checks ?? []) {
    const used = wordsIn(check.expression);
    const gone = [...dropped].find((name) => used.has(name));
    if (gone !== undefined) {
      const label = check.name.replace(/\s+/g, ' ');
      comments.push(`-- CHECK ${label} is dropped with the column ${gone}`);
      continue;
    }
    constraints.push(
      isUnnamedSqliteCheck(check.name)
        ? `CHECK ${check.expression}`
        : `CONSTRAINT ${quoteIdentifier(check.name)} CHECK ${check.expression}`,
    );
  }
  return { constraints, comments };
}

/** The collations of the existing columns, by the ids the design gives them. */
function collationsById(
  before: TableDesign,
  background: TableBackground,
): ReadonlyMap<string, string> {
  return new Map(
    before.columns.flatMap((column): [string, string][] => {
      const collation = background.columnAttributes?.get(column.original ?? column.name)?.collation;
      return collation === undefined ? [] : [[column.id, collation]];
    }),
  );
}

/** The columns of the primary key in the order of the key, which may not be the table's. */
function keyOrderOf(before: TableDesign, background: TableBackground): readonly string[] {
  return (background.primaryKeyOrder ?? []).flatMap((name) =>
    before.columns.filter((column) => (column.original ?? column.name) === name).map((c) => c.id),
  );
}

function needsRebuild(diff: TableDiff): boolean {
  return (
    diff.order ||
    diff.primaryKey ||
    diff.dropped.length > 0 ||
    diff.droppedKeys.length > 0 ||
    diff.addedKeys.length > 0 ||
    diff.changed.some(
      (change) => change.type || change.nullable || change.defaultValue || change.autoIncrement,
    ) ||
    diff.added.some((column) => !addsInPlace(column)) ||
    diff.droppedIndexes.some((index) => isAutomatic(index.original))
  );
}

export function sqliteAlterTable(
  table: TableRef,
  before: TableDesign,
  after: TableDesign,
  background: TableBackground,
): AlterPlan {
  const diff = diffTables(before, after);
  if (isEmptyDiff(diff)) {
    return EMPTY_PLAN;
  }
  return needsRebuild(diff)
    ? rebuild(table, before, after, background, diff)
    : inPlace(table, after, diff);
}

function inPlace(table: TableRef, after: TableDesign, diff: TableDiff): AlterPlan {
  const target = quoteTable(table);
  // In an attached database the index is named with the prefix, the table without.
  const local = quoteIdentifier(table.name);
  const statements = ['BEGIN'];
  for (const index of diff.droppedIndexes) {
    statements.push(`DROP INDEX ${quoteTable({ ...table, name: index.original ?? index.name })}`);
  }
  for (const change of diff.changed.filter((c) => c.renamed)) {
    statements.push(
      `ALTER TABLE ${target} RENAME COLUMN ${quoteIdentifier(change.before.original ?? change.before.name)} TO ${quoteIdentifier(change.after.name.trim())}`,
    );
  }
  for (const column of diff.added) {
    statements.push(
      `ALTER TABLE ${target} ADD COLUMN ${columnSql(column, {
        quote: quoteIdentifier,
        autoIncrement: () => '',
        trailer: () => '',
      })}`,
    );
  }
  for (const index of diff.addedIndexes) {
    statements.push(
      createIndexSql(
        after,
        index,
        quoteIdentifier,
        local,
        quoteTable({ ...table, name: index.name.trim() }),
      ),
    );
  }
  if (diff.renamed) {
    statements.push(`ALTER TABLE ${target} RENAME TO ${quoteIdentifier(after.name.trim())}`);
  }
  statements.push('COMMIT');
  return { statements, notes: [], recovery: ['ROLLBACK'] };
}

/** A new column that takes the name a renamed one gives up waits under this suffix. */
const WAITING_SUFFIX = '__datanest_new';

interface Interim {
  /** The design while the table is rebuilt: columns that exist keep their old names. */
  readonly design: TableDesign;
  /** The renames that finish it, in the order to run them. */
  readonly renames: readonly { readonly from: string; readonly to: string }[];
}

/**
 * The table as it is rebuilt, before its columns are renamed. The checks and triggers that
 * come back as text speak of the old names, so they must find them.
 */
function interimOf(table: TableRef, before: TableDesign, after: TableDesign): Interim {
  const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
  const oldNames = new Map(
    before.columns.map((column) => [column.id, column.original ?? column.name]),
  );
  const isOld = (name: string): boolean => [...oldNames.values()].some((old) => same(old, name));
  const renames: { from: string; to: string }[] = [];
  const waiting: { from: string; to: string }[] = [];
  const givenUp = after.columns.flatMap((column) => {
    const old = oldNames.get(column.id);
    return old === undefined || old === column.name.trim() ? [] : [old];
  });
  const columns = after.columns.map((column) => {
    const name = column.name.trim();
    const old = oldNames.get(column.id);
    if (old === undefined) {
      if (!givenUp.some((given) => same(given, name))) {
        return column;
      }
      const from = `${name}${WAITING_SUFFIX}`;
      waiting.push({ from, to: name });
      return { ...column, name: from };
    }
    if (old !== name) {
      renames.push({ from: old, to: name });
    }
    return { ...column, name: old };
  });
  const all = [...renames, ...waiting];
  // A key into the table itself names columns too; an old name there already fits.
  const target = (name: string): string =>
    isOld(name.trim()) ? name : (all.find(({ to }) => same(to, name.trim()))?.from ?? name);
  return {
    design: {
      ...after,
      columns,
      foreignKeys: after.foreignKeys.map((key) =>
        same(key.targetTable.trim(), table.name)
          ? { ...key, targetColumns: key.targetColumns.map(target) }
          : key,
      ),
    },
    renames: all,
  };
}

function rebuild(
  table: TableRef,
  before: TableDesign,
  after: TableDesign,
  background: TableBackground,
  diff: TableDiff,
): AlterPlan {
  if (background.generatedColumns.length > 0) {
    throw new DbError(
      'unsupported',
      msg(
        'This change needs the table to be rebuilt, and DataNest cannot rebuild a SQLite table with computed columns yet',
      ),
    );
  }
  const old = table.name;
  const temporary = `${after.name.trim()}__datanest_rebuild`;
  const scope = table.database === undefined ? {} : { database: table.database };
  const target = quoteTable({ ...scope, name: old });
  const keptIds = new Set(before.columns.map((column) => column.id));
  const interim = interimOf(table, before, after);
  const kept = interim.design.columns.filter((column) => keptIds.has(column.id));
  const dropped = new Set(
    diff.dropped.map((column) => (column.original ?? column.name).trim().toLowerCase()),
  );
  const carried = carriedChecks(background, dropped);
  const [create] = sqliteCreateTable(
    { ...scope, name: temporary },
    { ...interim.design, name: temporary, indexes: [] },
    {
      constraints: carried.constraints,
      collations: collationsById(before, background),
      deferredKeys: background.deferredKeys ?? [],
      keyOrder: keyOrderOf(before, background),
      comments: carried.comments,
      ...(background.tableOptions === undefined ? {} : { options: background.tableOptions }),
    },
  );
  const statements = [
    // Without this, dropping the old table would cascade into other tables' rows.
    'PRAGMA foreign_keys = OFF',
    'BEGIN',
    // Views that read the table must survive the moment it does not exist.
    'PRAGMA legacy_alter_table = ON',
    create ?? '',
  ];
  if (kept.length > 0) {
    const names = kept.map((column) => quoteIdentifier(column.name.trim())).join(', ');
    statements.push(
      `INSERT INTO ${quoteTable({ ...scope, name: temporary })} (${names}) SELECT ${names} FROM ${target}`,
    );
  }
  if ([before, after].every((design) => design.columns.some((column) => column.autoIncrement))) {
    statements.push(...carrySequence(old, temporary, table.database));
  }
  statements.push(
    `DROP TABLE ${target}`,
    `ALTER TABLE ${quoteTable({ ...scope, name: temporary })} RENAME TO ${quoteIdentifier(old)}`,
    'PRAGMA legacy_alter_table = OFF',
  );
  for (const index of interim.design.indexes) {
    statements.push(
      createIndexSql(
        interim.design,
        index,
        quoteIdentifier,
        quoteIdentifier(old),
        quoteTable({ ...scope, name: index.name.trim() }),
      ),
    );
  }
  // What the designer does not edit comes back as it was written, with the old names; the
  // renames that follow carry the new ones into it, and into views and other triggers.
  statements.push(
    ...background.rebuildSql,
    ...interim.renames.map(
      ({ from, to }) =>
        `ALTER TABLE ${target} RENAME COLUMN ${quoteIdentifier(from)} TO ${quoteIdentifier(to)}`,
    ),
  );
  if (diff.renamed) {
    statements.push(`ALTER TABLE ${target} RENAME TO ${quoteIdentifier(after.name.trim())}`);
  }
  // The pragma does nothing inside a transaction, so it follows the COMMIT.
  statements.push('COMMIT', 'PRAGMA foreign_keys = ON');
  return {
    statements,
    notes: ['rebuild'],
    recovery: ['ROLLBACK', 'PRAGMA legacy_alter_table = OFF', 'PRAGMA foreign_keys = ON'],
  };
}
