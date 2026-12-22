// A table's definition split for a dump (V5.2), and the types a dump needs first.
// Foreign keys become ALTER TABLE statements that run after every table is filled,
// so tables load in any order (cycles included) without turning checks off, which
// PostgreSQL allows only to superusers. Sequences of serial columns come first,
// because the column default names them.

import { DbError } from '../../core/errors';
import type { ObjectRef, TableRef } from '../../core/model/objects';
import type { TableDump, TableLink, TableRowsPlan, TypeDump } from '../driver';
import {
  columnComments,
  columnLines,
  constraintLines,
  foreignTable,
  indexStatements,
  optionalText,
  type PgRowReader,
  sequenceDefinition,
  text,
  triggersOf,
} from './definitions';
import { literal, quoteIdentifier } from './dialect';
import { postgresDump } from './dump';
import { quoteString, quoteTable } from './quote';
import { msg } from '../../core/user-message';

const DEFAULT_SCHEMA = 'public';

export async function readPgTableDump(read: PgRowReader, table: TableRef): Promise<TableDump> {
  const schema = table.schema ?? DEFAULT_SCHEMA;
  const rows = await read(
    `SELECT c.oid::text, c.relpersistence::text, obj_description(c.oid, 'pg_class'),
            CASE WHEN c.relkind = 'p' THEN pg_get_partkeydef(c.oid) END, c.relkind::text
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p', 'f')`,
    [schema, table.name],
  );
  const row = rows[0];
  if (row === undefined) {
    throw new DbError('not-found', msg('{0}.{1} does not exist', schema, table.name));
  }
  const oid = text(row[0]);
  const qualified = `${quoteIdentifier(schema)}.${quoteIdentifier(table.name)}`;

  const before: string[] = [];
  const ownedBy: string[] = [];
  const owns: ObjectRef[] = [];
  for (const sequence of await ownedSequences(read, oid)) {
    const [create, owner] = await sequenceDefinition(read, sequence.schema, sequence.name);
    if (create !== undefined) {
      before.push(create);
    }
    if (owner !== undefined) {
      ownedBy.push(owner);
    }
    owns.push({ kind: 'sequence', schema: sequence.schema, name: sequence.name });
  }

  const foreign = text(row[4]) === 'f' ? await foreignTable(read, oid) : undefined;
  const kind =
    foreign !== undefined ? 'FOREIGN TABLE' : text(row[1]) === 'u' ? 'UNLOGGED TABLE' : 'TABLE';
  const partition = optionalText(row[3]);
  const lines = [...(await columnLines(read, oid)), ...(await constraintLines(read, oid, false))];
  const create = [
    ...(foreign?.server ?? []),
    `CREATE ${kind} ${qualified} (\n${lines.map((line) => `  ${line}`).join(',\n')}\n)` +
      (partition === undefined ? '' : ` PARTITION BY ${partition}`) +
      (foreign === undefined ? '' : ` ${foreign.clause}`),
    ...ownedBy,
    ...(await indexStatements(read, oid)),
  ];
  const comment = optionalText(row[2]);
  if (comment !== undefined) {
    create.push(
      `COMMENT ON ${foreign === undefined ? 'TABLE' : 'FOREIGN TABLE'} ${qualified} IS ${literal(comment)}`,
    );
  }
  create.push(...(await columnComments(read, oid, qualified)));

  const keys = await foreignKeys(read, oid, qualified);
  const triggers = await triggersOf(read, oid);
  // A partition gets the keys and triggers of its parent again when it is attached.
  const own = [...keys, ...triggers].filter((part) => !part.inherited).map((part) => part.sql);
  const inherited = [...keys, ...triggers].filter((part) => part.inherited).map((part) => part.sql);
  const links = await parentLinks(read, oid, qualified, inherited);
  return {
    before,
    create,
    after: links.length === 0 ? [...own, ...inherited] : own,
    owns,
    ...(links.length === 0 ? {} : { links }),
    ...(foreign === undefined ? {} : { drop: `DROP FOREIGN TABLE IF EXISTS ${qualified}` }),
  };
}

/** CockroachDB has neither inheritance nor PostgreSQL's partitions or foreign tables. */
function inherits(read: PgRowReader): boolean {
  return read.server?.flavor !== 'cockroach';
}

