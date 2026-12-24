// Query results live here, in the extension host, and the webview asks for the
// rows it can see (ARCHITECTURE.md D6). Keeping them out of the webview is what
// makes a large result set cheap to display.

import { type Disposable, toDisposable } from '../core/disposable';
import type { ResultEdit } from '../core/model/editability';
import type { SessionTarget } from './connection-manager';
import type { ResultColumn } from '../drivers/driver';
import type { ChangePlan } from './change-sql';
import { type SortDirection, sortRows, sortRowsPaused } from '../shared/cell-compare';
import { type PauseOptions, runStepsPaused } from '../shared/merge-sort';
import type { TableFilter } from '../shared/table-filter';
import { findRowsPaused, type SearchHits } from '../shared/cell-search';
import type { CellBlock } from '../shared/cell-block';
import { type CellSummary, summarySteps } from '../shared/cell-summary';
import {
  type CellChange,
  type ChangedCell,
  PendingEdits,
  type PendingRow,
  type ResultRow,
  type RowMark,
} from './pending-edits';

export type { CellChange, ChangedCell, PendingRow, ResultRow };

/** A page of a table view, so the panel can offer Prev/Next and a count. */
export interface ResultPage {
  /** Rows skipped before this page. */
  readonly offset: number;
  /** Rows one page holds. */
  readonly pageSize: number;
  /** Rows the whole table has, when counting succeeded. */
  readonly totalRows?: number;
  /** True when `totalRows` is the server's estimate, not a count. */
  readonly approximate?: boolean;
}

/** How a result is currently ordered; absent means "as the server returned it". */
export interface ResultSort {
  readonly column: number;
  readonly direction: SortDirection;
}

export interface ResultSummary {
  readonly id: string;
  /** The document whose run produced this result. */
  readonly documentUri: string;
  /** The statement as it was sent, for the result tab's title and tooltip. */
  readonly statement: string;
  /** Offset of the statement in its document, so an error can be pointed at. */
  readonly statementStart: number;
  readonly columns: readonly ResultColumn[];
  readonly rowCount: number;
  /** True when the row limit stopped the read before the end. */
  readonly truncated: boolean;
  /** Rows an INSERT/UPDATE/DELETE reported, when the server said. */
  readonly affectedRows?: number;
  readonly durationMs: number;
  /** Set instead of rows when the statement failed. */
  readonly error?: ResultError;
  /** Set once the user sorted the result in the grid. */
  readonly sort?: ResultSort;
  /** Set for a table view, which is paged rather than scrolled to the end. */
  readonly page?: ResultPage;
  /** Running the statement again may change data, so nothing re-reads it on its own (V17.4). */
  readonly changesData?: boolean;
  /** The server-side filter a table view was read with. */
  readonly filter?: TableFilter;
  /** Whether rows can be edited in place; absent for statements that return no rows. */
  readonly edit?: ResultEdit;
  /** Where the rows came from, so edits can be saved through the same session. */
  readonly origin?: ResultOrigin;
  /** Cells changed in rows that exist on the server; zero when nothing waits to be saved. */
  readonly changedCells: number;
  /** New rows waiting to be inserted; the grid shows them after the server's rows. */
  readonly insertedRows: number;
  /** Rows marked for deletion. */
  readonly deletedRows: number;
  /** Grows with every change to the pending edits, so a page can tell its rows went stale. */
  readonly revision: number;
  /** A pinned result stays: a re-run, the per-document limit and the memory budget leave it alone (V12.5). */
  readonly pinned: boolean;
  /** Brought back after an editor restart: the statement is known, the rows are not (V13.12). */
  readonly restored?: boolean;
}

export interface ResultError {
  readonly code: string;
  readonly message: string;
  /** Character offset of the problem inside the statement, when known. */
  readonly position?: number;
}

