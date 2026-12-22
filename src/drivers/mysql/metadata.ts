import type { Connection } from 'mysql2/promise';
import { DbError } from '../../core/errors';
import type {
  ColumnInfo,
  ForeignKey,
  IndexInfo,
  ListedObjectKind,
  ObjectInfo,
  ObjectRef,
  ObjectScope,
  TableInfo,
  TableOptionChoices,
  TableRef,
  TableStats,
  TableStructure,
} from '../../core/model/objects';
import { tableStats } from '../common/stats';
import type { MetadataReader, TableDump, TypeDump } from '../driver';
import { groupForeignKeys, groupIndexes, groupKeys } from '../common/keys';
import { readMysqlDefinition, withoutSequenceDatabase } from './definitions';
import { quoteTable } from './quote';
import { readMysqlStructure } from './structure';
import { toMysqlDbError } from './errors';
import { msg } from '../../core/user-message';

/** Reads structure from information_schema; shares the session's connection. */
export class MysqlMetadata implements MetadataReader {
  /** Set once the session reads fresh statistics, or knows it cannot ask for them. */
  private freshStats = false;

  constructor(private readonly conn: Connection) {}

  async listDatabases(): Promise<string[]> {
    const rows = await this.query('SHOW DATABASES');
    const names: string[] = [];
    for (const row of rows) {
      const name = asText(row[0]);
      if (name !== undefined) {
        names.push(name);
      }
    }
    return names.sort((a, b) => a.localeCompare(b));
  }

  listSchemas(): Promise<string[]> {
    return Promise.reject(
      new DbError('unsupported', msg('MySQL has no schemas inside a database')),
    );
  }

  async currentScope(table: TableRef): Promise<ObjectScope> {
    if (table.database !== undefined) {
      return {};
    }
    const database = asText((await this.query('SELECT DATABASE()'))[0]?.[0]);
    return database === undefined ? {} : { database };
  }

  async listTables(scope: ObjectScope): Promise<TableInfo[]> {
    const rows = await this.query(
      // MariaDB lists its sequences here too; they are not tables.
      `SELECT TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_TYPE <> 'SEQUENCE'
       ORDER BY TABLE_NAME`,
      [scope.database ?? null],
    );
    return rows.map((row) => ({
      name: asText(row[0]) ?? '',
      kind: (asText(row[1]) ?? '').includes('VIEW') ? ('view' as const) : ('table' as const),
    }));
  }

  async tableStats(scope: ObjectScope): Promise<TableStats[]> {
    await this.readFreshStats();
    // TABLE_ROWS is InnoDB's estimate; views have no rows, and their comment is "VIEW".
    const rows = await this.query(
      `SELECT TABLE_NAME, TABLE_ROWS, DATA_LENGTH + INDEX_LENGTH,
              CASE WHEN TABLE_TYPE LIKE '%VIEW' THEN NULL ELSE TABLE_COMMENT END
       FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_TYPE <> 'SEQUENCE'
       ORDER BY TABLE_NAME`,
      [scope.database ?? null],
    );
    return rows.map((row) => tableStats(asText(row[0]) ?? '', row[1], row[2], row[3]));
  }

  private async readFreshStats(): Promise<void> {
    if (!this.freshStats) {
      this.freshStats = true;
      // MySQL 8 answers from a cache refreshed once a day, so a filled table says 0
      // rows; MariaDB and TiDB have no such cache, nor the variable.
      await this.query('SET SESSION information_schema_stats_expiry = 0').catch(() => undefined);
    }
  }

  async listColumns(table: TableRef): Promise<ColumnInfo[]> {
    const rows = await this.query(
      `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY, COLUMN_DEFAULT
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ?
       ORDER BY ORDINAL_POSITION`,
      [table.database ?? null, table.name],
    );
    return rows.map((row) => {
      const defaultValue = normalizeDefault(asText(row[4]));
      const info: ColumnInfo = {
        name: asText(row[0]) ?? '',
        dataType: asText(row[1]) ?? '',
        nullable: asText(row[2])?.toUpperCase() === 'YES',
        primaryKey: asText(row[3])?.toUpperCase() === 'PRI',
        ...(defaultValue === undefined ? {} : { defaultValue }),
      };
      return info;
    });
  }