/**
 * What makes the table a partition of another, or a child of the tables it inherits from.
 * It is created on its own, with every column and check, and joins them when it is filled:
 * so its rows, its index names and its own columns stay as they are.
 */
async function parentLinks(
  read: PgRowReader,
  oid: string,
  qualified: string,
  inherited: readonly string[],
): Promise<TableLink[]> {
  if (!inherits(read)) {
    return [];
  }
  const rows = await read(
    `SELECT pn.nspname, p.relname, pg_get_expr(c.relpartbound, c.oid)
     FROM pg_inherits i
     JOIN pg_class c ON c.oid = i.inhrelid
     JOIN pg_class p ON p.oid = i.inhparent
     JOIN pg_namespace pn ON pn.oid = p.relnamespace
     WHERE i.inhrelid = $1::oid
     ORDER BY i.inhseqno`,
    [oid],
  );
  return rows.map((row) => {
    const to = { schema: text(row[0]), name: text(row[1]) };
    const bound = optionalText(row[2]);
    return bound === undefined
      ? { to, statements: [`ALTER TABLE ${qualified} INHERIT ${quoteTable(to)}`] }
      : {
          to,
          statements: [`ALTER TABLE ${quoteTable(to)} ATTACH PARTITION ${qualified} ${bound}`],
          otherwise: inherited,
        };
  });
}

/** Where the rows of a table are, when they are not (only) in the table itself. */
export async function readPgRowsPlan(read: PgRowReader, table: TableRef): Promise<TableRowsPlan> {
  if (!inherits(read)) {
    return {};
  }
  const schema = table.schema ?? DEFAULT_SCHEMA;
  const rows = await read(
    `SELECT c.relkind::text, cn.nspname, child.relname
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     LEFT JOIN pg_inherits i ON i.inhparent = c.oid
     LEFT JOIN pg_class child ON child.oid = i.inhrelid
     LEFT JOIN pg_namespace cn ON cn.oid = child.relnamespace
     WHERE n.nspname = $1 AND c.relname = $2
     ORDER BY cn.nspname, child.relname`,
    [schema, table.name],
  );
  const children = rows.flatMap((row) => {
    const name = optionalText(row[2]);
    return name === undefined ? [] : [{ schema: text(row[1]), name }];
  });
  switch (text(rows[0]?.[0])) {
    case 'f':
      return { skip: true };
    case 'p':
      return { skip: true, partitions: children };
    default:
      // The rows of the tables that inherit from it are dumped with those.
      return children.length === 0
        ? {}
        : { from: `ONLY ${quoteTable({ schema, name: table.name })}` };
  }
}

/**
 * `setval` for the sequences that number columns of the tables and for the ones named. The
 * position is read, not guessed from the rows: a sequence may be ahead of them, count
 * downwards or fill several tables. One the user may not read is moved past the highest
 * value; one that was never used stays at its start.
 */