/** The connection and session owner that produced a result. */
export interface ResultOrigin {
  readonly target: SessionTarget;
  /** The `ConnectionManager` owner key of the session that ran the statement. */
  readonly owner: string;
  /** Which server that session talked to, as `ConnectionManager.serverOf` names it. */
  readonly server?: string;
  /** Where the session stood after its `USE` and the like (see session-places.ts). */
  readonly place?: number;
  /** The statement ran inside a transaction the user had open. */
  readonly inTransaction?: boolean;
}

/** A result with its rows; only the store sees this whole object. */
interface StoredResult extends Omit<
  ResultSummary,
  | 'changedCells'
  | 'insertedRows'
  | 'deletedRows'
  | 'revision'
  | 'pinned'
  | 'columns'
  | 'rowCount'
  | 'truncated'
> {
  // These change when saved edits are re-read from the server.
  columns: readonly ResultColumn[];
  rowCount: number;
  truncated: boolean;
  /** Rows in the order they are shown. */
  rows: ResultRow[];
  /** The order the server returned, so sorting can be undone. */
  original: readonly ResultRow[];
  sort?: ResultSort;
  /** Pending changes, keyed by the row object so sorting cannot move them. */
  readonly pending: PendingEdits;
  /** Grows with every sort request, so a slow sort that was overtaken is not applied. */
  sortTicket: number;
  /** Grows with every search, so a newer one stops the one still running. */
  searchTicket: number;
  /** Grows with every summary of a selection, for the same reason (V10.2.4). */
  summaryTicket: number;
  pinned: boolean;
}

export interface ResultWindow {
  readonly offset: number;
  readonly rows: ResultRow[];
  /** Rows shown in all (server rows, then new ones), so the grid can size its scrollbar. */
  readonly rowCount: number;
  /** Pending changes inside this window; `rows` already show the changed values. */
  readonly changes: ChangedCell[];
  /** Which rows of the window are new or marked for deletion. */
  readonly states: RowMark[];
}

/** A tab remembered across a restart: only what is needed to run the statement again. */
export interface RestoredResult {
  readonly documentUri: string;
  readonly statement: string;
  readonly statementStart: number;
  readonly target: SessionTarget;
  readonly pinned: boolean;
}

export interface NewResult {
  readonly documentUri: string;
  readonly statement: string;
  readonly statementStart: number;
  readonly columns: readonly ResultColumn[];
  readonly rows: ResultRow[];
  readonly truncated: boolean;
  readonly affectedRows?: number;
  readonly durationMs: number;
  readonly error?: ResultError;
  readonly page?: ResultPage;
  /** Running the statement again may change data, so nothing re-reads it on its own (V17.4). */
  readonly changesData?: boolean;
  readonly filter?: TableFilter;
  /** An order the server already applied (a table view); the rows are not re-sorted. */
  readonly sort?: ResultSort;
  readonly edit?: ResultEdit;
  readonly origin?: ResultOrigin;
}

/**
 * Where a new result goes among its document's results. Without one it is appended.
 * A result with unsaved changes is never replaced: dropping it would lose the edits, so
 * the new result is appended beside it instead.
 */
export type Placement =
  { readonly replace: string } | { readonly replaceAll: true } | { readonly after: string };

/** How many results of one document are kept; older ones are dropped. */
export const MAX_RESULTS_PER_DOCUMENT = 20;

/**
 * How many results a document's re-runs push aside are remembered (V12.5). They leave the
 * tabs but can be brought back from the history; they are the first to go when memory is short.
 */
export const MAX_HISTORY_PER_DOCUMENT = 10;

/**
 * Cells all results together may hold — about a gigabyte of ordinary values. Twenty
 * runs of a million rows would otherwise take the extension host down; past this,
 * the oldest results go first (V9.1).
 */
export const MAX_KEPT_CELLS = 20_000_000;

export interface ResultStoreOptions {
  /** Cells kept across all results; `MAX_KEPT_CELLS` by default. */
  readonly maxCells?: number;
  /** Which server an owner's session talks to; kept with every result that session read. */
  readonly serverOf?: (owner: string) => string | undefined;
  /** How a long sort or search lets the host breathe; tests make it deterministic. */
  readonly sortPause?: PauseOptions;
}

