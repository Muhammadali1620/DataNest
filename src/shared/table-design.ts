// The table designer's model: what the page edits and the host turns into DDL.
// Shared by both sides (D27), so the page and the host check a design by the same
// rules and never disagree about what can be saved.

import type { ColumnAttributes, TableOptions } from '../core/model/objects';
import { type DriverId, isSqlDriver, type SqlDriverId } from './connection';

export const DESIGN_LIMITS = {
  name: 256,
  type: 200,
  // An existing table must open whatever it holds: a long enum, a page of a comment.
  length: 65_535,
  defaultValue: 65_535,
  expression: 65_535,
  comment: 65_535,
  /** An engine, a collation, a row format or a number. */
  option: 100,
  columns: 1000,
  indexes: 200,
  foreignKeys: 200,
} as const;

export interface ColumnDesign {
  /** Stable within one designer session, so a renamed column is still the same one. */
  readonly id: string;
  /** The column's name in the database before this edit; absent for a new column. */
  readonly original?: string;
  readonly name: string;
  /** The type without its length: `varchar`, `int unsigned`, `timestamp with time zone`. */
  readonly type: string;
  /** What goes in parentheses after the type: `255`, `10,2`, `'a','b'`; empty for none. */
  readonly length: string;
  readonly nullable: boolean;
  /** The default as a SQL expression (`0`, `'new'`, `CURRENT_TIMESTAMP`); empty for none. */
  readonly defaultValue: string;
  readonly autoIncrement: boolean;
  readonly primaryKey: boolean;
  readonly comment: string;
  /** The column is computed: it has no default and does not number itself. */
  readonly generated?: ComputedDesign;
}

/** `GENERATED ALWAYS AS (expression)`, worked out on reading or stored with the row. */
export interface ComputedDesign {
  readonly expression: string;
  readonly stored: boolean;
}

/** The table's properties as edited; every value is a text typed or picked on the page. */
export interface TableOptionsDesign extends TableOptions {
  /** Rewrite the existing text columns in the table's collation as well. */
  readonly convertColumns?: boolean;
}

/** An index of the table, over columns of this design. */
export interface IndexDesign {
  readonly id: string;
  /** The index's name in the database before this edit; absent for a new index. */
  readonly original?: string;
  readonly name: string;
  /** Column ids in key order, so a renamed column stays in its index. */
  readonly columns: readonly string[];
  readonly unique: boolean;
}

export const REFERENTIAL_ACTIONS = [
  'NO ACTION',
  'RESTRICT',
  'CASCADE',
  'SET NULL',
  'SET DEFAULT',
] as const;

export type ReferentialAction = (typeof REFERENTIAL_ACTIONS)[number];

/** A foreign key from columns of this design to another table (or this one). */
export interface ForeignKeyDesign {
  readonly id: string;
  /** The constraint's name in the database before this edit; absent for a new key. */
  readonly original?: string;
  readonly name: string;
  /** Column ids of this table, in key order. */
  readonly columns: readonly string[];
  /** The referenced table, in this table's database; a schema may be given. */
  readonly targetSchema?: string;
  readonly targetTable: string;
  /** Column names of the referenced table, matched to `columns` by position. */
  readonly targetColumns: readonly string[];
  readonly onDelete: ReferentialAction;
  readonly onUpdate: ReferentialAction;
}

export interface TableDesign {
  readonly name: string;
  readonly comment: string;
  readonly columns: readonly ColumnDesign[];
  readonly indexes: readonly IndexDesign[];
  readonly foreignKeys: readonly ForeignKeyDesign[];
  /** Present where the database has them (`DesignerFeatures.tableOptions`). */
  readonly options?: TableOptionsDesign;
}

/**
 * What the designer keeps about an existing table besides the design: things it
 * shows but does not edit, and what ALTER needs to know to leave them intact.
 */
export interface TableBackground {
  /** The primary key constraint's own name, where the server has one (PostgreSQL). */
  readonly primaryKeyName?: string;
  /** Indexes the designer cannot express (expressions, partial, FULLTEXT, …): kept as they are. */
  readonly fixedIndexes: readonly {
    readonly name: string;
    readonly description: string;
    /** Its parts as the reader gives them: `note`, `note(10)`, an expression. */
    readonly columns?: readonly string[];
  }[];
  /** Computed columns the designer cannot edit on this database: shown, never changed. */
  readonly generatedColumns: readonly string[];
  /** What a column has besides the design, by its name in the database (MySQL). */
  readonly columnAttributes?: ReadonlyMap<string, ColumnAttributes>;
  /** SQLite: the columns of the primary key in key order, when the table has them otherwise. */
  readonly primaryKeyOrder?: readonly string[];
  /** SQLite: foreign keys checked only at COMMIT, by the names they were read with. */
  readonly deferredKeys?: readonly string[];
  /** Index names that stand behind a UNIQUE constraint (PostgreSQL) or are automatic (SQLite). */
  readonly constraintIndexes: readonly string[];
  /** SQLite: SQL of the indexes and triggers a rebuild must create again. */
  readonly rebuildSql: readonly string[];
  /** SQLite: CHECK constraints a rebuild must carry over (the designer does not edit them). */
  readonly checks?: readonly { readonly name: string; readonly expression: string }[];
  /** SQLite: what follows the column list (`WITHOUT ROWID`, `STRICT`), kept by a rebuild. */
  readonly tableOptions?: string;
}

