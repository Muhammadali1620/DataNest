// Which cells are selected and where the keyboard moves next. Pure arithmetic on
// indexes: the grid draws whatever this says, and every rule is a unit test.

import { type CellBlock, MAX_CELL_BLOCKS } from '../../../../src/shared/cell-block';

export interface CellRef {
  readonly row: number;
  readonly column: number;
}

/**
 * A rectangle between the cell the user started from and the one they are on.
 * Keeping both ends (rather than a normalized box) is what makes shift+arrow
 * grow and shrink from the right side.
 */
export interface Selection {
  readonly anchor: CellRef;
  readonly focus: CellRef;
}

export interface Bounds {
  readonly rowCount: number;
  readonly columnCount: number;
}

export interface SelectionBox {
  readonly top: number;
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
}

export function selectionBox(selection: Selection): SelectionBox {
  return {
    top: Math.min(selection.anchor.row, selection.focus.row),
    bottom: Math.max(selection.anchor.row, selection.focus.row),
    left: Math.min(selection.anchor.column, selection.focus.column),
    right: Math.max(selection.anchor.column, selection.focus.column),
  };
}

export function isSelected(selection: Selection | undefined, row: number, column: number): boolean {
  return selection !== undefined && boxHas(selectionBox(selection), row, column);
}

export function isFocused(selection: Selection | undefined, row: number, column: number): boolean {
  return selection?.focus.row === row && selection.focus.column === column;
}

/** How many cells a rectangle covers. */
export function boxSize(box: SelectionBox): number {
  return (box.bottom - box.top + 1) * (box.right - box.left + 1);
}

/** How many cells the selection covers. */
export function selectionSize(selection: Selection): number {
  return boxSize(selectionBox(selection));
}

export function boxHas(box: SelectionBox, row: number, column: number): boolean {
  return row >= box.top && row <= box.bottom && column >= box.left && column <= box.right;
}

/** What is left of a rectangle without another one: up to four rectangles around the hole. */
export function withoutBox(box: SelectionBox, hole: SelectionBox): SelectionBox[] {
  const top = Math.max(box.top, hole.top);
  const bottom = Math.min(box.bottom, hole.bottom);
  const left = Math.max(box.left, hole.left);
  const right = Math.min(box.right, hole.right);
  if (top > bottom || left > right) {
    return [box];
  }
  return [
    { ...box, bottom: top - 1 },
    { top, bottom, left: box.left, right: left - 1 },
    { top, bottom, left: right + 1, right: box.right },
    { ...box, top: bottom + 1 },
  ].filter((part) => part.top <= part.bottom && part.left <= part.right);
}

/** The same cells as rectangles that do not overlap, so none is counted or copied twice. */
export function separateBoxes(boxes: readonly SelectionBox[]): SelectionBox[] {
  const done: SelectionBox[] = [];
  for (const box of boxes) {
    let parts = [box];
    for (const other of done) {
      parts = parts.flatMap((part) => withoutBox(part, other));
    }
    done.push(...parts);
  }
  return done;
}

/** Everything that is selected: the rectangle being worked on and those picked before it. */
export interface Picked {
  readonly active: Selection;
  readonly more: readonly SelectionBox[];
}

/**
 * Ctrl+click: a cell outside the selection starts a rectangle of its own beside the
 * others, a selected one is taken out. Undefined when nothing stays selected.
 */
export function togglePicked(
  picked: Picked | undefined,
  ref: CellRef,
  bounds: Bounds,
): Picked | undefined {
  const active = selectCell(ref, bounds);
  if (active === undefined || picked === undefined) {
    return active === undefined ? undefined : { active, more: [] };
  }
  const cell = selectionBox(active);
  const boxes = separateBoxes([...picked.more, selectionBox(picked.active)]);
  if (!boxes.some((box) => boxHas(box, cell.top, cell.left))) {
    return boxes.length >= MAX_CELL_BLOCKS ? picked : { active, more: boxes };
  }
  const left = boxes.flatMap((box) => withoutBox(box, cell));
  const last = left.at(-1);
  if (last === undefined) {
    return undefined;
  }
  return left.length > MAX_CELL_BLOCKS
    ? picked
    : {
        active: {
          anchor: { row: last.top, column: last.left },
          focus: { row: last.bottom, column: last.right },
        },
        more: left.slice(0, -1),
      };
}

/** The selection as the page outside the grid sees it; `columnAt` tells what a position shows. */
export function selectionInfo(
  picked: Picked,
  columnAt: (position: number) => number,
): SelectionInfo {
  const boxes =
    picked.more.length === 0
      ? [selectionBox(picked.active)]
      : separateBoxes([...picked.more, selectionBox(picked.active)]);
  const blocks = boxes.map((box) => ({
    top: box.top,
    bottom: box.bottom,
    columns: Array.from({ length: box.right - box.left + 1 }, (_, offset) =>
      columnAt(box.left + offset),
    ),
  }));
  const [first] = blocks;
  if (first !== undefined && blocks.length === 1) {
    return first;
  }
  const positions = new Set<number>();
  for (const box of boxes) {
    for (let position = box.left; position <= box.right; position++) {
      positions.add(position);
    }
  }
  return {
    top: Math.min(...boxes.map((box) => box.top)),
    bottom: Math.max(...boxes.map((box) => box.bottom)),
    columns: [...positions].sort((a, b) => a - b).map(columnAt),
    blocks,
  };
}