/**
 * Results of every document, newest last. A document keeps only its most recent
 * runs, and all documents together only so many cells, so a long editing session
 * cannot grow without bound.
 */
export class ResultStore {
  private readonly results = new Map<string, StoredResult>();
  private readonly byDocument = new Map<string, string[]>();
  /** Results pushed aside by a re-run, oldest first, per document (V12.5). */
  private readonly archive = new Map<string, StoredResult[]>();
  private readonly listeners = new Set<(documentUri: string) => void>();
  private readonly maxCells: number;
  private readonly sortPause: PauseOptions | undefined;
  private readonly serverOf: (owner: string) => string | undefined;
  /** Which result took the place of a replaced one, so a page can follow its active tab. */
  private readonly successors = new Map<string, string>();
  /** Results whose edits are being saved right now. */
  private readonly held = new Set<string>();
  private nextId = 1;

  constructor(options: ResultStoreOptions = {}) {
    this.maxCells = options.maxCells ?? MAX_KEPT_CELLS;
    this.sortPause = options.sortPause;
    this.serverOf = options.serverOf ?? (() => undefined);
  }

  get size(): number {
    return this.results.size;
  }

  /** Stores a result and returns its summary; the id is unique for the session. */
  add(result: NewResult, placement?: Placement): ResultSummary {
    const id = `result-${this.nextId++}`;
    const stored: StoredResult = {
      id,
      documentUri: result.documentUri,
      statement: result.statement,
      statementStart: Math.max(0, Math.trunc(result.statementStart)),
      columns: result.columns,
      rows: result.rows,
      original: [...result.rows],
      pending: new PendingEdits(),
      sortTicket: 0,
      searchTicket: 0,
      summaryTicket: 0,
      pinned: false,
      rowCount: result.rows.length,
      truncated: result.truncated,
      ...(result.affectedRows === undefined ? {} : { affectedRows: result.affectedRows }),
      durationMs: result.durationMs,
      ...(result.error === undefined ? {} : { error: result.error }),
      ...(result.page === undefined ? {} : { page: result.page }),
      ...(result.changesData === true ? { changesData: true } : {}),
      ...(result.filter === undefined ? {} : { filter: result.filter }),
      ...(result.sort === undefined ? {} : { sort: result.sort }),
      ...(result.edit === undefined ? {} : { edit: result.edit }),
      ...(result.origin === undefined ? {} : { origin: this.placed(result.origin) }),
    };
    this.results.set(id, stored);
    const ids = this.byDocument.get(result.documentUri) ?? [];
    this.place(ids, id, placement);
    this.enforceLimit(ids, id);
    this.byDocument.set(result.documentUri, ids);
    const trimmed = this.trimToBudget(id);
    this.notify(result.documentUri);
    for (const documentUri of trimmed) {
      if (documentUri !== result.documentUri) {
        this.notify(documentUri);
      }
    }
    return summaryOf(stored);
  }

  /** The origin with the server its rows were read from, for a save that comes later. */
  private placed(origin: ResultOrigin): ResultOrigin {
    const server = origin.server ?? this.serverOf(origin.owner);
    return server === undefined ? origin : { ...origin, server };
  }

  /**
   * Puts back a tab remembered before the editor restarted (V13.12): the statement and
   * where it ran, no rows. Running it replaces it with a real result.
   */
  addRestored(result: RestoredResult): ResultSummary {
    const id = `result-${this.nextId++}`;
    const stored: StoredResult = {
      id,
      documentUri: result.documentUri,
      statement: result.statement,
      statementStart: Math.max(0, Math.trunc(result.statementStart)),
      columns: [],
      rows: [],
      original: [],
      pending: new PendingEdits(),
      sortTicket: 0,
      searchTicket: 0,
      summaryTicket: 0,
      pinned: result.pinned,
      restored: true,
      rowCount: 0,
      truncated: false,
      durationMs: 0,
      origin: { target: result.target, owner: '' },
    };
    this.results.set(id, stored);
    const ids = this.byDocument.get(result.documentUri) ?? [];
    ids.push(id);
    this.enforceLimit(ids, id);
    this.byDocument.set(result.documentUri, ids);
    this.notify(result.documentUri);
    return summaryOf(stored);
  }

