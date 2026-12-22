// A SQL Server table in the parts a dump (V5.2) writes at different places: foreign
// keys cannot be switched off for a load, so they come after the rows, with triggers. A
// system-versioned table becomes one after the rows too: until then its period columns are
// plain and take the values they had, and so does its history (V17.4).

import type { ObjectRef, TableRef } from '../../core/model/objects';
import type { MetadataReader, TableDump, TableRowsPlan, TypeDump } from '../driver';
import type { MssqlRowReader } from './catalog';
import { flag, optionalText, schemaOf, TABLE_TYPE_ID, text, TYPE_TEXT } from './catalog';
import {
  checkLines,
  columnLines,
  keyConstraintLines,
  readTemporal,
  tableParts,
  type Temporal,
  versioningOn,
} from './definitions';
import { quoteIdentifier, quoteTable } from './quote';

export async function readMssqlTableDump(
  read: MssqlRowReader,
  table: TableRef,
  reader: Pick<MetadataReader, 'listForeignKeys'>,
): Promise<TableDump> {
  const parts = await tableParts(read, table, reader);
  const { temporal } = parts;
  return {
    before: [],
    create: parts.create,
    after: [...parts.keys, ...parts.triggers],
    owns: parts.triggerNames.map((name) => ({
      kind: 'trigger' as const,
      schema: schemaOf(table),
      name,
      table: table.name,
    })),
    ...(temporal === undefined
      ? {}
      : {
          links: [
            {
              to: temporal.history,
              statements: startVersioning(table, temporal, true),
              // Its history is not in the dump: the server makes an empty one.
              otherwise: startVersioning(table, temporal, false),
            },
          ],
        }),
  };
}

/** Turns plain columns into the period of a system-versioned table. */
function startVersioning(table: TableRef, temporal: Temporal, named: boolean): string[] {
  const target = quoteTable({ schema: schemaOf(table), name: table.name });
  const { start, end } = temporal;
  return [
    `ALTER TABLE ${target} ADD PERIOD FOR SYSTEM_TIME (${quoteIdentifier(start.name)}, ${quoteIdentifier(end.name)})`,
    ...[start, end]
      .filter((column) => column.hidden)
      .map(
        (column) => `ALTER TABLE ${target} ALTER COLUMN ${quoteIdentifier(column.name)} ADD HIDDEN`,
      ),
    `ALTER TABLE ${target} SET (${versioningOn(temporal, named)})`,
  ];
}

/** The rows of a system-versioned table go in with their period, versioning off meanwhile. */
export async function readMssqlRowsPlan(
  read: MssqlRowReader,
  table: TableRef,
): Promise<TableRowsPlan> {
  const temporal = await readTemporal(read, table);
  if (temporal === undefined) {
    return {};
  }
  const target = quoteTable({ schema: schemaOf(table), name: table.name });
  return {
    writable: [temporal.start.name, temporal.end.name],
    open: [
      `ALTER TABLE ${target} SET (SYSTEM_VERSIONING = OFF)`,
      `ALTER TABLE ${target} DROP PERIOD FOR SYSTEM_TIME`,
    ],
    close: startVersioning(table, temporal, true),
  };
}

/**
 * Alias types (`CREATE TYPE Phone FROM varchar(20)`) and, with a whole schema, table types,
 * which procedures take as parameters. CLR types come with their assembly and are left out.
 */