/** The background of a table that does not exist yet. */
export const NO_BACKGROUND: TableBackground = {
  fixedIndexes: [],
  generatedColumns: [],
  constraintIndexes: [],
  rebuildSql: [],
};

/** What a driver's designer can do, so the page shows only what will work. */
export interface DesignerFeatures {
  readonly columnComments: boolean;
  readonly tableComment: boolean;
  /** Type names offered while typing; any other text is accepted too. */
  readonly types: readonly string[];
  /** Existing columns can change places (MySQL with AFTER, SQLite by a rebuild). */
  readonly reorder: boolean;
  /** A column can number itself (all but ClickHouse). */
  readonly autoIncrement: boolean;
  /** Tables can have foreign keys (all but ClickHouse). */
  readonly foreignKeys: boolean;
  /** An index can be unique (all but ClickHouse, whose indexes only skip data). */
  readonly uniqueIndexes: boolean;
  /** Computed columns can be added and edited (MySQL, MariaDB). */
  readonly computedColumns?: boolean;
  /** Engine, collation, row format and the next number are edited (MySQL, MariaDB). */
  readonly tableOptions?: boolean;
}

/** A new table leaves every property to the server. */
export const DEFAULT_TABLE_OPTIONS: TableOptions = {
  engine: '',
  collation: '',
  rowFormat: '',
  autoIncrement: '',
};

/** Row formats of InnoDB, MyISAM and Aria; the server says which ones an engine takes. */
export const ROW_FORMATS = [
  'DYNAMIC',
  'COMPACT',
  'COMPRESSED',
  'REDUNDANT',
  'FIXED',
  'PAGE',
] as const;