  /**
   * Drops the oldest unpinned results of a document until it is within the limit. The
   * result just added or brought back (`keep`) stays, and so does one with unsaved changes,
   * so a document full of pins or edits grows.
   */
  private enforceLimit(ids: string[], keep: string): void {
    while (ids.length > MAX_RESULTS_PER_DOCUMENT) {
      const at = ids.findIndex((other) => {
        const stored = this.results.get(other);
        return other !== keep && (stored === undefined || (!stored.pinned && !hasPending(stored)));
      });
      if (at === -1) {
        return;
      }
      const [dropped] = ids.splice(at, 1);
      if (dropped !== undefined) {
        this.results.delete(dropped);
      }
    }
  }

  /** Puts a new id into a document's list, dropping what the placement replaces. */
  private place(ids: string[], id: string, placement: Placement | undefined): void {
    // Running a restored tab itself (`explicit`) fills it in even when it is pinned; a run
    // elsewhere in the document leaves a pinned one alone, like any pinned result (V12.5).
    const droppable = (other: string, explicit = false): boolean => {
      const stored = this.results.get(other);
      return (
        stored !== undefined &&
        !hasPending(stored) &&
        (!stored.pinned || (explicit && stored.restored === true))
      );
    };
    const drop = (other: string): void => {
      const stored = this.results.get(other);
      this.results.delete(other);
      this.rememberSuccessor(other, id);
      if (stored?.restored === true) {
        // Nothing to bring back from the history: the run that fills the tab keeps its pin.
        const fresh = this.results.get(id);
        if (stored.pinned && fresh !== undefined) {
          fresh.pinned = true;
        }
      } else if (stored !== undefined) {
        this.remember(stored);
      }
    };
    if (placement !== undefined && 'replaceAll' in placement) {
      const kept = ids.filter((other) => !droppable(other) || other === id);
      for (const other of ids) {
        if (droppable(other) && other !== id) {
          drop(other);
        }
      }
      ids.splice(0, ids.length, ...kept, id);
      return;
    }
    if (placement !== undefined && 'replace' in placement) {
      const at = ids.indexOf(placement.replace);
      if (at !== -1 && droppable(placement.replace, true)) {
        drop(placement.replace);
        ids.splice(at, 1, id);
        return;
      }
    }
    if (placement !== undefined && 'after' in placement) {
      const at = ids.indexOf(placement.after);
      if (at !== -1) {
        ids.splice(at + 1, 0, id);
        return;
      }
    }
    ids.push(id);
  }

  private rememberSuccessor(old: string, replacement: string): void {
    this.successors.set(old, replacement);
    if (this.successors.size > 200) {
      const first = this.successors.keys().next().value;
      if (first !== undefined) {
        this.successors.delete(first);
      }
    }
  }

  /** The result that replaced this one in place, if it was replaced. */
  successorOf(id: string): string | undefined {
    return this.successors.get(id);
  }

