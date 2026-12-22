// SQL Server keeps the text of views, routines and triggers (OBJECT_DEFINITION), but not
// of tables: a table's definition is put together from the catalogs here, the way the
// server's own scripting writes it, with every name quoted and qualified.

import { DbError } from '../../core/errors';
import type { ObjectRef, TableRef } from '../../core/model/objects';
import type { MetadataReader } from '../driver';
import {
  DESCRIPTION,
  flag,
  type MssqlRowReader,
  objectName,
  optionalText,
  schemaOf,
  TABLE_ID,
  text,
  TYPE_TEXT,
} from './catalog';
import { quoteIdentifier, quoteString, quoteTable } from './quote';
import { msg } from '../../core/user-message';

export async function readMssqlDefinition(
  read: MssqlRowReader,
  object: ObjectRef,
  reader: Pick<MetadataReader, 'listForeignKeys'>,
): Promise<string[]> {
  switch (object.kind) {
    case 'table': {
      const parts = await tableParts(read, object, reader, true);
      return [...parts.create, ...parts.keys, ...parts.triggers];
    }
    case 'view':
    case 'function':
    case 'procedure':
    case 'trigger':
      return [await moduleDefinition(read, object)];
    case 'sequence':
      return [await sequenceDefinition(read, object)];
    case 'event':
      throw new DbError('unsupported', msg('SQL Server keeps scheduled jobs outside the database'));
  }
}

/** A table in the pieces a definition and a dump place differently. */
export interface TableParts {
  /** CREATE TABLE (without foreign keys), its indexes and descriptions. */
  readonly create: string[];
  /** ALTER TABLE … ADD CONSTRAINT … FOREIGN KEY, one per key. */
  readonly keys: string[];
  readonly triggers: string[];
  readonly triggerNames: string[];
  /** A system-versioned table's period and history; absent for any other table. */
  readonly temporal?: Temporal;
}

/** What makes a table system-versioned. */
export interface Temporal {
  readonly history: { readonly schema: string; readonly name: string };
  readonly start: PeriodColumn;
  readonly end: PeriodColumn;
  /** `6 MONTHS`, where the history is not kept for ever (SQL Server 2017). */
  readonly retention?: string;
}

export interface PeriodColumn {
  readonly name: string;
  readonly hidden: boolean;
}

/**
 * `versioned` writes a system-versioned table as one; otherwise its period columns are
 * plain ones, which take the values they had, and `temporal` says what to add later.
 */
