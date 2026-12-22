// Dumps tables, a database or a schema to a SQL script (V5.2). Everything is read
// in one read-only snapshot on a session of its own, rows stream from the server
// straight into the script, and the script is ordered so it loads into an empty
// database: types and sequences, tables, rows, then views, keys and triggers. A routine
// goes before the tables when it can or when they call it, and among the views otherwise.

import { DbError, errorMessage, isDbError } from '../core/errors';
import type { Logger } from '../core/logging/logger';
import type {
  ListedObjectKind,
  ObjectInfo,
  ObjectRef,
  ObjectScope,
  RelationKind,
  TableInfo,
  TableRef,
} from '../core/model/objects';
import type {
  Dialect,
  Driver,
  MetadataReader,
  Session,
  TableDump,
  TableRowsPlan,
} from '../drivers/driver';
import { ConnectionManager, type SessionTarget } from './connection-manager';
import {
  commentLine,
  type DumpPiece,
  orderPieces,
  RowBatcher,
  scriptStatement,
} from './dump-script';
import type { TextSink } from './file-sink';
import { isSpatialType } from '../core/geo/wkb';
import { exactLiteralOf } from './sql-literal';
import { msg } from '../core/user-message';

export type DumpContent = 'all' | 'structure' | 'data';

export interface DumpRequest {
  readonly target: SessionTarget;
  /** Where the relations live; also the scope of a whole-scope dump. */
  readonly scope: ObjectScope;
  /** Tables and views to dump. */
  readonly relations: readonly TableInfo[];
  /** Also the scope's routines, sequences, events and types: a whole database or schema. */
  readonly wholeScope: boolean;
  readonly content: DumpContent;
  /** DROP … IF EXISTS before each CREATE. */
  readonly dropFirst: boolean;
  readonly sink: TextSink;
  /** What the script says it was made from, e.g. `Local / shop`. */
  readonly source: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: DumpProgress) => void;
}

export interface DumpProgress {
  /** The table whose rows are being written. */
  readonly table?: string;
  /** Rows written so far, over all tables. */
  readonly rows: number;
  /** Tables whose rows are written, and how many there are. */
  readonly tablesDone: number;
  readonly tablesTotal: number;
}

/** An object left out because the server would not show its definition. */
export interface DumpSkip {
  readonly kind: ObjectRef['kind'];
  readonly name: string;
  readonly reason: string;
}

export interface DumpReport {
  /** Objects whose definition the server hid from this user (MySQL routines of others). */
  readonly skipped: readonly DumpSkip[];
  readonly tables: number;
  readonly views: number;
  /** Routines, sequences, events and types. */
  readonly objects: number;
  readonly rows: number;
  readonly durationMs: number;
}

export interface SqlDumperDeps {
  readonly manager: Pick<ConnectionManager, 'acquire' | 'release' | 'driverOf'>;
  readonly logger: Logger;
  readonly now?: () => Date;
}

/** Listed kinds a whole-scope dump writes, besides what comes with the tables. */
const ROUTINES: readonly ListedObjectKind[] = ['function', 'procedure'];

let nextDump = 1;

export class SqlDumper {
  private readonly manager: SqlDumperDeps['manager'];
  private readonly logger: Logger;
  private readonly now: () => Date;

  constructor(deps: SqlDumperDeps) {
    this.manager = deps.manager;
    this.logger = deps.logger.child('dump');
    this.now = deps.now ?? (() => new Date());
  }

  async dump(request: DumpRequest): Promise<DumpReport> {
    const started = this.now().getTime();
    const driver = await this.manager.driverOf(request.target.connectionId);
    const owner = ConnectionManager.taskOwner(`dump-${nextDump++}`);
    const session = await this.manager.acquire(owner, request.target);
    const cancel = (): void => {
      session.cancel().catch((error: unknown) => {
        this.logger.warn('Cancelling the dump query failed', error);
      });
    };
    request.signal?.addEventListener('abort', cancel);
    try {
      const { dump } = driver.dialect;
      await runEach(session, dump.prepare);
      await runEach(session, dump.beginSnapshot);
      try {
        const writer = new DumpWriter(driver, session, request, this.now());
        const counts = await writer.write();
        const report = { ...counts, durationMs: this.now().getTime() - started };
        this.logger.info(
          `Dumped ${report.tables} tables, ${report.views} views, ${report.rows} rows`,
        );
        return report;
      } finally {
        await runEach(session, dump.endSnapshot).catch((error: unknown) => {
          this.logger.warn('Ending the dump snapshot failed', error);
        });
      }
    } catch (error) {
      if (request.signal?.aborted === true) {
        throw new DbError('cancelled', msg('The dump was cancelled'));
      }
      throw error;
    } finally {
      request.signal?.removeEventListener('abort', cancel);
      await this.manager.release(owner);
    }
  }
}