  /**
   * Drops the oldest results until all of them fit the cell budget, and returns the
   * documents that lost one. The newest result always stays, however big, and so does
   * any result with unsaved changes (dropping it would throw the user's edits away) or a pin.
   */
  private trimToBudget(newest: string): Set<string> {
    const touched = new Set<string>();
    let cells = 0;
    for (const stored of this.results.values()) {
      cells += cellsOf(stored);
    }
    for (const stored of this.archivedInOrder()) {
      cells += cellsOf(stored);
    }
    // The history is the cheapest thing to lose: it is not on screen.
    for (const stored of this.archivedInOrder()) {
      if (cells <= this.maxCells) {
        break;
      }
      const left = (this.archive.get(stored.documentUri) ?? []).filter((other) => other !== stored);
      if (left.length === 0) {
        this.archive.delete(stored.documentUri);
      } else {
        this.archive.set(stored.documentUri, left);
      }
      cells -= cellsOf(stored);
      touched.add(stored.documentUri);
    }
    // Map order is insertion order, so this walks from the oldest result.
    for (const [id, stored] of this.results) {
      if (cells <= this.maxCells) {
        break;
      }
      if (id === newest || hasPending(stored) || stored.pinned) {
        continue;
      }
      this.results.delete(id);
      cells -= cellsOf(stored);
      const ids = this.byDocument.get(stored.documentUri) ?? [];
      const left = ids.filter((other) => other !== id);
      if (left.length === 0) {
        this.byDocument.delete(stored.documentUri);
      } else {
        this.byDocument.set(stored.documentUri, left);
      }
      touched.add(stored.documentUri);
    }
    return touched;
  }

  get(id: string): ResultSummary | undefined {
    const stored = this.results.get(id);
    return stored === undefined ? undefined : summaryOf(stored);
  }

  /** Summaries of every stored result, the newest first (V12.4). */
  list(): ResultSummary[] {
    return [...this.results.values()].map(summaryOf).reverse();
  }

  /** Summaries of a document's results, oldest first. */
  forDocument(documentUri: string): ResultSummary[] {
    return (this.byDocument.get(documentUri) ?? []).flatMap((id) => {
      const stored = this.results.get(id);
      return stored === undefined ? [] : [summaryOf(stored)];
    });
  }

  /**
   * The rows the grid asked for. A range outside the result is not an error: the
   * webview may ask for a window that a newer, shorter result no longer has.
   */
  window(id: string, offset: number, limit: number): ResultWindow | undefined {
    const stored = this.results.get(id);
    if (stored === undefined) {
      return undefined;
    }
    const total = stored.rows.length + stored.pending.insertedRows;
    const from = Math.max(0, Math.min(Math.trunc(offset), total));
    const to = Math.min(total, from + Math.max(0, Math.trunc(limit)));
    const insertable = (column: number): boolean => {
      const edit = stored.edit;
      const info = edit?.editable === true ? edit.columns[column] : undefined;
      return info !== undefined && info !== null;
    };
    const overlaid = stored.pending.overlay(
      stored.rows,
      from,
      to,
      stored.columns.length,
      insertable,
    );
    return { offset: from, rowCount: total, ...overlaid };
  }

  /** The row shown at an index, as the server returned it (without pending changes). */
  rowAt(id: string, index: number): ResultRow | undefined {
    return this.results.get(id)?.rows[index];
  }

  /** True when the index is past the server's rows, i.e. a row waiting to be inserted. */
  isInsertedRow(id: string, index: number): boolean {
    const stored = this.results.get(id);
    return (
      stored !== undefined &&
      index >= stored.rows.length &&
      stored.pending.insertedRow(index - stored.rows.length) !== undefined
    );
  }

  isDeletedRow(id: string, index: number): boolean {
    const stored = this.results.get(id);
    const row = stored?.rows[index];
    return row !== undefined && stored?.pending.isDeleted(row) === true;
  }

  /** The pending change of one cell, if any. */
  changeAt(id: string, index: number, column: number): CellChange | undefined {
    const stored = this.results.get(id);
    if (stored === undefined) {
      return undefined;
    }
    const fresh = stored.pending.insertedRow(index - stored.rows.length);
    if (index >= stored.rows.length) {
      return fresh?.get(column);
    }
    const row = stored.rows[index];
    return row === undefined ? undefined : stored.pending.changeOf(row, column);
  }