function clampRef(ref: CellRef, bounds: Bounds): CellRef {
  return {
    row: Math.max(0, Math.min(ref.row, bounds.rowCount - 1)),
    column: Math.max(0, Math.min(ref.column, bounds.columnCount - 1)),
  };
}

/** A selection of exactly one cell, kept inside the grid. */
export function selectCell(ref: CellRef, bounds: Bounds): Selection | undefined {
  if (bounds.rowCount <= 0 || bounds.columnCount <= 0) {
    return undefined;
  }
  const cell = clampRef(ref, bounds);
  return { anchor: cell, focus: cell };
}

/** Moves the focus while keeping the anchor, which is what dragging does. */
export function extendTo(
  selection: Selection | undefined,
  ref: CellRef,
  bounds: Bounds,
): Selection | undefined {
  if (selection === undefined) {
    return selectCell(ref, bounds);
  }
  return { anchor: selection.anchor, focus: clampRef(ref, bounds) };
}

export function selectAll(bounds: Bounds): Selection | undefined {
  if (bounds.rowCount <= 0 || bounds.columnCount <= 0) {
    return undefined;
  }
  return {
    anchor: { row: 0, column: 0 },
    focus: { row: bounds.rowCount - 1, column: bounds.columnCount - 1 },
  };
}

/** Keys the grid understands; anything else is left to the host. */
export type NavigationKey =
  'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight' | 'Home' | 'End' | 'PageUp' | 'PageDown';

export interface NavigationOptions {
  /** Shift: keep the anchor and move only the focus. */
  readonly extend?: boolean;
  /** Ctrl/Cmd: jump to the edge instead of one step. */
  readonly jump?: boolean;
  /** Rows one PageUp/PageDown covers. */
  readonly pageRows?: number;
}

/**
 * Where the focus lands after a navigation key. Returns the same selection when
 * the move would leave the grid, so holding a key at the edge does nothing.
 */
export function navigate(
  selection: Selection | undefined,
  key: NavigationKey,
  bounds: Bounds,
  options: NavigationOptions = {},
): Selection | undefined {
  if (bounds.rowCount <= 0 || bounds.columnCount <= 0) {
    return undefined;
  }
  if (selection === undefined) {
    return selectCell({ row: 0, column: 0 }, bounds);
  }
  const { extend = false, jump = false, pageRows = 20 } = options;
  const from = selection.focus;
  const lastRow = bounds.rowCount - 1;
  const lastColumn = bounds.columnCount - 1;
  let next: CellRef;
  switch (key) {
    case 'ArrowUp':
      next = { row: jump ? 0 : from.row - 1, column: from.column };
      break;
    case 'ArrowDown':
      next = { row: jump ? lastRow : from.row + 1, column: from.column };
      break;
    case 'ArrowLeft':
      next = { row: from.row, column: jump ? 0 : from.column - 1 };
      break;
    case 'ArrowRight':
      next = { row: from.row, column: jump ? lastColumn : from.column + 1 };
      break;
    case 'Home':
      next = jump ? { row: 0, column: 0 } : { row: from.row, column: 0 };
      break;
    case 'End':
      next = jump ? { row: lastRow, column: lastColumn } : { row: from.row, column: lastColumn };
      break;
    case 'PageUp':
      next = { row: from.row - Math.max(1, pageRows), column: from.column };
      break;
    case 'PageDown':
      next = { row: from.row + Math.max(1, pageRows), column: from.column };
      break;
  }
  const focus = clampRef(next, bounds);
  return extend ? { anchor: selection.anchor, focus } : { anchor: focus, focus };
}

export function isNavigationKey(key: string): key is NavigationKey {
  return (
    key === 'ArrowUp' ||
    key === 'ArrowDown' ||
    key === 'ArrowLeft' ||
    key === 'ArrowRight' ||
    key === 'Home' ||
    key === 'End' ||
    key === 'PageUp' ||
    key === 'PageDown'
  );
}

/**
 * A selection as the page outside the grid sees it: whole rows by number and the
 * result columns it covers. The columns are listed because, with hidden and pinned
 * columns, a rectangle on screen is not a contiguous range of the result's columns.
 */
export interface SelectionInfo extends CellBlock {
  /**
   * The rectangles of a selection that is not one (Ctrl+click); they do not overlap. The
   * rows and columns above are then only the smallest frame around them.
   */
  readonly blocks?: readonly CellBlock[];
}

/** The rectangles of a selection, one or many. */
export function blocksOf(info: SelectionInfo): readonly CellBlock[] {
  return info.blocks ?? [info];
}