  async listUniqueKeys(table: TableRef): Promise<string[][]> {
    const rows = await this.query(
      `SELECT INDEX_NAME, COLUMN_NAME FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ?
         AND NON_UNIQUE = 0 AND INDEX_NAME <> 'PRIMARY'
       ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
      [table.database ?? null, table.name],
    );
    return groupKeys(rows.map((row) => [asText(row[0]), asText(row[1])]));
  }

  async listForeignKeys(table: TableRef): Promise<ForeignKey[]> {
    const rows = await this.query(
      `SELECT k.CONSTRAINT_NAME, k.COLUMN_NAME, k.REFERENCED_TABLE_SCHEMA,
              k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME, r.DELETE_RULE, r.UPDATE_RULE
       FROM information_schema.KEY_COLUMN_USAGE k
       LEFT JOIN information_schema.REFERENTIAL_CONSTRAINTS r
         ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
            AND r.TABLE_NAME = k.TABLE_NAME
       WHERE k.TABLE_SCHEMA = COALESCE(?, DATABASE()) AND k.TABLE_NAME = ?
         AND k.REFERENCED_TABLE_NAME IS NOT NULL
       ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
      [table.database ?? null, table.name],
    );
    return groupForeignKeys(
      rows.map((row) => {
        const name = asText(row[0]);
        const targetName = asText(row[3]);
        return {
          id: name,
          name,
          column: asText(row[1]),
          target:
            targetName === undefined
              ? undefined
              : { database: asText(row[2]) ?? table.database ?? '', name: targetName },
          targetColumn: asText(row[4]),
          onDelete: asText(row[5]),
          onUpdate: asText(row[6]),
        };
      }),
    ).map((key) => ({
      ...key,
      target: key.target.database === '' ? { name: key.target.name } : key.target,
    }));
  }

  async listObjects(scope: ObjectScope, kind: ListedObjectKind): Promise<ObjectInfo[]> {
    const schema = [scope.database ?? null];
    switch (kind) {
      case 'function':
      case 'procedure': {
        const rows = await this.query(
          `SELECT ROUTINE_NAME FROM information_schema.ROUTINES
           WHERE ROUTINE_SCHEMA = COALESCE(?, DATABASE()) AND ROUTINE_TYPE = ?
           ORDER BY ROUTINE_NAME`,
          [...schema, kind.toUpperCase()],
        );
        return rows.map((row) => ({ name: asText(row[0]) ?? '', kind }));
      }
      case 'trigger': {
        const rows = await this.query(
          `SELECT TRIGGER_NAME, EVENT_OBJECT_TABLE FROM information_schema.TRIGGERS
           WHERE TRIGGER_SCHEMA = COALESCE(?, DATABASE())
           ORDER BY EVENT_OBJECT_TABLE, ACTION_ORDER, TRIGGER_NAME`,
          schema,
        );
        return rows.map((row) => ({
          name: asText(row[0]) ?? '',
          kind,
          table: asText(row[1]) ?? '',
        }));
      }
      case 'event': {
        const rows = await this.query(
          `SELECT EVENT_NAME FROM information_schema.EVENTS
           WHERE EVENT_SCHEMA = COALESCE(?, DATABASE()) ORDER BY EVENT_NAME`,
          schema,
        );
        return rows.map((row) => ({ name: asText(row[0]) ?? '', kind }));
      }
      case 'sequence': {
        // Only MariaDB has sequences; on MySQL the list is simply empty.
        const rows = await this.query(
          `SELECT TABLE_NAME FROM information_schema.TABLES
           WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_TYPE = 'SEQUENCE'
           ORDER BY TABLE_NAME`,
          schema,
        );
        return rows.map((row) => ({ name: asText(row[0]) ?? '', kind }));
      }
    }
  }

  async listIndexes(table: TableRef): Promise<IndexInfo[]> {
    // COLUMN_NAME is NULL for a functional index part (MySQL 8.0.13+).
    const rows = await this.query(
      `SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME, INDEX_TYPE, SUB_PART, COLLATION
       FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ?
       ORDER BY INDEX_NAME <> 'PRIMARY', INDEX_NAME, SEQ_IN_INDEX`,
      [table.database ?? null, table.name],
    );
    return groupIndexes(
      rows.map((row) => {
        const name = asText(row[0]);
        const method = asText(row[3]);
        return {
          name,
          column: indexPart(asText(row[2]), name, asText(row[4]), asText(row[5])),
          unique: asText(row[1]) === '0',
          primary: name === 'PRIMARY',
          ...(method === undefined ? {} : { method }),
        };
      }),
    );
  }

  async describeTable(table: TableRef): Promise<TableStructure> {
    // The next AUTO_INCREMENT number is one of those statistics.
    await this.readFreshStats();
    return await readMysqlStructure(
      async (sql, params) => await this.query(sql, params),
      table,
      this,
    );
  }

  async tableOptionChoices(): Promise<TableOptionChoices> {
    const engines = await this.query(
      `SELECT ENGINE FROM information_schema.ENGINES
       WHERE SUPPORT IN ('YES', 'DEFAULT')
         AND ENGINE NOT IN ('PERFORMANCE_SCHEMA', 'SEQUENCE', 'MRG_MYISAM', 'MRG_MyISAM')
       ORDER BY SUPPORT <> 'DEFAULT', ENGINE`,
    );
    const [version] = await this.query('SELECT VERSION()');
    const mariaDb = /mariadb/iu.test(asText(version?.[0]) ?? '');
    return {
      engines: engines.map((row) => asText(row[0]) ?? '').filter((name) => name !== ''),
      collations: await this.listCollations(),
      computedNotNull: !mariaDb,
    };
  }