  /**
   * Records, or with `undefined` withdraws, the pending change of one cell, in a
   * server row or in a new one. False when there is no such cell.
   */
  setChange(id: string, index: number, column: number, change: CellChange | undefined): boolean {
    const stored = this.results.get(id);
    if (stored === undefined || column < 0 || column >= stored.columns.length) {
      return false;
    }
    let done: boolean;
    if (index >= stored.rows.length) {
      done = stored.pending.setInsertedChange(index - stored.rows.length, column, change);
    } else {
      const row = stored.rows[index];
      done = row !== undefined;
      if (row !== undefined) {
        stored.pending.setChange(row, column, change);
      }
    }
    if (done) {
      this.notify(stored.documentUri);
    }
    return done;
  }

  /** Queues a new row; returns where the grid shows it. */
  addRow(id: string, cells?: PendingRow): number | undefined {
    const stored = this.results.get(id);
    if (stored === undefined) {
      return undefined;
    }
    const index = stored.rows.length + stored.pending.addInserted(cells);
    this.notify(stored.documentUri);
    return index;
  }

  /**
   * Takes a row out of the result: a server row is marked for deletion (and can be
   * restored), a new row is simply dropped.
   */
  deleteRow(id: string, index: number): boolean {
    const stored = this.results.get(id);
    if (stored === undefined) {
      return false;
    }
    let done: boolean;
    if (index >= stored.rows.length) {
      done = stored.pending.removeInserted(index - stored.rows.length);
    } else {
      const row = stored.rows[index];
      done = row !== undefined;
      if (row !== undefined) {
        stored.pending.setDeleted(row, true);
      }
    }
    if (done) {
      this.notify(stored.documentUri);
    }
    return done;
  }

  /** Everything waiting to be saved, in the shape the SQL builder takes. */
  pendingPlan(id: string): Pick<ChangePlan, 'updates' | 'deletions' | 'insertions'> | undefined {
    const stored = this.results.get(id);
    if (stored === undefined) {
      return undefined;
    }
    return {
      updates: stored.pending.updates(stored.rows),
      deletions: stored.pending.deletions(stored.rows),
      insertions: stored.pending.insertions(),
    };
  }

  /**
   * Holds a result's edits while they are being saved (V17.4): the statements are already
   * built, and the re-read afterwards starts from a clean slate, so a change made in
   * between would be neither saved nor kept.
   */
  holdEdits(id: string): () => void {
    this.held.add(id);
    return () => {
      this.held.delete(id);
    };
  }

  areEditsHeld(id: string): boolean {
    return this.held.has(id);
  }

  /** Throws away every pending change of a result. */
  discardPending(id: string): boolean {
    const stored = this.results.get(id);
    if (stored === undefined) {
      return false;
    }
    stored.pending.clear();
    this.notify(stored.documentUri);
    return true;
  }

  /**
   * Withdraws the pending changes of some rows: cell edits go, a deletion mark is
   * lifted and a new row is dropped. The rows are named as the grid shows them.
   */
  revertRows(id: string, indexes: readonly number[]): boolean {
    const stored = this.results.get(id);
    if (stored === undefined) {
      return false;
    }
    const total = stored.rows.length + stored.pending.insertedRows;
    // Check them all first: a bad index must not leave the others half reverted.
    if (indexes.some((index) => index < 0 || index >= total)) {
      return false;
    }
    // Highest first, because dropping a new row moves the ones after it.
    for (const index of [...new Set(indexes)].sort((a, b) => b - a)) {
      if (index >= stored.rows.length) {
        stored.pending.removeInserted(index - stored.rows.length);
        continue;
      }
      const row = stored.rows[index];
      if (row === undefined) {
        continue;
      }
      stored.pending.setDeleted(row, false);
      for (let column = 0; column < row.length; column++) {
        if (stored.pending.changeOf(row, column) !== undefined) {
          stored.pending.setChange(row, column, undefined);
        }
      }
    }
    this.notify(stored.documentUri);
    return true;
  }

