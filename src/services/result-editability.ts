// Works out whether a result can be edited in place (V2.1). Reads the statement and
// asks the server about the one table it names; any failure means "read-only",
// never an error, because being unable to edit must not break showing the rows.

import { errorMessage } from '../core/errors';
import {
  findByName,
  readOnlyResult,
  resolveEditability,
  type ResultEdit,
} from '../core/model/editability';
import type { ForeignKey, ObjectScope, TableRef } from '../core/model/objects';
import { parseSelectSource } from '../core/sql/select-source';
import type { SqlSyntax } from '../core/sql/tokenizer';
import type { Logger } from '../core/logging/logger';
import type { MetadataReader } from '../drivers/driver';
import type { DriverId } from '../shared/connection';

export interface EditabilityContext {
  readonly metadata: MetadataReader;
  readonly syntax: SqlSyntax;
  /** Names are `schema.table` (PostgreSQL) rather than `database.table`. */
  readonly schemas: boolean;
  readonly logger: Logger;
  /** The connection refuses every change, so nothing is editable whatever the query. */
  readonly readOnly?: boolean;
  /** For the types whose meaning depends on the database (Oracle's DATE). */
  readonly driver?: DriverId;
  /** The database the session was opened for, so reads of different ones never mix in the cache. */
  readonly database?: string | undefined;
}

/** The scope and name a table reference points at; parts are outermost first. */
export function tableRefOf(parts: readonly string[], schemas: boolean): TableRef | undefined {
  const name = parts.at(-1);
  if (name === undefined) {
    return undefined;
  }
  const qualifiers = parts.slice(0, -1);
  if (schemas) {
    // [database.]schema.table: the database must be the one the session is on (the
    // analysis checks that), so only the schema is used.
    const schema = qualifiers.at(-1);
    return schema === undefined ? { name } : { schema, name };
  }
  const database = qualifiers.at(-1);
  return database === undefined ? { name } : { database, name };
}

export async function analyzeEditability(
  context: EditabilityContext,
  sql: string,
  resultColumns: readonly string[],
): Promise<ResultEdit> {
  if (context.readOnly === true) {
    return readOnlyResult('connection-read-only');
  }
  if (context.driver === 'neo4j') {
    return readOnlyResult('graph');
  }
  if (context.driver === 'cassandra') {
    return readOnlyResult('wide-column');
  }
  const parsed = parseSelectSource(sql, context.syntax);
  if (!parsed.ok) {
    return readOnlyResult(parsed.refusal);
  }
  const ref = tableRefOf(parsed.source.tableParts, context.schemas);
  if (ref === undefined) {
    return readOnlyResult('complex');
  }
  try {
    const current = await context.metadata.currentScope?.(ref);
    const written = context.schemas ? parsed.source.tableParts.at(-3) : undefined;
    if (
      written !== undefined &&
      current?.database !== undefined &&
      written.toLowerCase() !== current.database.toLowerCase()
    ) {
      // SQL Server reads other databases too; the rows would be written into this one.
      return readOnlyResult('table-not-found');
    }
    // Reads name their database, so the cache keeps those of one connection apart.
    const database = ref.database ?? current?.database ?? context.database;
    const inDatabase: ObjectScope = database === undefined ? {} : { database };
    const schema =
      ref.schema === undefined
        ? current?.schema
        : await schemaNamed(context.metadata, ref.schema, database);
    const scope: ObjectScope = { ...inDatabase, ...(schema === undefined ? {} : { schema }) };
    const info = findByName(await context.metadata.listTables(scope), ref.name);
    if (info === undefined) {
      return readOnlyResult('table-not-found');
    }
    // Where names have no schema, one in the database of the editor stays as short as written.
    const named = ref.database ?? (context.schemas ? undefined : current?.database);
    const table: TableRef = {
      ...(named === undefined || (ref.database === undefined && named === context.database)
        ? {}
        : { database: named }),
      ...(schema === undefined ? {} : { schema }),
      name: info.name,
    };
    const inspected: TableRef = { ...scope, name: info.name };
    const columns = await context.metadata.listColumns(inspected);
    if (columns.length === 0) {
      return readOnlyResult('table-not-found');
    }
    // Unique keys matter only when there is no primary key.
    const uniqueKeys = columns.some((column) => column.primaryKey)
      ? []
      : await context.metadata.listUniqueKeys(inspected);
    const resolved = resolveEditability({
      table,
      kind: info.kind,
      columns,
      uniqueKeys,
      items: parsed.source.items,
      resultColumns,
      ...(context.driver === undefined ? {} : { driver: context.driver }),
    });
    if (!resolved.editable) {
      return resolved;
    }
    const foreignKeys = await foreignKeysOf(context, inspected);
    return {
      ...resolved,
      ...(current === undefined ? {} : { place: { written: ref, scope: current } }),
      ...(foreignKeys.length === 0 ? {} : { foreignKeys }),
    };
  } catch (error) {
    context.logger.debug(`Could not tell if the result is editable: ${errorMessage(error)}`);
    return readOnlyResult('failed');
  }
}

/**
 * The schema a written name means, found the way table names are: exactly, else regardless
 * of case. Oracle keeps unquoted names in upper case, so `shop.orders` is SHOP.ORDERS there.
 */
async function schemaNamed(
  metadata: MetadataReader,
  written: string,
  database: string | undefined,
): Promise<string> {
  const schemas = (await metadata.listSchemas(database)).map((name) => ({ name }));
  return findByName(schemas, written)?.name ?? written;
}

/** Foreign keys are a convenience: not being able to read them must not cost editing. */
async function foreignKeysOf(context: EditabilityContext, table: TableRef): Promise<ForeignKey[]> {
  try {
    return await context.metadata.listForeignKeys(table);
  } catch (error) {
    context.logger.debug(`Could not read the foreign keys: ${errorMessage(error)}`);
    return [];
  }
}
