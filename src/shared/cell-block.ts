// The cells picked in a grid as rectangles (V18.2): a drag makes one, Ctrl+click adds more.
// The page sends them, the host copies, sums up and fills them, so both read them here.

/** Rows `top`…`bottom` of the given result columns, in the order they are on screen. */
export interface CellBlock {
  readonly top: number;
  readonly bottom: number;
  readonly columns: readonly number[];
}

/** Rectangles one selection may be made of; far more than anyone clicks together. */
export const MAX_CELL_BLOCKS = 1000;

export interface PickedCells {
  /** The rows with a picked cell, top to bottom. */
  readonly rows: readonly number[];
  /** Per entry of `rows`, the columns picked in that row. */
  readonly cells: readonly ReadonlySet<number>[];
}

/** The picked cells row by row, however the blocks lie; a cell in two blocks counts once. */
export function pickedCells(blocks: readonly CellBlock[]): PickedCells {
  const byRow = new Map<number, Set<number>>();
  for (const block of blocks) {
    for (let row = block.top; row <= block.bottom; row++) {
      let columns = byRow.get(row);
      if (columns === undefined) {
        columns = new Set();
        byRow.set(row, columns);
      }
      for (const column of block.columns) {
        columns.add(column);
      }
    }
  }
  const rows = [...byRow.keys()].sort((a, b) => a - b);
  return { rows, cells: rows.map((row) => byRow.get(row) ?? new Set<number>()) };
}

/** The rows with a picked cell, top to bottom. */
export function rowsOf(blocks: readonly CellBlock[]): number[] {
  const rows = new Set<number>();
  for (const block of blocks) {
    for (let row = block.top; row <= block.bottom; row++) {
      rows.add(row);
    }
  }
  return [...rows].sort((a, b) => a - b);
}

/** How many rows the blocks cover together, without listing them: a block may be a million rows. */
export function rowsCovered(blocks: readonly CellBlock[]): number {
  const spans = blocks
    .filter((block) => block.bottom >= block.top)
    .map((block) => ({ top: block.top, bottom: block.bottom }))
    .sort((a, b) => a.top - b.top);
  let count = 0;
  let end = -1;
  for (const span of spans) {
    const from = Math.max(span.top, end + 1);
    if (span.bottom >= from) {
      count += span.bottom - from + 1;
      end = span.bottom;
    }
  }
  return count;
}