  /**
   * Swaps in freshly read rows after the changes were saved, dropping every pending
   * change. A sort the user had chosen is applied again to the new rows.
   */
  replaceRows(
    id: string,
    columns: readonly ResultColumn[],
    rows: ResultRow[],
    truncated: boolean,
  ): boolean {
    const stored = this.results.get(id);
    if (stored === undefined) {
      return false;
    }
    stored.columns = columns;
    stored.original = [...rows];
    stored.rows =
      stored.sort === undefined ? rows : sortRows(rows, stored.sort.column, stored.sort.direction);
    stored.rowCount = rows.length;
    stored.truncated = truncated;
    stored.pending.clear();
    this.notify(stored.documentUri);
    return true;
  }

  /** Takes the deletion mark off a server row. */
  restoreRow(id: string, index: number): boolean {
    const stored = this.results.get(id);
    const row = stored?.rows[index];
    if (stored === undefined || row === undefined) {
      return false;
    }
    stored.pending.setDeleted(row, false);
    this.notify(stored.documentUri);
    return true;
  }

  /**
   * Re-orders a result by one column, or restores the server's order when
   * `direction` is absent. Sorting happens over every row, not just the loaded
   * ones, which is the whole point of keeping rows in the host. A big result is
   * sorted in slices, so the host keeps answering meanwhile; undefined when the
   * result is gone, or when another sort or fresh rows overtook this one.
   */
  async sort(
    id: string,
    column: number,
    direction?: SortDirection,
  ): Promise<ResultSummary | undefined> {
    const stored = this.results.get(id);
    if (stored === undefined) {
      return undefined;
    }
    const ticket = ++stored.sortTicket;
    const source = stored.original;
    const rows =
      direction === undefined
        ? [...source]
        : await sortRowsPaused(source, column, direction, this.sortPause);
    if (
      this.results.get(id) !== stored ||
      stored.sortTicket !== ticket ||
      stored.original !== source
    ) {
      return undefined;
    }
    stored.rows = rows;
    if (direction === undefined) {
      delete stored.sort;
    } else {
      stored.sort = { column, direction };
    }
    this.notify(stored.documentUri);
    return summaryOf(stored);
  }

  /**
   * Rows containing the text, in the order they are shown. A big result is searched in
   * slices; a newer search of the same result, a sort or fresh rows end this one early,
   * and so does the result going away — all of which give undefined.
   */
  async search(id: string, text: string, limit?: number): Promise<SearchHits | undefined> {
    const stored = this.results.get(id);
    if (stored === undefined) {
      return undefined;
    }
    const ticket = ++stored.searchTicket;
    const rows = stored.rows;
    const stale = (): boolean =>
      this.results.get(id) !== stored || stored.searchTicket !== ticket || stored.rows !== rows;
    const hits = await findRowsPaused(rows, text, limit, { ...this.sortPause, stale });
    return hits === undefined || stale() ? undefined : hits;
  }

  /**
   * The totals of blocks of cells (which must not overlap) as shown — pending changes and new rows included
   * (V10.2.4). Worked out in slices like a search; a newer summary of the same result,
   * a sort, an edit or fresh rows end this one early, and give undefined.
   */
  async summarize(id: string, blocks: readonly CellBlock[]): Promise<CellSummary | undefined> {
    const stored = this.results.get(id);
    const wanted = blocks.filter((block) => block.bottom >= block.top);
    if (stored === undefined || wanted.length === 0) {
      return undefined;
    }
    const ticket = ++stored.summaryTicket;
    const { rows } = stored;
    const revision = stored.pending.revision;
    const stale = (): boolean =>
      this.results.get(id) !== stored ||
      stored.summaryTicket !== ticket ||
      stored.rows !== rows ||
      stored.pending.revision !== revision;
    const steps = summarySteps(
      (offset, count) => (stale() ? undefined : this.window(id, offset, count)?.rows),
      wanted.map((block) => ({
        top: Math.max(0, block.top),
        bottom: block.bottom,
        columns: block.columns.filter((column) => column >= 0 && column < stored.columns.length),
      })),
    );
    const summary = await runStepsPaused(steps, this.sortPause);
    return summary === undefined || stale() ? undefined : summary;
  }