/** A table of the dump; a partition may live in another schema than its parent. */
interface DumpTable extends TableInfo {
  readonly schema?: string;
}

/** A view or routine with everything the script says about it. */
interface Piece extends DumpPiece {
  readonly object: ObjectRef;
}

/** Writes one dump; holds the counts and the order of its sections. */
class DumpWriter {
  private readonly dialect: Dialect;
  private readonly metadata: MetadataReader;
  private tables: DumpTable[];
  private readonly views: TableInfo[];
  private readonly structure: boolean;
  private readonly data: boolean;
  private readonly plans = new Map<DumpTable, TableRowsPlan>();
  private headWritten = false;
  private rows = 0;
  private tablesDone = 0;
  private objects = 0;
  private readonly skipped: DumpSkip[] = [];

  constructor(
    private readonly driver: Driver,
    private readonly session: Session,
    private readonly request: DumpRequest,
    private readonly date: Date,
  ) {
    this.dialect = driver.dialect;
    this.metadata = session.metadata;
    this.tables = request.relations.filter((relation) => relation.kind === 'table');
    this.views = request.relations.filter((relation) => relation.kind === 'view');
    this.structure = request.content !== 'data';
    this.data = request.content !== 'structure';
  }

  async write(): Promise<Omit<DumpReport, 'durationMs'>> {
    const { dump } = this.dialect;
    const { request } = this;
    // Everything is read before the first line: what is dropped, and in which order, follows
    // from what is created.
    await this.readPlans();
    const tableDumps = new Map<DumpTable, TableDump>();
    if (this.structure) {
      for (const table of this.tables) {
        tableDumps.set(table, await this.metadata.getTableDump(this.ref(table)));
      }
    }
    const owned = new Set(
      [...tableDumps.values()].flatMap((parts) => parts.owns.map((object) => object.name)),
    );
    const types = this.structure
      ? await this.metadata.listTypeDumps(
          request.scope,
          request.wholeScope ? undefined : this.tables.map((table) => table.name),
        )
      : [];
    const objects = request.wholeScope ? await this.listObjects(owned) : [];
    const sequences = objects.filter((object) => object.kind === 'sequence');
    const events = objects.filter((object) => object.kind === 'event');
    const routines = await this.pieces(objects.filter((object) => ROUTINES.includes(object.kind)));
    const views = this.structure
      ? await this.pieces(
          this.views.map((view) => ({
            kind: 'view' as const,
            name: view.name,
            ...(view.materialized === true ? { materialized: true } : {}),
          })),
        )
      : [];
    const order = orderPieces(
      [...(dump.routinesFirst ? [] : routines), ...views],
      this.tables.map((table) => ({
        name: table.name,
        statements: tableDumps.get(table)?.create ?? [],
      })),
      this.driver.id,
    );
    const early = dump.routinesFirst ? routines : order.early;
    const { late } = order;

    await this.head();
    await this.statements(dump.header);

    if (this.structure && request.dropFirst) {
      await this.section('Drop what the script creates');
      await this.statements([
        // The other way round than they are created, so nothing is dropped from under another.
        ...this.dropPieces([...late].reverse()),
        ...this.tables.flatMap((table) => tableDumps.get(table)?.drop ?? []),
        ...dump.dropRelations(
          this.tables
            .filter((table) => tableDumps.get(table)?.drop === undefined)
            .map((table) => this.local(table)),
          'table',
        ),
        ...this.dropPieces([...early].reverse()),
        ...[...sequences, ...events].map((object) => dump.dropObject(this.localObject(object))),
        ...[...types].reverse().map((type) => type.drop),
      ]);
    }

    if (this.structure) {
      const { createSchema } = dump;
      if (createSchema !== undefined) {
        const schemas = new Set([
          ...(request.scope.schema === undefined ? [] : [request.scope.schema]),
          ...this.tables.flatMap((table) => table.schema ?? []),
        ]);
        await this.statements([...schemas].map(createSchema));
      }
      if (types.length > 0) {
        await this.section('Types');
        await this.statements(types.map((type) => type.create));
        this.objects += types.length;
      }
      // Defaults of columns and of arguments may name them, so they go before both.
      await this.writeObjects(sequences, 'Sequences', true);
      const before = [...tableDumps.values()].flatMap((parts) => parts.before);
      if (before.length > 0) {
        await this.section('Sequences of the tables');
        await this.statements(before);
      }
      await this.writePieces(early);
      for (const table of this.tables) {
        await this.section(`Table ${table.name}`);
        await this.statements(tableDumps.get(table)?.create ?? []);
      }
    }

    if (this.data) {
      await this.writeData(sequences);
    }

    if (this.structure) {
      const links = this.links(tableDumps);
      if (links.length > 0) {
        await this.section('Partitions and other ties between tables');
        await this.statements(links);
      }
      await this.writePieces(late);
      const after = this.tables.flatMap((table) => tableDumps.get(table)?.after ?? []);
      if (after.length > 0) {
        await this.section('Keys and triggers');
        await this.statements(after);
      }
      await this.writeObjects(events, 'Events');
    }

    await this.request.sink.write('\n');
    await this.statements(dump.footer);
    return {
      skipped: this.skipped,
      tables: this.tables.length,
      views: this.structure ? this.views.length : 0,
      objects: this.objects,
      rows: this.rows,
    };
  }