export async function tableParts(
  read: MssqlRowReader,
  table: TableRef,
  reader: Pick<MetadataReader, 'listForeignKeys'>,
  versioned = false,
): Promise<TableParts> {
  const ref = { schema: schemaOf(table), name: table.name };
  const qualified = quoteTable(ref);
  const [exists] = await read("SELECT OBJECT_ID(@p1, N'U')", [objectName(table)]);
  if (exists?.[0] === null || exists?.[0] === undefined) {
    throw new DbError('not-found', msg('{0}.{1} does not exist', ref.schema, ref.name));
  }
  const temporal = await readTemporal(read, table);
  const period = versioned ? temporal : undefined;
  const name = objectName(table);
  const lines = [
    ...(await columnLines(read, name, TABLE_ID, period)),
    ...(period === undefined
      ? []
      : [
          `PERIOD FOR SYSTEM_TIME (${quoteIdentifier(period.start.name)}, ${quoteIdentifier(period.end.name)})`,
        ]),
    ...(await keyConstraintLines(read, name)),
    ...(await checkLines(read, name)),
  ];
  const create = [
    `CREATE TABLE ${qualified} (\n${lines.map((line) => `  ${line}`).join(',\n')}\n)${
      period === undefined ? '' : ` WITH (${versioningOn(period)})`
    }`,
    ...(await indexStatements(read, table, qualified)),
    ...(await descriptionStatements(read, ref)),
  ];
  // Names the server made up (FK__orders__custo__3B75D760) are left for it to make up again.
  const systemNamed = new Set(
    (
      await read(
        'SELECT name FROM sys.foreign_keys WHERE parent_object_id = OBJECT_ID(@p1) AND is_system_named = 1',
        [objectName(table)],
      )
    ).map((row) => text(row[0])),
  );
  const keys = (await reader.listForeignKeys(table)).map((key) => {
    const actions = [
      ...(key.onDelete === undefined || key.onDelete === 'NO ACTION'
        ? []
        : [`ON DELETE ${key.onDelete}`]),
      ...(key.onUpdate === undefined || key.onUpdate === 'NO ACTION'
        ? []
        : [`ON UPDATE ${key.onUpdate}`]),
    ];
    return [
      `ALTER TABLE ${qualified} ADD ${named(key.name, !systemNamed.has(key.name))}FOREIGN KEY (${key.columns.map(quoteIdentifier).join(', ')})`,
      `REFERENCES ${quoteTable({ schema: key.target.schema ?? ref.schema, name: key.target.name })} (${key.targetColumns.map(quoteIdentifier).join(', ')})`,
      ...actions,
    ].join(' ');
  });
  const triggerRows = await read(
    `SELECT tr.name, OBJECT_DEFINITION(tr.object_id)
     FROM sys.triggers tr WHERE tr.parent_id = OBJECT_ID(@p1) ORDER BY tr.name`,
    [objectName(table)],
  );
  const triggers: string[] = [];
  for (const row of triggerRows) {
    const definition = optionalText(row[1]);
    if (definition === undefined) {
      throw new DbError(
        'permission-denied',
        msg('The definition of trigger {0} is hidden', text(row[0])),
      );
    }
    triggers.push(withoutSemicolon(definition));
  }
  return {
    create,
    keys,
    triggers,
    triggerNames: triggerRows.map((row) => text(row[0])),
    ...(temporal === undefined ? {} : { temporal }),
  };
}

/** The period and the history of a system-versioned table. */
export async function readTemporal(
  read: MssqlRowReader,
  table: TableRef,
): Promise<Temporal | undefined> {
  // Only a column's property is asked first: older servers have no such catalog columns.
  const [kind] = await read(
    `SELECT OBJECTPROPERTY(OBJECT_ID(@p1), 'TableTemporalType'),
            CAST(SERVERPROPERTY('ProductMajorVersion') AS int)`,
    [objectName(table)],
  );
  if (Number(kind?.[0]) !== 2) {
    return undefined;
  }
  const retention =
    Number(kind?.[1]) >= 14
      ? `CASE WHEN t.history_retention_period > 0
              THEN CAST(t.history_retention_period AS varchar(20)) + ' ' + t.history_retention_period_unit_desc END`
      : 'NULL';
  const [row] = await read(
    `SELECT SCHEMA_NAME(h.schema_id), h.name, a.name, a.is_hidden, b.name, b.is_hidden, ${retention}
     FROM sys.tables t
     JOIN sys.tables h ON h.object_id = t.history_table_id
     JOIN sys.periods p ON p.object_id = t.object_id
     JOIN sys.columns a ON a.object_id = t.object_id AND a.column_id = p.start_column_id
     JOIN sys.columns b ON b.object_id = t.object_id AND b.column_id = p.end_column_id
     WHERE t.object_id = OBJECT_ID(@p1)`,
    [objectName(table)],
  );
  if (row === undefined) {
    return undefined;
  }
  const kept = optionalText(row[6]);
  return {
    history: { schema: text(row[0]), name: text(row[1]) },
    start: { name: text(row[2]), hidden: flag(row[3]) },
    end: { name: text(row[4]), hidden: flag(row[5]) },
    ...(kept === undefined ? {} : { retention: kept }),
  };
}