export async function readMssqlTypeDumps(
  read: MssqlRowReader,
  scope: { readonly schema?: string },
  tables?: readonly string[],
): Promise<TypeDump[]> {
  const schema = schemaOf(scope);
  const rows = await read(
    `SELECT c.name, c.is_table_type, c.is_nullable, ${TYPE_TEXT}
     FROM sys.types c
     LEFT JOIN sys.types t ON t.user_type_id = c.system_type_id
     WHERE c.is_user_defined = 1 AND c.is_assembly_type = 0 AND c.schema_id = SCHEMA_ID(@p1)
     ORDER BY c.is_table_type, c.name`,
    [schema],
  );
  const used = tables === undefined ? undefined : await typesOfColumns(read, schema, tables);
  const dumps: TypeDump[] = [];
  for (const row of rows) {
    const name = text(row[0]);
    const qualified = quoteTable({ schema, name });
    const drop = `DROP TYPE IF EXISTS ${qualified}`;
    if (flag(row[1])) {
      if (used === undefined) {
        const lines = [
          ...(await columnLines(read, qualified, TABLE_TYPE_ID)),
          ...(await keyConstraintLines(read, qualified, TABLE_TYPE_ID)),
          ...(await checkLines(read, qualified, TABLE_TYPE_ID)),
        ];
        dumps.push({
          name,
          create: `CREATE TYPE ${qualified} AS TABLE (\n${lines.map((line) => `  ${line}`).join(',\n')}\n)`,
          drop,
        });
      }
      continue;
    }
    if (used?.has(name) !== false) {
      dumps.push({
        name,
        create: `CREATE TYPE ${qualified} FROM ${text(row[3])} ${flag(row[2]) ? 'NULL' : 'NOT NULL'}`,
        drop,
      });
    }
  }
  return dumps;
}

/** The alias types of the schema that columns of the tables have. */
async function typesOfColumns(
  read: MssqlRowReader,
  schema: string,
  tables: readonly string[],
): Promise<Set<string>> {
  const wanted = new Set(tables);
  const rows = await read(
    `SELECT DISTINCT o.name, y.name
     FROM sys.columns c
     JOIN sys.tables o ON o.object_id = c.object_id
     JOIN sys.types y ON y.user_type_id = c.user_type_id
     WHERE o.schema_id = SCHEMA_ID(@p1) AND y.schema_id = o.schema_id AND y.is_user_defined = 1`,
    [schema],
  );
  return new Set(rows.filter((row) => wanted.has(text(row[0]))).map((row) => text(row[1])));
}

/** `ALTER SEQUENCE … RESTART WITH` the next number; an identity goes on by itself. */
export async function readMssqlSequencePositions(
  read: MssqlRowReader,
  sequences: readonly ObjectRef[],
): Promise<string[]> {
  if (sequences.length === 0) {
    return [];
  }
  const [server] = await read("SELECT CAST(SERVERPROPERTY('ProductMajorVersion') AS int)");
  // Before SQL Server 2017 the catalog does not tell a new sequence from one used once.
  const last =
    Number(server?.[0]) >= 14
      ? 's.last_used_value'
      : 'CASE WHEN s.current_value <> s.start_value THEN s.current_value END';
  const statements: string[] = [];
  for (const sequence of sequences) {
    const target = quoteTable({ schema: schemaOf(sequence), name: sequence.name });
    const [row] = await read(
      `SELECT CAST(${last} AS varchar(40)), CAST(s.increment AS varchar(40)),
              CAST(s.minimum_value AS varchar(40)), CAST(s.maximum_value AS varchar(40)), s.is_cycling
       FROM sys.sequences s WHERE s.object_id = OBJECT_ID(@p1)`,
      [target],
    );
    const next = nextNumber(row ?? []);
    if (next !== undefined) {
      statements.push(`ALTER SEQUENCE ${target} RESTART WITH ${next}`);
    }
  }
  return statements;
}

function nextNumber(row: readonly unknown[]): bigint | undefined {
  const [last, step, min, max] = row.slice(0, 4).map((value) => optionalText(value));
  if (last === undefined || step === undefined || min === undefined || max === undefined) {
    return undefined;
  }
  const next = BigInt(last) + BigInt(step);
  if (next >= BigInt(min) && next <= BigInt(max)) {
    return next;
  }
  // At its end: one that cycles starts over, any other has nothing left to give.
  return flag(row[4]) ? BigInt(BigInt(step) > 0n ? min : max) : undefined;
}