/** What may follow a length: `decimal(10,2) unsigned`, `time(3) with time zone`, `varchar(10)[]`. */
const TYPE_SUFFIX =
  /(?:\s+(?:(?:unsigned|zerofill|with|without|character|charset|collate|array)\b|\/\*)|(?<=\w)\s*\[).*$/i;

/** `varchar` + `255` → `varchar(255)`; a suffix stays after the parentheses. */
export function composeType(type: string, length: string): string {
  const base = type.trim();
  const inner = length.trim();
  if (inner === '') {
    return base;
  }
  const suffix = TYPE_SUFFIX.exec(base);
  if (suffix === null) {
    return `${base}(${inner})`;
  }
  return `${base.slice(0, suffix.index)}(${inner})${base.slice(suffix.index)}`;
}

/** The reverse of `composeType`: `decimal(10,2) unsigned` → `decimal unsigned` + `10,2`. */
export function splitType(full: string): { type: string; length: string } {
  const text = full.trim();
  // Oracle's INTERVAL DAY(2) TO SECOND(6) has two lengths in two places: it stays whole.
  if (/^interval\s+(year|day)\s*\(/iu.test(text)) {
    return { type: text, length: '' };
  }
  const open = text.indexOf('(');
  if (open === -1) {
    return { type: text, length: '' };
  }
  const close = matchingParen(text, open);
  if (close === -1) {
    return { type: text, length: '' };
  }
  const before = text.slice(0, open).trimEnd();
  const after = text.slice(close + 1).trim();
  return {
    type: after === '' ? before : `${before}${after.startsWith('[') ? '' : ' '}${after}`,
    length: text.slice(open + 1, close).trim(),
  };
}

/** The closing parenthesis of the one at `open`, skipping quoted enum values. */
function matchingParen(text: string, open: number): number {
  let depth = 0;
  let quoted = false;
  for (let index = open; index < text.length; index++) {
    const char = text[index];
    if (char === "'") {
      quoted = !quoted;
    } else if (!quoted && char === '(') {
      depth++;
    } else if (!quoted && char === ')') {
      depth--;
      if (depth === 0) {
        return index;
      }
    }
  }
  return -1;
}

export type DesignProblem =
  | { readonly kind: 'table-name' }
  | { readonly kind: 'no-columns' }
  | { readonly kind: 'column-name'; readonly column: string }
  | { readonly kind: 'duplicate-column'; readonly column: string }
  | { readonly kind: 'column-type'; readonly column: string }
  /** An index or key without a name, with a name taken twice, or without columns. */
  | { readonly kind: 'index-name'; readonly index: string }
  | { readonly kind: 'duplicate-index'; readonly index: string }
  | { readonly kind: 'index-columns'; readonly index: string }
  | { readonly kind: 'key-name'; readonly key: string }
  | { readonly kind: 'duplicate-key'; readonly key: string }
  | { readonly kind: 'key-columns'; readonly key: string }
  | { readonly kind: 'key-target'; readonly key: string }
  /** The referenced columns do not pair up with the key columns. */
  | { readonly kind: 'key-target-columns'; readonly key: string }
  | {
      readonly kind: 'auto-increment';
      readonly column: string;
      /** `type`: not an integer type; `key`: not (the only) primary key; `several`; `default`. */
      readonly reason: 'type' | 'key' | 'several' | 'default';
    }
  /** A computed column without an expression. */
  | { readonly kind: 'expression'; readonly column: string }
  /** A property that is not a plain name (engine, collation) or number (AUTO_INCREMENT). */
  | { readonly kind: 'table-option'; readonly option: keyof TableOptions };

const INTEGER_TYPES: Readonly<Record<SqlDriverId, ReadonlySet<string>>> = {
  mysql: new Set([
    'tinyint',
    'smallint',
    'mediumint',
    'int',
    'integer',
    'bigint',
    'tinyint unsigned',
    'smallint unsigned',
    'mediumint unsigned',
    'int unsigned',
    'integer unsigned',
    'bigint unsigned',
  ]),
  postgres: new Set(['smallint', 'integer', 'int', 'bigint', 'int2', 'int4', 'int8']),
  // Only INTEGER PRIMARY KEY is the rowid; INT or BIGINT would not auto-number.
  sqlite: new Set(['integer']),
  libsql: new Set(['integer']),
  influxdb: new Set(),
  // Nodes have no table designer; ids are strings.
  neo4j: new Set(),
  // Tables are made with CQL; the designer is not offered.
  cassandra: new Set(),
  // Labels and streams are not designed.
  loki: new Set(),
  mssql: new Set(['tinyint', 'smallint', 'int', 'bigint']),
  // Nothing numbers itself: rows have no identity, only a sorting key.
  clickhouse: new Set(),
  plugin: new Set(),
  // Identity columns: NUMBER, or INTEGER (NUMBER(38)).
  oracle: new Set(['number', 'integer']),
};

/**
 * Everything that stops a design from being saved, with the column it concerns
 * (by id). Names are compared without case: MySQL and SQLite treat `Id` and `id` as
 * one column, and a design that only PostgreSQL accepts helps nobody.
 */
export function designProblems(design: TableDesign, driver: DriverId): DesignProblem[] {
  const problems: DesignProblem[] = [];
  if (design.name.trim() === '') {
    problems.push({ kind: 'table-name' });
  }
  if (design.columns.length === 0) {
    problems.push({ kind: 'no-columns' });
  }
  const seen = new Set<string>();
  for (const column of design.columns) {
    const name = column.name.trim();
    if (name === '') {
      problems.push({ kind: 'column-name', column: column.id });
    } else if (seen.has(name.toLowerCase())) {
      problems.push({ kind: 'duplicate-column', column: column.id });
    }
    seen.add(name.toLowerCase());
    if (column.type.trim() === '') {
      problems.push({ kind: 'column-type', column: column.id });
    }
    if (column.generated?.expression.trim() === '') {
      problems.push({ kind: 'expression', column: column.id });
    }
  }
  problems.push(...autoIncrementProblems(design, driver));
  problems.push(...indexProblems(design));
  problems.push(...foreignKeyProblems(design));
  problems.push(...optionProblems(design));
  return problems;
}

/** Properties go into the SQL without quotes, so only names and digits may pass. */
function optionProblems(design: TableDesign): DesignProblem[] {
  const { options } = design;
  if (options === undefined) {
    return [];
  }
  const problems: DesignProblem[] = [];
  for (const option of ['engine', 'collation', 'rowFormat'] as const) {
    if (!/^\w*$/u.test(options[option].trim())) {
      problems.push({ kind: 'table-option', option });
    }
  }
  if (!/^\d{0,20}$/u.test(options.autoIncrement.trim())) {
    problems.push({ kind: 'table-option', option: 'autoIncrement' });
  }
  return problems;
}

/** Column ids that exist in the design; a reference to anything else is broken. */
function knownColumns(design: TableDesign): ReadonlySet<string> {
  return new Set(design.columns.map((column) => column.id));
}

/** True when a list of column ids is empty, repeats one, or names a missing column. */
function badColumnList(ids: readonly string[], known: ReadonlySet<string>): boolean {
  return ids.length === 0 || new Set(ids).size !== ids.length || ids.some((id) => !known.has(id));
}

function indexProblems(design: TableDesign): DesignProblem[] {
  const problems: DesignProblem[] = [];
  const known = knownColumns(design);
  const seen = new Set<string>();
  for (const index of design.indexes) {
    const name = index.name.trim().toLowerCase();
    if (name === '') {
      problems.push({ kind: 'index-name', index: index.id });
    } else if (seen.has(name)) {
      problems.push({ kind: 'duplicate-index', index: index.id });
    }
    seen.add(name);
    if (badColumnList(index.columns, known)) {
      problems.push({ kind: 'index-columns', index: index.id });
    }
  }
  return problems;
}

function foreignKeyProblems(design: TableDesign): DesignProblem[] {
  const problems: DesignProblem[] = [];
  const known = knownColumns(design);
  const seen = new Set<string>();
  for (const key of design.foreignKeys) {
    const name = key.name.trim().toLowerCase();
    if (name === '') {
      problems.push({ kind: 'key-name', key: key.id });
    } else if (seen.has(name)) {
      problems.push({ kind: 'duplicate-key', key: key.id });
    }
    seen.add(name);
    if (badColumnList(key.columns, known)) {
      problems.push({ kind: 'key-columns', key: key.id });
    }
    if (key.targetTable.trim() === '') {
      problems.push({ kind: 'key-target', key: key.id });
    } else if (
      key.targetColumns.length !== key.columns.length ||
      key.targetColumns.some((column) => column.trim() === '')
    ) {
      problems.push({ kind: 'key-target-columns', key: key.id });
    }
  }
  return problems;
}

/** The current names of columns given by id, in that order; unknown ids are skipped. */
export function columnNames(design: TableDesign, ids: readonly string[]): string[] {
  const byId = new Map(design.columns.map((column) => [column.id, column.name.trim()]));
  return ids.flatMap((id) => {
    const name = byId.get(id);
    return name === undefined ? [] : [name];
  });
}

function autoIncrementProblems(design: TableDesign, driver: DriverId): DesignProblem[] {
  const problems: DesignProblem[] = [];
  const auto = design.columns.filter(
    (column) => column.autoIncrement && column.generated === undefined,
  );
  const keys = design.columns.filter((column) => column.primaryKey);
  for (const [index, column] of auto.entries()) {
    const type = column.type.trim().toLowerCase().replace(/\s+/g, ' ');
    if (driver !== 'postgres' && index > 0) {
      problems.push({ kind: 'auto-increment', column: column.id, reason: 'several' });
    } else if (!isSqlDriver(driver) || !INTEGER_TYPES[driver].has(type)) {
      problems.push({ kind: 'auto-increment', column: column.id, reason: 'type' });
    } else if (
      (driver === 'mysql' && !column.primaryKey) ||
      ((driver === 'sqlite' || driver === 'libsql') && (!column.primaryKey || keys.length !== 1))
    ) {
      problems.push({ kind: 'auto-increment', column: column.id, reason: 'key' });
    } else if (
      (driver === 'postgres' || driver === 'mssql' || driver === 'oracle') &&
      column.defaultValue.trim() !== ''
    ) {
      // An identity column numbers itself; PostgreSQL and SQL Server refuse a default
      // next to it.
      problems.push({ kind: 'auto-increment', column: column.id, reason: 'default' });
    }
  }
  return problems;
}

/** The column every new table starts with: an auto-numbered primary key. */
export function newTableDesign(driver: DriverId, name = ''): TableDesign {
  return {
    name,
    comment: '',
    columns: [
      {
        id: 'new-1',
        name: 'id',
        type:
          driver === 'clickhouse'
            ? 'UInt64'
            : driver === 'oracle'
              ? 'NUMBER'
              : driver === 'mysql' || driver === 'mssql'
                ? 'int'
                : 'integer',
        length: '',
        nullable: false,
        defaultValue: '',
        // ClickHouse has no auto numbering: the key is filled by whoever inserts.
        autoIncrement: driver !== 'clickhouse',
        primaryKey: true,
        comment: '',
      },
    ],
    indexes: [],
    foreignKeys: [],
    ...(driver === 'mysql' ? { options: DEFAULT_TABLE_OPTIONS } : {}),
  };
}

/**
 * Drivers whose existing columns can change places (`DesignerFeatures.reorder`): MySQL
 * with AFTER, SQLite by a rebuild, ClickHouse with MODIFY … AFTER. The tree decides
 * the move buttons from it before any connection is asked; a test keeps it in line
 * with the drivers.
 */
export function canReorderColumns(driver: DriverId): boolean {
  return (
    driver === 'mysql' || driver === 'sqlite' || driver === 'libsql' || driver === 'clickhouse'
  );
}
