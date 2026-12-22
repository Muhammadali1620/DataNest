// The structure of an existing SQLite table for the designer. SQLite keeps the
// original CREATE text, so AUTOINCREMENT and the indexes and triggers a rebuild
// must recreate are read from sqlite_master.

import { DbError } from '../../core/errors';
import type {
  ColumnDetail,
  IndexInfo,
  TableDependent,
  TableRef,
  TableStructure,
} from '../../core/model/objects';
import type { CellValue } from '../../shared/cell-value';
import type { MetadataReader } from '../driver';
import type { SqliteQueryRunner } from './metadata';
import { msg } from '../../core/user-message';
import { type CreateFacts, readCreateText } from './create-text';
import { quoteIdentifier } from './quote';
import { parseSqliteChecks, sqliteTableOptions } from './checks';

export async function readSqliteStructure(
  session: SqliteQueryRunner,
  table: TableRef,
  reader: Pick<MetadataReader, 'listIndexes' | 'listForeignKeys'>,
): Promise<TableStructure> {
  const [own] = await session.queryRows(
    `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`,
    [table.name],
  );
  if (own === undefined) {
    throw new DbError('not-found', msg('{0} does not exist', table.name));
  }
  const facts = readCreateText(text(own[0]));
  const autoIncrement = /\bAUTOINCREMENT\b/i.test(text(own[0]));
  // hidden: 0 ordinary, 1 hidden (virtual tables), 2 and 3 generated columns.
  const rows = await session.queryRows(
    `SELECT name, type, "notnull", dflt_value, pk, hidden FROM pragma_table_xinfo(?)
     WHERE hidden <> 1 ORDER BY cid`,
    [table.name],
  );
  const keyed = rows
    .filter((row) => number(row[4]) > 0)
    .sort((a, b) => number(a[4]) - number(b[4]))
    .map((row) => text(row[0]));
  const columns = rows.map((row): ColumnDetail => {
    const defaultExpression = optional(row[3]);
    const type = text(row[1]);
    const collation = facts.collations.get(text(row[0]).toLowerCase());
    return {
      name: text(row[0]),
      dataType: type,
      nullable: number(row[2]) === 0,
      // Only the INTEGER PRIMARY KEY of a table declared with AUTOINCREMENT counts.
      autoIncrement:
        autoIncrement && keyed.length === 1 && keyed[0] === text(row[0]) && /^integer$/i.test(type),
      generated: number(row[5]) >= 2,
      ...(defaultExpression === undefined ? {} : { defaultExpression }),
      ...(collation === undefined ? {} : { attributes: { collation } }),
    };
  });
  const dependents = await session.queryRows(
    `SELECT type, name, sql FROM sqlite_master
     WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL
     ORDER BY type, name`,
    [table.name],
  );
  const options = sqliteTableOptions(text(own[0]));
  const { indexes, uniques } = await readIndexes(session, table, reader, facts);
  // The pragma numbers the keys from the last one written.
  const foreignKeys = (await reader.listForeignKeys(table)).map((key, at) =>
    facts.deferredKeys.at(-1 - at) === true ? { ...key, deferred: true } : key,
  );
  return {
    columns,
    primaryKey: keyed,
    indexes,
    foreignKeys,
    checks: parseSqliteChecks(text(own[0])),
    createSql: text(own[0]),
    ...(options === '' ? {} : { tableOptions: options }),
    dependents: [
      ...dependents.map((row): TableDependent => ({
        kind: text(row[0]) === 'trigger' ? 'trigger' : 'index',
        name: text(row[1]),
        sql: text(row[2]),
      })),
      ...uniques,
    ],
  };
}

/**
 * The indexes with the parts a plain column does not say: a direction, or a collation other
 * than the column's own. The designer leaves such an index as it is. One made by a UNIQUE
 * constraint has no text of its own, so `uniques` gives a rebuild a statement for it.
 */
async function readIndexes(
  session: SqliteQueryRunner,
  table: TableRef,
  reader: Pick<MetadataReader, 'listIndexes'>,
  facts: CreateFacts,
): Promise<{ indexes: IndexInfo[]; uniques: TableDependent[] }> {
  const rows = await session.queryRows(
    `SELECT l.name, i.name, i."desc", i.coll FROM pragma_index_list(?) AS l
     JOIN pragma_index_xinfo(l.name) AS i
     WHERE i."key" = 1 AND l.origin <> 'pk'
     ORDER BY l.name, i.seqno`,
    [table.name],
  );
  const uniques: TableDependent[] = [];
  const indexes = (await reader.listIndexes(table)).map((index): IndexInfo => {
    const parts = rows.filter((row) => text(row[0]) === index.name);
    const extras = parts.map((row) => {
      const own = facts.collations.get(text(row[1]).toLowerCase()) ?? 'BINARY';
      const collation = text(row[3]);
      const same = collation === '' || collation.toLowerCase() === own.toLowerCase();
      return `${same ? '' : ` COLLATE ${collation}`}${number(row[2]) === 1 ? ' DESC' : ''}`;
    });
    if (index.primary || extras.length !== index.columns.length || extras.every((e) => e === '')) {
      return index;
    }
    if (index.name.startsWith('sqlite_autoindex_')) {
      const name = `uq_${table.name}_${index.columns.join('_')}`;
      const list = parts.map((row, at) => `${quoteIdentifier(text(row[1]))}${extras[at] ?? ''}`);
      uniques.push({
        kind: 'index',
        name: index.name,
        sql: `CREATE UNIQUE INDEX ${quoteIdentifier(name)} ON ${quoteIdentifier(table.name)} (${list.join(', ')})`,
      });
    }
    return { ...index, columns: index.columns.map((name, at) => `${name}${extras[at] ?? ''}`) };
  });
  return { indexes, uniques };
}

function text(value: CellValue | undefined): string {
  return typeof value === 'string' ? value : '';
}

function optional(value: CellValue | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function number(value: CellValue | undefined): number {
  return typeof value === 'number' ? value : 0;
}