  /** How each table's rows travel; the partitions of a table come along with it. */
  private async readPlans(): Promise<void> {
    const { metadata } = this;
    if (metadata.rowsPlan === undefined) {
      return;
    }
    const { schema } = this.request.scope;
    const key = (table: { readonly name: string; readonly schema?: string }): string =>
      JSON.stringify([table.schema ?? schema ?? '', table.name]);
    const known = new Set(this.tables.map(key));
    const tables: DumpTable[] = [];
    const add = async (table: DumpTable): Promise<void> => {
      tables.push(table);
      const plan = await metadata.rowsPlan?.(this.ref(table));
      if (plan === undefined) {
        return;
      }
      this.plans.set(table, plan);
      for (const partition of plan.partitions ?? []) {
        if (!known.has(key(partition))) {
          known.add(key(partition));
          await add({
            name: partition.name,
            kind: 'table',
            ...(partition.schema === undefined || partition.schema === schema
              ? {}
              : { schema: partition.schema }),
          });
        }
      }
    };
    for (const table of this.tables) {
      await add(table);
    }
    this.tables = tables;
  }

  private links(tableDumps: ReadonlyMap<DumpTable, TableDump>): string[] {
    const { schema } = this.request.scope;
    return this.tables.flatMap((table) =>
      (tableDumps.get(table)?.links ?? []).flatMap((link) =>
        this.tables.some(
          (other) =>
            other.name === link.to.name &&
            (other.schema ?? schema) === (link.to.schema ?? other.schema ?? schema),
        )
          ? link.statements
          : (link.otherwise ?? []),
      ),
    );
  }

  /** The rows of every table, then the positions of the sequences behind them. */
  private async writeData(sequences: readonly ObjectInfo[]): Promise<void> {
    // A script that creates the tables creates them ready for the rows.
    const around = (part: 'open' | 'close'): string[] =>
      this.structure ? [] : this.tables.flatMap((table) => this.plans.get(table)?.[part] ?? []);
    const open = around('open');
    if (open.length > 0) {
      await this.section('Let the rows in');
      await this.statements(open);
    }
    for (const table of this.tables) {
      if (this.plans.get(table)?.skip !== true) {
        await this.writeRows(table);
      }
      this.tablesDone += 1;
    }
    const positions =
      (await this.metadata.sequencePositions?.(
        this.tables.map((table) => this.ref(table)),
        sequences.map((sequence) => this.objectRef(sequence)),
      )) ?? [];
    if (positions.length > 0) {
      await this.section('Where the sequences stand');
      await this.statements(positions);
    }
    const close = around('close');
    if (close.length > 0) {
      await this.section('Put the tables back');
      await this.statements(close);
    }
  }