/** `SYSTEM_VERSIONING = ON (…)`; without the history's name the server makes one. */
export function versioningOn(temporal: Temporal, named = true): string {
  const settings = [
    ...(named ? [`HISTORY_TABLE = ${quoteTable(temporal.history)}`] : []),
    ...(temporal.retention === undefined
      ? []
      : [`HISTORY_RETENTION_PERIOD = ${temporal.retention}`]),
  ];
  return `SYSTEM_VERSIONING = ON${settings.length === 0 ? '' : ` (${settings.join(', ')})`}`;
}

/** The columns of a table, or of a table type (`object` says how to find it). */
export async function columnLines(
  read: MssqlRowReader,
  name: string,
  object: string,
  period?: Temporal,
): Promise<string[]> {
  const rows = await read(
    `SELECT c.name, ${TYPE_TEXT}, c.is_nullable, c.is_identity,
            CAST(ic.seed_value AS varchar(40)), CAST(ic.increment_value AS varchar(40)),
            cc.definition, cc.is_persisted,
            CASE WHEN dc.is_system_named = 0 THEN dc.name END, dc.definition, c.collation_name,
            CAST(DATABASEPROPERTYEX(DB_NAME(), 'Collation') AS nvarchar(128)), c.is_rowguidcol
     FROM sys.columns c
     JOIN sys.types t ON t.user_type_id = c.user_type_id
     LEFT JOIN sys.identity_columns ic ON ic.object_id = c.object_id AND ic.column_id = c.column_id
     LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
     LEFT JOIN sys.default_constraints dc ON dc.object_id = c.default_object_id
     WHERE c.object_id = ${object}
     ORDER BY c.column_id`,
    [name],
  );
  return rows.map((row) => {
    const column = text(row[0]);
    const quoted = quoteIdentifier(column);
    const computed = optionalText(row[6]);
    if (computed !== undefined) {
      return `${quoted} AS ${computed}${flag(row[7]) ? ' PERSISTED' : ''}`;
    }
    const pieces = [quoted, text(row[1])];
    const collation = optionalText(row[10]);
    // Only a collation other than the database's says something about the column.
    if (collation !== undefined && collation !== optionalText(row[11])) {
      pieces.push(`COLLATE ${collation}`);
    }
    if (flag(row[3])) {
      pieces.push(`IDENTITY(${text(row[4]) || '1'}, ${text(row[5]) || '1'})`);
    }
    if (flag(row[12])) {
      pieces.push('ROWGUIDCOL');
    }
    const bound =
      column === period?.start.name ? 'start' : column === period?.end.name ? 'end' : undefined;
    if (period !== undefined && bound !== undefined) {
      pieces.push(
        `GENERATED ALWAYS AS ROW ${bound.toUpperCase()}${period[bound].hidden ? ' HIDDEN' : ''}`,
      );
    }
    pieces.push(flag(row[2]) ? 'NULL' : 'NOT NULL');
    const defaultName = optionalText(row[8]);
    const defaultValue = optionalText(row[9]);
    if (defaultValue !== undefined) {
      pieces.push(
        `${defaultName === undefined ? '' : `CONSTRAINT ${quoteIdentifier(defaultName)} `}DEFAULT ${defaultValue}`,
      );
    }
    return pieces.join(' ');
  });
}

/** PRIMARY KEY and UNIQUE constraints with the index kind behind them. */
export async function keyConstraintLines(
  read: MssqlRowReader,
  name: string,
  object = TABLE_ID,
): Promise<string[]> {
  const rows = await read(
    `SELECT kc.name, kc.type, i.type_desc, c.name, ic.is_descending_key, kc.is_system_named
     FROM sys.key_constraints kc
     JOIN sys.indexes i ON i.object_id = kc.parent_object_id AND i.index_id = kc.unique_index_id
     JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
     JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
     WHERE kc.parent_object_id = ${object} AND ic.is_included_column = 0
     ORDER BY CASE WHEN kc.type = 'PK' THEN 0 ELSE 1 END, kc.name, ic.key_ordinal`,
    [name],
  );
  const constraints = new Map<string, { kind: string; named: boolean; columns: string[] }>();
  for (const row of rows) {
    const constraint = text(row[0]);
    let entry = constraints.get(constraint);
    if (entry === undefined) {
      const kind = `${text(row[1]).trim() === 'PK' ? 'PRIMARY KEY' : 'UNIQUE'} ${text(row[2])}`;
      entry = { kind, named: !flag(row[5]), columns: [] };
      constraints.set(constraint, entry);
    }
    entry.columns.push(`${quoteIdentifier(text(row[3]))}${flag(row[4]) ? ' DESC' : ''}`);
  }
  return [...constraints.entries()].map(
    ([constraint, entry]) =>
      `${named(constraint, entry.named)}${entry.kind} (${entry.columns.join(', ')})`,
  );
}