  /** Collations by the name a table uses; MariaDB 10.10+ keeps the full one apart. */
  private async listCollations(): Promise<string[]> {
    const names = async (column: string): Promise<string[]> => {
      const rows = await this.query(
        `SELECT DISTINCT ${column} FROM information_schema.COLLATION_CHARACTER_SET_APPLICABILITY
         ORDER BY 1`,
      );
      return rows.map((row) => asText(row[0]) ?? '').filter((name) => name !== '');
    };
    return await names('FULL_COLLATION_NAME').catch(() => names('COLLATION_NAME'));
  }

  async getDefinition(object: ObjectRef): Promise<string[]> {
    return await readMysqlDefinition(async (sql, params) => await this.query(sql, params), object);
  }

  /**
   * SHOW CREATE TABLE keeps foreign keys inline; a dump turns their checks off while
   * it loads, so tables can come in any order. Triggers wait for the data.
   */
  async getTableDump(table: TableRef): Promise<TableDump> {
    const read = async (sql: string, params?: unknown[]): Promise<unknown[][]> =>
      await this.query(sql, params);
    const create = await readMysqlDefinition(read, { ...table, kind: 'table' });
    const triggers = await this.query(
      `SELECT TRIGGER_NAME FROM information_schema.TRIGGERS
       WHERE TRIGGER_SCHEMA = COALESCE(?, DATABASE()) AND EVENT_OBJECT_TABLE = ?
       ORDER BY ACTION_TIMING DESC, EVENT_MANIPULATION, ACTION_ORDER`,
      [table.database ?? null, table.name],
    );
    const after: string[] = [];
    for (const row of triggers) {
      const name = asText(row[0]);
      if (name !== undefined) {
        after.push(...(await readMysqlDefinition(read, { ...table, kind: 'trigger', name })));
      }
    }
    return {
      before: [],
      create: create.map((sql) => withoutSequenceDatabase(sql, table.database)),
      after,
      owns: [],
    };
  }

  /** MariaDB's sequences; MySQL has none, and AUTO_INCREMENT is part of its table. */
  async sequencePositions(
    _tables: readonly TableRef[],
    sequences: readonly ObjectRef[],
  ): Promise<string[]> {
    const statements: string[] = [];
    for (const sequence of sequences) {
      const [row] = await this.query(
        `SELECT CAST(next_not_cached_value AS CHAR), CAST(start_value AS CHAR), CAST(cycle_count AS CHAR)
         FROM ${quoteTable(sequence)}`,
      );
      const next = asText(row?.[0]);
      const cycle = asText(row?.[2]) ?? '0';
      if (next !== undefined && (next !== asText(row?.[1]) || cycle !== '0')) {
        // The last argument says the number is not given out yet, then the round it is on.
        statements.push(
          `DO SETVAL(${quoteTable({ name: sequence.name })}, ${next}, 0${cycle === '0' ? '' : `, ${cycle}`})`,
        );
      }
    }
    return statements;
  }

  /** MySQL keeps ENUM and SET inside the column type: there are no types of its own. */
  listTypeDumps(): Promise<TypeDump[]> {
    return Promise.resolve([]);
  }

  private async query(sql: string, params: unknown[] = []): Promise<unknown[][]> {
    try {
      const [rows] = await this.conn.query({ sql, values: params, rowsAsArray: true });
      return rows as unknown[][];
    } catch (error) {
      throw toMysqlDbError(error);
    }
  }
}

/**
 * A part of an index: `note`, or `note(10)` and `note DESC`, which the designer keeps as
 * they are. The primary key names plain columns: it says which rows are which.
 */
function indexPart(
  column: string | undefined,
  index: string | undefined,
  prefix: string | undefined,
  order: string | undefined,
): string | undefined {
  if (column === undefined || index === 'PRIMARY') {
    return column;
  }
  return `${column}${prefix === undefined ? '' : `(${prefix})`}${order === 'D' ? ' DESC' : ''}`;
}

/**
 * MariaDB stores defaults as SQL expressions: strings arrive quoted and an absent
 * default is the text NULL. MySQL 8 stores the bare value. Normalize to the value.
 */
function normalizeDefault(value: string | undefined): string | undefined {
  if (value === undefined || value === 'NULL') {
    return undefined;
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replaceAll("''", "'");
  }
  return value;
}

/** information_schema values are strings or numbers; anything else is treated as absent. */
function asText(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'bigint') {
    return String(value);
  }
  return undefined;
}