export async function readPgSequencePositions(
  read: PgRowReader,
  tables: readonly TableRef[],
  sequences: readonly ObjectRef[],
): Promise<string[]> {
  const statements: string[] = [];
  const position = async (
    sequence: TableRef,
    readable: boolean,
  ): Promise<readonly [string, boolean] | undefined> => {
    if (!readable) {
      return undefined;
    }
    const [row] = await read(
      `SELECT last_value::text, is_called, seqstart::text
       FROM ${quoteTable(sequence)}, pg_sequence WHERE seqrelid = $1::regclass`,
      [quoteTable(sequence)],
    );
    const value = text(row?.[0]);
    const called = row?.[1] === true;
    return value === '' || (!called && value === text(row?.[2])) ? undefined : [value, called];
  };
  const setval = (target: string, [value, called]: readonly [string, boolean]): string =>
    `SELECT pg_catalog.setval(${target}, ${value}, ${called ? 'true' : 'false'})`;

  for (const table of tables) {
    const rows = await read(
      `SELECT sn.nspname, s.relname, a.attname, has_sequence_privilege(s.oid, 'SELECT'),
              count(*) OVER (PARTITION BY a.attnum) = 1
       FROM pg_depend d
       JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S'
       JOIN pg_namespace sn ON sn.oid = s.relnamespace
       JOIN pg_class c ON c.oid = d.refobjid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = d.refobjsubid
       WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass
         AND d.deptype IN ('a', 'i') AND n.nspname = $1 AND c.relname = $2
       ORDER BY a.attnum, s.relname`,
      [table.schema ?? DEFAULT_SCHEMA, table.name],
    );
    const owner = { schema: table.schema ?? DEFAULT_SCHEMA, name: table.name };
    for (const row of rows) {
      const sequence = { schema: text(row[0]), name: text(row[1]) };
      const column = text(row[2]);
      const readable = row[3] === true;
      const at = await position(sequence, readable);
      if (at !== undefined) {
        // Asked for by its column: the server names the sequence of an identity itself.
        statements.push(
          setval(
            row[4] === true
              ? `pg_catalog.pg_get_serial_sequence(${quoteString(quoteTable(owner))}, ${quoteString(column)})`
              : quoteString(quoteTable(sequence)),
            at,
          ),
        );
      } else if (!readable && postgresDump.resetSequence !== undefined) {
        statements.push(postgresDump.resetSequence(owner, column));
      }
    }
  }
  for (const sequence of sequences) {
    const ref = { schema: sequence.schema ?? DEFAULT_SCHEMA, name: sequence.name };
    const [row] = await read(`SELECT has_sequence_privilege($1::text, 'SELECT')`, [
      quoteTable(ref),
    ]);
    const at = await position(ref, row?.[0] === true);
    if (at !== undefined) {
      statements.push(setval(quoteString(quoteTable(ref)), at));
    }
  }
  return statements;
}

/** Sequences a serial column of the table owns; identity columns make their own. */
async function ownedSequences(
  read: PgRowReader,
  oid: string,
): Promise<{ schema: string; name: string }[]> {
  const rows = await read(
    `SELECT sn.nspname, s.relname
     FROM pg_depend d
     JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S'
     JOIN pg_namespace sn ON sn.oid = s.relnamespace
     WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass
       AND d.refobjid = $1::oid AND d.deptype = 'a'
     ORDER BY s.relname`,
    [oid],
  );
  return rows.map((row) => ({ schema: text(row[0]), name: text(row[1]) }));
}

async function foreignKeys(
  read: PgRowReader,
  oid: string,
  qualified: string,
): Promise<{ sql: string; inherited: boolean }[]> {
  const rows = await read(
    // A key to a partitioned table is kept once more for each of its partitions; those
    // copies have a parent on this very table and belong to the server.
    `SELECT con.conname, pg_get_constraintdef(con.oid, true), con.conparentid <> 0
     FROM pg_constraint con
     WHERE con.conrelid = $1::oid AND con.contype = 'f'
       AND NOT EXISTS (SELECT 1 FROM pg_constraint up
                       WHERE up.oid = con.conparentid AND up.conrelid = con.conrelid)
     ORDER BY con.conname`,
    [oid],
  );
  return rows.map((row) => ({
    sql: `ALTER TABLE ${qualified} ADD CONSTRAINT ${quoteIdentifier(text(row[0]))} ${text(row[1])}`,
    inherited: row[2] === true,
  }));
}

/**
 * Enums, domains, composite types and ranges of a schema, or only those the named tables
 * use, directly or through another type (arrays included), each after the ones it is built
 * on. Types that belong to an extension come with the extension and are left out.
 */