export async function checkLines(
  read: MssqlRowReader,
  name: string,
  object = TABLE_ID,
): Promise<string[]> {
  const rows = await read(
    `SELECT name, definition, is_system_named FROM sys.check_constraints
     WHERE parent_object_id = ${object} ORDER BY name`,
    [name],
  );
  return rows.map((row) => `${named(text(row[0]), !flag(row[2]))}CHECK ${text(row[1])}`);
}

/** Indexes that no constraint owns: CREATE … INDEX with included columns and filters. */
async function indexStatements(
  read: MssqlRowReader,
  table: TableRef,
  qualified: string,
): Promise<string[]> {
  const rows = await read(
    `SELECT i.name, i.is_unique, i.type_desc, i.filter_definition, c.name,
            ic.is_descending_key, ic.is_included_column, i.type
     FROM sys.indexes i
     JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
     JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
     WHERE i.object_id = OBJECT_ID(@p1) AND i.is_primary_key = 0 AND i.is_unique_constraint = 0
       AND i.type IN (1, 2, 5, 6) AND i.is_hypothetical = 0
     ORDER BY i.name, ic.is_included_column,
              CASE WHEN ic.key_ordinal = 0 THEN ic.index_column_id ELSE ic.key_ordinal END`,
    [objectName(table)],
  );
  const indexes = new Map<
    string,
    { head: string; keys: string[]; included: string[]; where?: string; columnstore: boolean }
  >();
  for (const row of rows) {
    const name = text(row[0]);
    let entry = indexes.get(name);
    if (entry === undefined) {
      const type = Number(row[7]);
      const columnstore = type === 5 || type === 6;
      const kind = text(row[2]).replace(/ COLUMNSTORE$/u, '');
      const where = optionalText(row[3]);
      entry = {
        head: `CREATE ${flag(row[1]) ? 'UNIQUE ' : ''}${kind}${columnstore ? ' COLUMNSTORE' : ''} INDEX ${quoteIdentifier(name)} ON ${qualified}`,
        keys: [],
        included: [],
        columnstore,
        ...(where === undefined ? {} : { where }),
      };
      indexes.set(name, entry);
    }
    const column = quoteIdentifier(text(row[4]));
    if (flag(row[6]) && !entry.columnstore) {
      entry.included.push(column);
    } else {
      entry.keys.push(`${column}${flag(row[5]) ? ' DESC' : ''}`);
    }
  }
  return [...indexes.values()].map((entry) => {
    // A clustered columnstore index covers the whole table and names no columns.
    const keys =
      entry.columnstore && entry.head.startsWith('CREATE CLUSTERED')
        ? ''
        : ` (${entry.keys.join(', ')})`;
    const include = entry.included.length === 0 ? '' : ` INCLUDE (${entry.included.join(', ')})`;
    return `${entry.head}${keys}${include}${entry.where === undefined ? '' : ` WHERE ${entry.where}`}`;
  });
}

