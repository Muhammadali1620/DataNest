// The structure of an existing MySQL or MariaDB table for the designer. The two
// servers print defaults differently: MySQL 8 stores the bare value and marks
// expressions, MariaDB stores a SQL expression already. Both become an expression.

import { DbError } from '../../core/errors';
import type {
  CheckConstraint,
  ColumnAttributes,
  ColumnDetail,
  TableOptions,
  TableRef,
  TableStructure,
} from '../../core/model/objects';
import type { MetadataReader } from '../driver';
import type { MysqlRowReader } from './definitions';
import { quoteString } from './quote';
import { msg } from '../../core/user-message';

/** Types whose default MySQL prints without quotes and that need none. */
const NUMERIC = new Set([
  'tinyint',
  'smallint',
  'mediumint',
  'int',
  'integer',
  'bigint',
  'decimal',
  'numeric',
  'float',
  'double',
  'real',
  'bit',
  'year',
]);

/** Functions MySQL accepts after DEFAULT without parentheses. */
const BARE_FUNCTION = /^(current_timestamp|now|localtime|localtimestamp)(\(\d*\))?$/i;

/**
 * The default of a column as an expression to write after DEFAULT. `ON UPDATE …`
 * rides along, because rewriting the column without it would silently drop it.
 */
export function mysqlDefaultExpression(
  raw: string | undefined,
  extra: string,
  dataType: string,
  mariaDb: boolean,
): string | undefined {
  let expression: string | undefined;
  if (raw === undefined) {
    expression = undefined;
  } else if (mariaDb) {
    expression = raw === 'NULL' ? undefined : raw;
  } else if (/DEFAULT_GENERATED/i.test(extra)) {
    expression = BARE_FUNCTION.test(raw) ? raw : `(${unescapeExpression(raw)})`;
  } else if (NUMERIC.has(dataType.toLowerCase()) || /^b'[01]*'$/i.test(raw)) {
    expression = raw;
  } else {
    expression = quoteString(raw);
  }
  const onUpdate = /\bon update (\w+(?:\(\d*\))?)/i.exec(extra);
  if (onUpdate !== null) {
    return `${expression ?? 'NULL'} ON UPDATE ${onUpdate[1] ?? ''}`;
  }
  return expression;
}

export async function readMysqlStructure(
  read: MysqlRowReader,
  table: TableRef,
  reader: Pick<MetadataReader, 'listIndexes' | 'listForeignKeys'>,
): Promise<TableStructure> {
  const scope = [table.database ?? null, table.name];
  const rows = await read(
    `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA, COLUMN_COMMENT, DATA_TYPE,
            COLLATION_NAME
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ?
     ORDER BY ORDINAL_POSITION`,
    scope,
  );
  if (rows.length === 0) {
    throw new DbError('not-found', msg('{0} does not exist', table.name));
  }
  const [version] = await read('SELECT VERSION()');
  const mariaDb = /mariadb/i.test(text(version?.[0]));
  const checks = await readMysqlChecks(
    read,
    scope,
    mariaDb,
    new Set(rows.map((row) => text(row[0]))),
  );
  const columnChecks = new Map(
    checks.flatMap((check) => (check.column === undefined ? [] : [[check.column, check] as const])),
  );
  const generations = rows.some((row) => GENERATED.test(text(row[4])))
    ? await readGenerations(read, scope, mariaDb)
    : new Map<string, string>();
  const systems = rows.some((row) => SPATIAL.has(text(row[6]).toLowerCase()))
    ? await readSpatialSystems(read, scope)
    : new Map<string, number>();
  const columns = rows.map((row): ColumnDetail => {
    const name = text(row[0]);
    const extra = text(row[4]);
    const expression = generations.get(name);
    const collation = text(row[7]);
    const srid = systems.get(name);
    const check = columnChecks.get(name);
    const attributes: ColumnAttributes = {
      ...(collation === '' ? {} : { collation }),
      ...(/\binvisible\b/iu.test(extra) ? { invisible: true } : {}),
      ...(srid === undefined ? {} : { srid }),
      ...(check === undefined ? {} : { check: check.expression }),
    };
    const defaultExpression = mysqlDefaultExpression(
      optional(row[3]),
      extra,
      text(row[6]),
      mariaDb,
    );
    const comment = text(row[5]);
    return {
      name,
      dataType: text(row[1]),
      nullable: text(row[2]).toUpperCase() === 'YES',
      autoIncrement: /auto_increment/i.test(extra),
      generated: GENERATED.test(extra),
      ...(expression === undefined
        ? {}
        : { generation: { expression, stored: !/\bvirtual generated\b/iu.test(extra) } }),
      ...(Object.keys(attributes).length === 0 ? {} : { attributes }),
      ...(defaultExpression === undefined ? {} : { defaultExpression }),
      ...(comment === '' ? {} : { comment }),
    };
  });
  const [tableRow] = await read(
    `SELECT TABLE_COMMENT, TABLE_TYPE, ENGINE, TABLE_COLLATION, CREATE_OPTIONS, AUTO_INCREMENT
     FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ?`,
    scope,
  );
  // MySQL fills the comment of every view with the word VIEW.
  const isView = /VIEW/i.test(text(tableRow?.[1]));
  const comment = isView ? '' : text(tableRow?.[0]);
  const indexes = await reader.listIndexes(table);
  return {
    columns,
    primaryKey: indexes.find((index) => index.primary)?.columns ?? [],
    indexes,
    foreignKeys: await reader.listForeignKeys(table),
    checks,
    ...(tableRow === undefined || isView ? {} : { options: tableOptions(tableRow) }),
    ...(comment === '' ? {} : { comment }),
  };
}