export async function readPgTypeDumps(
  read: PgRowReader,
  schemaName: string | undefined,
  tables?: readonly string[],
): Promise<TypeDump[]> {
  const schema = schemaName ?? DEFAULT_SCHEMA;
  const rows = await read(
    `SELECT t.oid::text, t.typname, t.typtype::text,
            (SELECT string_agg(quote_literal(e.enumlabel), ', ' ORDER BY e.enumsortorder)
             FROM pg_enum e WHERE e.enumtypid = t.oid),
            format_type(t.typbasetype, t.typtypmod), t.typnotnull, t.typdefault,
            (SELECT string_agg('CONSTRAINT ' || quote_ident(con.conname) || ' ' ||
                               pg_get_constraintdef(con.oid, true), ' ' ORDER BY con.conname)
             FROM pg_constraint con WHERE con.contypid = t.oid AND con.contype = 'c')
     FROM pg_type t
     JOIN pg_namespace n ON n.oid = t.typnamespace
     LEFT JOIN pg_class c ON c.oid = t.typrelid
     WHERE n.nspname = $1 AND (t.typtype IN ('e', 'd', 'r') OR (t.typtype = 'c' AND c.relkind = 'c'))
       AND NOT EXISTS (SELECT 1 FROM pg_depend dep
                       WHERE dep.classid = 'pg_type'::regclass AND dep.objid = t.oid
                         AND dep.deptype = 'e')
     ORDER BY CASE t.typtype WHEN 'e' THEN 0 WHEN 'd' THEN 1 ELSE 2 END, t.typname`,
    [schema],
  );
  if (rows.length === 0) {
    return [];
  }
  const fields = await compositeFields(read, schema, rows);
  const ranges = await rangeSettings(read, rows);
  const built = await typeParts(read, rows);
  const types = new Map(
    rows.map((row) => {
      const oid = text(row[0]);
      const name = text(row[1]);
      const qualified = `${quoteIdentifier(schema)}.${quoteIdentifier(name)}`;
      const fallback = optionalText(row[6]);
      const checks = optionalText(row[7]);
      const kind = text(row[2]);
      const create =
        kind === 'e'
          ? `CREATE TYPE ${qualified} AS ENUM (${text(row[3])})`
          : kind === 'c'
            ? `CREATE TYPE ${qualified} AS (${(fields.get(oid) ?? []).join(', ')})`
            : kind === 'r'
              ? `CREATE TYPE ${qualified} AS RANGE (${ranges.get(oid) ?? ''})`
              : `CREATE DOMAIN ${qualified} AS ${text(row[4])}` +
                (fallback === undefined ? '' : ` DEFAULT ${fallback}`) +
                (row[5] === true ? ' NOT NULL' : '') +
                (checks === undefined ? '' : ` ${checks}`);
      return [
        oid,
        { name, create, drop: `DROP ${kind === 'd' ? 'DOMAIN' : 'TYPE'} IF EXISTS ${qualified}` },
      ] as const;
    }),
  );

  // Each after the ones it is built on.
  const ordered = new Set<string>();
  const add = (oid: string, path: readonly string[]): void => {
    if (ordered.has(oid) || path.includes(oid)) {
      return;
    }
    for (const part of built.get(oid) ?? []) {
      add(part, [...path, oid]);
    }
    ordered.add(oid);
  };
  const start =
    tables === undefined ? [...types.keys()] : await columnTypes(read, schema, tables, built);
  start.forEach((oid) => {
    add(oid, []);
  });
  return [...ordered].flatMap((oid) => types.get(oid) ?? []);
}

/** The element of an array type, the type itself otherwise. */
const ELEMENT = (type: string): string =>
  `COALESCE((SELECT NULLIF(el.typelem, 0) FROM pg_type el
             WHERE el.oid = ${type} AND el.typcategory = 'A'), ${type})`;

/** The types the columns of the tables have, in the order types are listed. */
async function columnTypes(
  read: PgRowReader,
  schema: string,
  tables: readonly string[],
  built: ReadonlyMap<string, readonly string[]>,
): Promise<string[]> {
  const rows = await read(
    `SELECT DISTINCT (${ELEMENT('a.atttypid')})::text
     FROM pg_attribute a
     JOIN pg_class c ON c.oid = a.attrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 AND c.relname = ANY($2::text[]) AND a.attnum > 0 AND NOT a.attisdropped`,
    [schema, [...tables]],
  );
  const used = new Set(rows.map((row) => text(row[0])));
  return [...built.keys()].filter((oid) => used.has(oid));
}