  private async head(): Promise<void> {
    const { request } = this;
    const what =
      request.content === 'all'
        ? 'structure and data'
        : request.content === 'structure'
          ? 'structure only'
          : 'data only';
    this.headWritten = true;
    await request.sink.write(
      [
        commentLine('DataNest dump'),
        commentLine(`Source: ${request.source} (${this.driver.id})`),
        commentLine(`Made: ${this.date.toISOString()}`),
        commentLine(`Contents: ${what}`),
        ...this.skipped.map(skipLine),
        '\n',
      ].join(''),
    );
  }

  /** Routines, sequences and events of the scope; sequences a dumped table owns are left out. */
  private async listObjects(owned: ReadonlySet<string>): Promise<ObjectInfo[]> {
    const kinds = new Set(
      this.structure
        ? this.driver.capabilities.objectKinds.filter((kind) => kind !== 'trigger')
        : [],
    );
    if (this.metadata.sequencePositions !== undefined) {
      // Rows alone take the positions too; MariaDB has sequences the tree does not show.
      kinds.add('sequence');
    }
    const objects: ObjectInfo[] = [];
    for (const kind of kinds) {
      const listed = await this.metadata.listObjects(this.request.scope, kind);
      objects.push(...listed.filter((object) => kind !== 'sequence' || !owned.has(object.name)));
    }
    return objects;
  }

  private async writeObjects(
    objects: readonly ObjectInfo[],
    title: string,
    withoutOwner = false,
  ): Promise<void> {
    if (objects.length === 0) {
      return;
    }
    await this.section(title);
    for (const object of objects) {
      let statements = await this.readable(this.objectRef(object));
      if (statements === undefined) {
        continue;
      }
      if (withoutOwner) {
        // Its owner is not in this dump; the sequence is created on its own.
        statements = statements.filter((sql) => !/^ALTER\s+SEQUENCE\b/iu.test(sql.trim()));
      }
      await this.statements(statements);
      this.objects += 1;
    }
  }

  /** Definitions of views and routines; the ones the server hides are noted and left out. */
  private async pieces(objects: readonly Omit<ObjectRef, keyof ObjectScope>[]): Promise<Piece[]> {
    const pieces: Piece[] = [];
    if (!this.structure) {
      return pieces;
    }
    for (const object of objects) {
      const statements = await this.readable(this.objectRef(object));
      if (statements !== undefined) {
        pieces.push({
          kind: object.kind === 'view' ? 'view' : 'routine',
          name: object.name,
          statements,
          object: this.localObject(object),
        });
      }
    }
    return pieces;
  }

  /** DROP … IF EXISTS in the given order; views in a row share a statement. */
  private dropPieces(pieces: readonly Piece[]): string[] {
    const { dump } = this.dialect;
    return runsOf(pieces, (piece) =>
      piece.kind === 'view' ? relationKind(piece.object) : undefined,
    ).flatMap(({ key, items }) =>
      key === undefined
        ? items.map((piece) => dump.dropObject(piece.object))
        : dump.dropRelations(
            items.map((piece) => piece.object),
            key,
          ),
    );
  }

  private async writePieces(pieces: readonly Piece[]): Promise<void> {
    for (const { key, items } of runsOf(pieces, (piece) => piece.kind)) {
      await this.section(key === 'view' ? 'Views' : 'Functions and procedures');
      for (const piece of items) {
        await this.statements(piece.statements);
        this.objects += key === 'view' ? 0 : 1;
      }
    }
  }