const GENERATED = /\b(virtual|stored|persistent) generated\b/iu;

const SPATIAL = new Set([
  'geometry',
  'point',
  'linestring',
  'polygon',
  'multipoint',
  'multilinestring',
  'multipolygon',
  'geomcollection',
  'geometrycollection',
]);

/** Engine, collation, row format and next number of one row of information_schema.TABLES. */
function tableOptions(row: unknown[]): TableOptions {
  // ROW_FORMAT itself names the format in use even when the table leaves it to the server.
  const rowFormat = /\brow_format=(\w+)/iu.exec(text(row[4]))?.[1] ?? '';
  return {
    engine: text(row[2]),
    collation: text(row[3]),
    rowFormat: rowFormat.toUpperCase() === 'DEFAULT' ? '' : rowFormat.toUpperCase(),
    autoIncrement: text(row[5]),
  };
}

/**
 * Expressions of computed columns, by column. Empty on a server too old to tell them:
 * its computed columns are then shown and left alone.
 */
async function readGenerations(
  read: MysqlRowReader,
  scope: (string | null)[],
  mariaDb: boolean,
): Promise<Map<string, string>> {
  try {
    const rows = await read(
      `SELECT COLUMN_NAME, GENERATION_EXPRESSION FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ?
         AND GENERATION_EXPRESSION <> ''`,
      scope,
    );
    return new Map(
      rows.map((row) => [text(row[0]), mariaDb ? text(row[1]) : unescapeExpression(text(row[1]))]),
    );
  } catch {
    return new Map();
  }
}

/** The SRID a spatial column is tied to; only MySQL 8 has the view and the attribute. */
async function readSpatialSystems(
  read: MysqlRowReader,
  scope: (string | null)[],
): Promise<Map<string, number>> {
  try {
    const rows = await read(
      `SELECT COLUMN_NAME, SRS_ID FROM information_schema.ST_GEOMETRY_COLUMNS
       WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ? AND SRS_ID IS NOT NULL`,
      scope,
    );
    return new Map(rows.map((row) => [text(row[0]), Number(row[1])]));
  } catch {
    return new Map();
  }
}

/**
 * CHECK constraints: MySQL 8.0.16+ and MariaDB 10.2+ keep them in information_schema.
 * An older server has no such table; it simply has no checks to show.
 */
async function readMysqlChecks(
  read: MysqlRowReader,
  scope: (string | null)[],
  mariaDb: boolean,
  columns: ReadonlySet<string>,
): Promise<CheckConstraint[]> {
  if (mariaDb) {
    return await readMariaChecks(read, scope, columns);
  }
  try {
    const rows = await read(
      `SELECT c.CONSTRAINT_NAME, c.CHECK_CLAUSE
       FROM information_schema.CHECK_CONSTRAINTS c
       JOIN information_schema.TABLE_CONSTRAINTS t
         ON t.CONSTRAINT_SCHEMA = c.CONSTRAINT_SCHEMA AND t.CONSTRAINT_NAME = c.CONSTRAINT_NAME
       WHERE t.TABLE_SCHEMA = COALESCE(?, DATABASE()) AND t.TABLE_NAME = ?
         AND t.CONSTRAINT_TYPE = 'CHECK'
       ORDER BY c.CONSTRAINT_NAME`,
      scope,
    );
    return rows.map((row) => ({
      name: text(row[0]),
      expression: unescapeExpression(text(row[1])),
    }));
  } catch {
    // Servers without the view: no checks to list.
    return [];
  }
}

/**
 * MariaDB says since 10.5 whether a check belongs to the table or to a column. Before
 * that a check named like a column is taken for the column's: that is how it names them.
 */
async function readMariaChecks(
  read: MysqlRowReader,
  scope: (string | null)[],
  columns: ReadonlySet<string>,
): Promise<CheckConstraint[]> {
  const query = async (level: string): Promise<CheckConstraint[]> => {
    const rows = await read(
      `SELECT CONSTRAINT_NAME, CHECK_CLAUSE, ${level} FROM information_schema.CHECK_CONSTRAINTS
       WHERE CONSTRAINT_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ?
       ORDER BY CONSTRAINT_NAME`,
      scope,
    );
    return rows.map((row) => {
      const name = text(row[0]);
      const own = row[2] === null ? columns.has(name) : /^column$/iu.test(text(row[2]));
      return { name, expression: text(row[1]), ...(own ? { column: name } : {}) };
    });
  };
  try {
    return await query('LEVEL').catch(async () => await query('NULL'));
  } catch {
    return [];
  }
}

/**
 * MySQL 8 prints an expression in information_schema with the quotes of its strings
 * escaped (`_utf8mb4\'a\'`), which is not SQL. The escaping is undone once.
 * A bare quote says the text is SQL already (TiDB), and it stays as it is.
 */
export function unescapeExpression(expression: string): string {
  return /(?<!\\)(?:\\\\)*'/u.test(expression)
    ? expression
    : expression.replace(/\\(['\\])/gu, '$1');
}

function text(value: unknown): string {
  return typeof value === 'string'
    ? value
    : typeof value === 'number' || typeof value === 'bigint'
      ? String(value)
      : '';
}

function optional(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : text(value);
}