/** The descriptions of a table and its columns, as `sp_addextendedproperty` calls. */
async function descriptionStatements(
  read: MssqlRowReader,
  table: { schema: string; name: string },
): Promise<string[]> {
  const rows = await read(
    `SELECT c.name, CAST(ep.value AS nvarchar(max))
     FROM sys.extended_properties ep
     LEFT JOIN sys.columns c ON c.object_id = ep.major_id AND c.column_id = ep.minor_id
     WHERE ep.class = 1 AND ep.major_id = OBJECT_ID(@p1) AND ep.name = @p2
     ORDER BY ep.minor_id`,
    [objectName(table), DESCRIPTION],
  );
  return rows.map((row) => describeSql(table, optionalText(row[0]), text(row[1])));
}

/** `EXEC sp_addextendedproperty` of a table's or a column's description. */
export function describeSql(
  table: { schema: string; name: string },
  column: string | undefined,
  description: string,
  procedure = 'sp_addextendedproperty',
): string {
  const target = [
    `N'SCHEMA', ${quoteString(table.schema)}`,
    `N'TABLE', ${quoteString(table.name)}`,
    ...(column === undefined ? [] : [`N'COLUMN', ${quoteString(column)}`]),
  ];
  const value = procedure === 'sp_dropextendedproperty' ? '' : `, ${quoteString(description)}`;
  return `EXEC ${procedure} ${quoteString(DESCRIPTION)}${value}, ${target.join(', ')}`;
}

/** Views, routines and triggers exactly as they were created. */
async function moduleDefinition(read: MssqlRowReader, object: ObjectRef): Promise<string> {
  const [row] = await read(
    `SELECT o.object_id, OBJECT_DEFINITION(o.object_id) FROM sys.objects o
     WHERE o.object_id = OBJECT_ID(@p1)`,
    [quoteTable({ schema: schemaOf(object), name: object.name })],
  );
  if (row === undefined) {
    throw new DbError('not-found', msg('{0}.{1} does not exist', schemaOf(object), object.name));
  }
  const definition = optionalText(row[1]);
  if (definition === undefined) {
    // Encrypted (WITH ENCRYPTION), or VIEW DEFINITION is not granted.
    throw new DbError(
      'permission-denied',
      msg('The server does not show the definition of {0}', object.name),
    );
  }
  return withoutSemicolon(definition);
}

async function sequenceDefinition(read: MssqlRowReader, object: ObjectRef): Promise<string> {
  const [row] = await read(
    `SELECT TYPE_NAME(s.user_type_id), CAST(s.start_value AS varchar(40)),
            CAST(s.increment AS varchar(40)), CAST(s.minimum_value AS varchar(40)),
            CAST(s.maximum_value AS varchar(40)), s.is_cycling, s.is_cached,
            s.cache_size, s.precision, s.scale
     FROM sys.sequences s WHERE s.object_id = OBJECT_ID(@p1)`,
    [quoteTable({ schema: schemaOf(object), name: object.name })],
  );
  if (row === undefined) {
    throw new DbError('not-found', msg('{0}.{1} does not exist', schemaOf(object), object.name));
  }
  const type = text(row[0]);
  const typed =
    type === 'decimal' || type === 'numeric' ? `${type}(${text(row[8])}, ${text(row[9])})` : type;
  const cache = flag(row[6])
    ? row[7] === null || row[7] === undefined
      ? 'CACHE'
      : `CACHE ${text(row[7])}`
    : 'NO CACHE';
  return [
    `CREATE SEQUENCE ${quoteTable({ schema: schemaOf(object), name: object.name })} AS ${typed}`,
    `START WITH ${text(row[1])}`,
    `INCREMENT BY ${text(row[2])}`,
    `MINVALUE ${text(row[3])}`,
    `MAXVALUE ${text(row[4])}`,
    flag(row[5]) ? 'CYCLE' : 'NO CYCLE',
    cache,
  ].join(' ');
}

/** `CONSTRAINT [name] ` for a name the user chose, nothing for one the server made up. */
function named(name: string, chosen: boolean): string {
  return chosen ? `CONSTRAINT ${quoteIdentifier(name)} ` : '';
}

function withoutSemicolon(sql: string): string {
  return sql.replace(/;\s*$/u, '').trim();
}