  private async writeRows(table: DumpTable): Promise<void> {
    const { dump } = this.dialect;
    const ref = this.ref(table);
    const structure = await this.metadata.describeTable(ref);
    const plan = this.plans.get(table);
    const columns = structure.columns.filter(
      (column) => !column.generated || plan?.writable?.includes(column.name) === true,
    );
    if (columns.length === 0) {
      return;
    }
    const quotedTable = this.dialect.quoteTable(this.local(table));
    const quotedColumns = columns.map((column) => this.dialect.quoteIdentifier(column.name));
    const identity = columns.some((column) => column.autoIncrement);
    const spatial = columns.map((column) => isSpatialType(column.dataType));
    await this.section(`Rows of ${table.name}`);
    const batcher = new RowBatcher();
    const flush = async (rows: string[]): Promise<void> => {
      if (rows.length > 0) {
        await this.statements([dump.insert(quotedTable, quotedColumns, rows, identity)]);
      }
    };
    const select = `SELECT ${quotedColumns.join(', ')} FROM ${plan?.from ?? this.dialect.quoteTable(ref)}`;
    for await (const event of this.session.execute(select)) {
      if (event.kind !== 'rows') {
        continue;
      }
      this.checkCancelled();
      for (const row of event.rows) {
        const tuple = `(${columns.map((_column, index) => exactLiteralOf(this.dialect, row[index] ?? null, spatial[index])).join(', ')})`;
        const full = batcher.add(tuple);
        if (full !== undefined) {
          await flush(full);
        }
      }
      this.rows += event.rows.length;
      this.request.onProgress?.({
        table: table.name,
        rows: this.rows,
        tablesDone: this.tablesDone,
        tablesTotal: this.tables.length,
      });
    }
    await flush(batcher.take());
    const resetSequence = dump.resetSequence;
    if (resetSequence !== undefined && this.metadata.sequencePositions === undefined) {
      const sequenced = columns.filter(
        (column) => column.autoIncrement || /\bnextval\s*\(/iu.test(column.defaultExpression ?? ''),
      );
      await this.statements(
        sequenced.map((column) => resetSequence(this.local(table), column.name)),
      );
    }
  }

  /**
   * The definition, or undefined when the server hides it from this user: the dump
   * goes on without the object, and says so at the top of the script and in the report.
   */
  private async readable(object: ObjectRef): Promise<string[] | undefined> {
    try {
      return await this.metadata.getDefinition(object);
    } catch (error) {
      if (!isDbError(error) || error.code !== 'permission-denied') {
        throw error;
      }
      const skip = { kind: object.kind, name: object.name, reason: errorMessage(error) };
      this.skipped.push(skip);
      if (this.headWritten) {
        await this.request.sink.write(skipLine(skip));
      }
      return undefined;
    }
  }

  private checkCancelled(): void {
    if (this.request.signal?.aborted === true) {
      throw new DbError('cancelled', msg('The dump was cancelled'));
    }
  }

  private async section(title: string): Promise<void> {
    await this.request.sink.write(`\n${commentLine(title)}`);
  }

  private async statements(statements: readonly string[]): Promise<void> {
    const portable = this.dialect.dump.portable ?? ((sql: string) => sql);
    for (const sql of statements) {
      this.checkCancelled();
      await this.request.sink.write(scriptStatement(portable(sql), this.driver.id));
    }
  }

  /** The relation as the session reads it. */
  private ref(relation: DumpTable): TableRef {
    const { schema = this.request.scope.schema } = relation;
    return {
      ...this.request.scope,
      ...(schema === undefined ? {} : { schema }),
      name: relation.name,
    };
  }

  /**
   * The relation as the script names it: without the database, so the script loads
   * into whichever database it is run on. The schema stays, schemas are part of it.
   */
  private local(relation: DumpTable): TableRef {
    const { schema = this.request.scope.schema } = relation;
    return schema === undefined ? { name: relation.name } : { schema, name: relation.name };
  }

  private objectRef(object: Omit<ObjectRef, keyof ObjectScope>): ObjectRef {
    return { ...this.request.scope, ...object };
  }

  private localObject(object: Omit<ObjectRef, keyof ObjectScope>): ObjectRef {
    const { schema } = this.request.scope;
    return schema === undefined ? { ...object } : { schema, ...object };
  }
}

function skipLine({ kind, name, reason }: DumpSkip): string {
  return commentLine(`Skipped ${kind} ${name}: ${reason}`);
}

function relationKind(object: ObjectRef): RelationKind {
  return object.materialized === true ? 'materialized-view' : 'view';
}

/** Neighbours with the same key, together. */
function runsOf<T, K>(items: readonly T[], keyOf: (item: T) => K): { key: K; items: T[] }[] {
  const runs: { key: K; items: T[] }[] = [];
  for (const item of items) {
    const key = keyOf(item);
    const last = runs.at(-1);
    if (last !== undefined && last.key === key) {
      last.items.push(item);
    } else {
      runs.push({ key, items: [item] });
    }
  }
  return runs;
}

async function runEach(session: Session, statements: readonly string[]): Promise<void> {
  for (const sql of statements) {
    for await (const _event of session.execute(sql)) {
      // Setup statements return nothing worth reading.
    }
  }
}