/** What each type is built on: the base of a domain, the fields of a composite type, … */
async function typeParts(
  read: PgRowReader,
  types: readonly (readonly unknown[])[],
): Promise<Map<string, string[]>> {
  const parts = new Map<string, string[]>(types.map((row) => [text(row[0]), []]));
  const rows = await read(
    `SELECT t.oid::text, (${ELEMENT('t.typbasetype')})::text
     FROM pg_type t WHERE t.oid = ANY($1::oid[]) AND t.typtype = 'd'
     UNION ALL
     SELECT t.oid::text, (${ELEMENT('a.atttypid')})::text
     FROM pg_type t JOIN pg_attribute a ON a.attrelid = t.typrelid
     WHERE t.oid = ANY($1::oid[]) AND t.typtype = 'c' AND a.attnum > 0 AND NOT a.attisdropped
     ${
       types.some((row) => text(row[2]) === 'r')
         ? `UNION ALL
     SELECT r.rngtypid::text, (${ELEMENT('r.rngsubtype')})::text
     FROM pg_range r WHERE r.rngtypid = ANY($1::oid[])`
         : ''
     }`,
    [[...parts.keys()]],
  );
  for (const row of rows) {
    parts.get(text(row[0]))?.push(text(row[1]));
  }
  return parts;
}

/** `name type COLLATE …` of every field, by the type's oid. */
async function compositeFields(
  read: PgRowReader,
  schema: string,
  types: readonly (readonly unknown[])[],
): Promise<Map<string, string[]>> {
  const fields = new Map<string, string[]>();
  if (!types.some((row) => text(row[2]) === 'c')) {
    return fields;
  }
  const rows = await read(
    `SELECT t.oid::text, a.attname, format_type(a.atttypid, a.atttypmod),
            (SELECT quote_ident(cn.nspname) || '.' || quote_ident(co.collname)
             FROM pg_collation co JOIN pg_namespace cn ON cn.oid = co.collnamespace
             WHERE co.oid = a.attcollation AND a.attcollation <> ft.typcollation)
     FROM pg_type t
     JOIN pg_namespace n ON n.oid = t.typnamespace
     JOIN pg_class c ON c.oid = t.typrelid AND c.relkind = 'c'
     JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
     JOIN pg_type ft ON ft.oid = a.atttypid
     WHERE n.nspname = $1
     ORDER BY t.oid, a.attnum`,
    [schema],
  );
  for (const row of rows) {
    const oid = text(row[0]);
    const collation = optionalText(row[3]);
    fields.set(oid, [
      ...(fields.get(oid) ?? []),
      `${quoteIdentifier(text(row[1]))} ${text(row[2])}${collation === undefined ? '' : ` COLLATE ${collation}`}`,
    ]);
  }
  return fields;
}

/** `SUBTYPE = …` and what else a range type sets, by the type's oid. */
async function rangeSettings(
  read: PgRowReader,
  types: readonly (readonly unknown[])[],
): Promise<Map<string, string>> {
  if (!types.some((row) => text(row[2]) === 'r')) {
    return new Map();
  }
  const rows = await read(
    // A canonical function takes the range itself, so it cannot be named before the type;
    // a difference function of the user's own may not be there yet either.
    `SELECT r.rngtypid::text, format_type(r.rngsubtype, NULL),
            (SELECT quote_ident(cn.nspname) || '.' || quote_ident(co.collname)
             FROM pg_collation co JOIN pg_namespace cn ON cn.oid = co.collnamespace
             WHERE co.oid = r.rngcollation AND r.rngcollation <> st.typcollation),
            (SELECT quote_ident(opn.nspname) || '.' || quote_ident(o.opcname)
             FROM pg_opclass o JOIN pg_namespace opn ON opn.oid = o.opcnamespace
             WHERE o.oid = r.rngsubopc AND NOT o.opcdefault),
            (SELECT quote_ident(pn.nspname) || '.' || quote_ident(p.proname)
             FROM pg_proc p JOIN pg_namespace pn ON pn.oid = p.pronamespace
             WHERE p.oid = r.rngsubdiff AND pn.nspname = 'pg_catalog')
     FROM pg_range r
     JOIN pg_type st ON st.oid = r.rngsubtype
     WHERE r.rngtypid = ANY($1::oid[])`,
    [types.map((row) => text(row[0]))],
  );
  return new Map(
    rows.map((row) => {
      const settings = [
        ['SUBTYPE', text(row[1])],
        ['COLLATION', optionalText(row[2])],
        ['SUBTYPE_OPCLASS', optionalText(row[3])],
        ['SUBTYPE_DIFF', optionalText(row[4])],
      ].flatMap(([name, value]) => (value === undefined ? [] : [`${name ?? ''} = ${value}`]));
      return [text(row[0]), settings.join(', ')];
    }),
  );
}