  /** Pins a result, or lets go of the pin; false when there is no such result (V12.5). */
  pin(id: string, pinned = true): boolean {
    const stored = this.results.get(id);
    if (stored === undefined) {
      return false;
    }
    if (stored.pinned !== pinned) {
      stored.pinned = pinned;
      this.notify(stored.documentUri);
    }
    return true;
  }

  /**
   * Results that a re-run pushed aside, the newest first; of one document, or of all
   * when none is given (V12.5).
   */
  history(documentUri?: string): ResultSummary[] {
    const stored =
      documentUri === undefined
        ? this.archivedInOrder()
        : [...(this.archive.get(documentUri) ?? [])];
    return stored.map(summaryOf).reverse();
  }

  /** Brings a result back from the history as a tab at the end of its document's list. */
  restore(id: string): ResultSummary | undefined {
    for (const [documentUri, list] of this.archive) {
      const stored = list.find((candidate) => candidate.id === id);
      if (stored === undefined) {
        continue;
      }
      const left = list.filter((candidate) => candidate !== stored);
      if (left.length === 0) {
        this.archive.delete(documentUri);
      } else {
        this.archive.set(documentUri, left);
      }
      this.results.set(id, stored);
      const ids = this.byDocument.get(documentUri) ?? [];
      ids.push(id);
      this.enforceLimit(ids, id);
      this.byDocument.set(documentUri, ids);
      // Memory use did not grow: the result only moved from the history to the screen.
      this.notify(documentUri);
      return summaryOf(stored);
    }
    return undefined;
  }

  /** Puts a result into its document's history, keeping only the latest ones. */
  private remember(stored: StoredResult): void {
    const list = this.archive.get(stored.documentUri) ?? [];
    list.push(stored);
    while (list.length > MAX_HISTORY_PER_DOCUMENT) {
      list.shift();
    }
    this.archive.set(stored.documentUri, list);
  }

  /** Every remembered result, the oldest first. */
  private archivedInOrder(): StoredResult[] {
    return [...this.archive.values()].flat().sort((a, b) => idNumber(a.id) - idNumber(b.id));
  }

  /** Every row of a result, for exporting it to a file. */
  allRows(id: string): ResultRow[] | undefined {
    const stored = this.results.get(id);
    return stored === undefined ? undefined : [...stored.rows];
  }

  /** Drops every result of a document, e.g. when its editor closes. */
  clearDocument(documentUri: string): void {
    this.archive.delete(documentUri);
    const ids = this.byDocument.get(documentUri);
    if (ids === undefined) {
      return;
    }
    for (const id of ids) {
      this.results.delete(id);
    }
    this.byDocument.delete(documentUri);
    this.notify(documentUri);
  }

  clear(): void {
    const documents = [...this.byDocument.keys()];
    this.results.clear();
    this.byDocument.clear();
    this.archive.clear();
    for (const documentUri of documents) {
      this.notify(documentUri);
    }
  }

  /** Fires with the document whose results changed. */
  onDidChange(listener: (documentUri: string) => void): Disposable {
    this.listeners.add(listener);
    return toDisposable(() => this.listeners.delete(listener));
  }

  private notify(documentUri: string): void {
    for (const listener of [...this.listeners]) {
      listener(documentUri);
    }
  }
}

function idNumber(id: string): number {
  return Number(id.slice(id.lastIndexOf('-') + 1));
}

function cellsOf(stored: StoredResult): number {
  return stored.original.length * Math.max(1, stored.columns.length);
}

function hasPending(stored: StoredResult): boolean {
  const { pending } = stored;
  return pending.changedCells + pending.insertedRows + pending.deletedRows > 0;
}

function summaryOf(stored: StoredResult): ResultSummary {
  const {
    rows: _rows,
    original: _original,
    pending,
    sortTicket: _sort,
    searchTicket: _search,
    summaryTicket: _summary,
    ...summary
  } = stored;
  return {
    ...summary,
    changedCells: pending.changedCells,
    insertedRows: pending.insertedRows,
    deletedRows: pending.deletedRows,
    revision: pending.revision,
  };
}
