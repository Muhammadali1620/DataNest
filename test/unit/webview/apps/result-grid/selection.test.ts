import { describe, expect, it } from 'vitest';
import { must } from '../../../../helpers/must';
import { MAX_CELL_BLOCKS } from '../../../../../src/shared/cell-block';
import {
  blocksOf,
  boxSize,
  extendTo,
  isFocused,
  isNavigationKey,
  isSelected,
  navigate,
  selectAll,
  selectCell,
  selectionBox,
  type SelectionBox,
  selectionInfo,
  selectionSize,
  type Selection,
  separateBoxes,
  togglePicked,
  withoutBox,
} from '../../../../../webview/src/apps/result-grid/selection';

const bounds = { rowCount: 10, columnCount: 4 };

function at(row: number, column: number): Selection {
  return { anchor: { row, column }, focus: { row, column } };
}

describe('selectCell', () => {
  it('selects one cell', () => {
    expect(selectCell({ row: 2, column: 1 }, bounds)).toEqual(at(2, 1));
  });

  it('keeps the cell inside the grid', () => {
    expect(selectCell({ row: 100, column: 100 }, bounds)).toEqual(at(9, 3));
    expect(selectCell({ row: -5, column: -5 }, bounds)).toEqual(at(0, 0));
  });

  it('has nothing to select in an empty result', () => {
    expect(selectCell({ row: 0, column: 0 }, { rowCount: 0, columnCount: 4 })).toBeUndefined();
    expect(selectCell({ row: 0, column: 0 }, { rowCount: 10, columnCount: 0 })).toBeUndefined();
  });
});

describe('selectionBox', () => {
  it('normalizes a selection made in any direction', () => {
    const upLeft: Selection = { anchor: { row: 5, column: 3 }, focus: { row: 2, column: 1 } };
    expect(selectionBox(upLeft)).toEqual({ top: 2, left: 1, bottom: 5, right: 3 });
    const downRight: Selection = { anchor: { row: 2, column: 1 }, focus: { row: 5, column: 3 } };
    expect(selectionBox(downRight)).toEqual(selectionBox(upLeft));
  });

  it('is a single cell when both ends match', () => {
    expect(selectionBox(at(1, 1))).toEqual({ top: 1, left: 1, bottom: 1, right: 1 });
  });
});

describe('isSelected and isFocused', () => {
  const selection: Selection = { anchor: { row: 1, column: 1 }, focus: { row: 3, column: 2 } };

  it('covers every cell of the rectangle', () => {
    for (const row of [1, 2, 3]) {
      for (const column of [1, 2]) {
        expect(isSelected(selection, row, column)).toBe(true);
      }
    }
  });

  it('excludes cells outside it', () => {
    expect(isSelected(selection, 0, 1)).toBe(false);
    expect(isSelected(selection, 4, 1)).toBe(false);
    expect(isSelected(selection, 2, 0)).toBe(false);
    expect(isSelected(selection, 2, 3)).toBe(false);
  });

  it('is false without a selection', () => {
    expect(isSelected(undefined, 0, 0)).toBe(false);
    expect(isFocused(undefined, 0, 0)).toBe(false);
  });

  it('marks exactly one focused cell', () => {
    expect(isFocused(selection, 3, 2)).toBe(true);
    expect(isFocused(selection, 1, 1)).toBe(false);
  });
});

describe('selectionSize', () => {
  it('counts the cells of the rectangle', () => {
    expect(selectionSize(at(0, 0))).toBe(1);
    expect(selectionSize({ anchor: { row: 0, column: 0 }, focus: { row: 2, column: 1 } })).toBe(6);
  });
});

describe('extendTo', () => {
  it('keeps the anchor and moves the focus', () => {
    const extended = extendTo(at(1, 1), { row: 4, column: 3 }, bounds);
    expect(extended).toEqual({ anchor: { row: 1, column: 1 }, focus: { row: 4, column: 3 } });
  });

  it('clamps the new focus', () => {
    expect(extendTo(at(1, 1), { row: 99, column: 99 }, bounds)?.focus).toEqual({
      row: 9,
      column: 3,
    });
  });

  it('starts a selection when there is none', () => {
    expect(extendTo(undefined, { row: 2, column: 2 }, bounds)).toEqual(at(2, 2));
  });
});

describe('selectAll', () => {
  it('covers the whole grid', () => {
    expect(selectAll(bounds)).toEqual({
      anchor: { row: 0, column: 0 },
      focus: { row: 9, column: 3 },
    });
  });

  it('has nothing to select in an empty result', () => {
    expect(selectAll({ rowCount: 0, columnCount: 0 })).toBeUndefined();
  });
});

describe('navigate', () => {
  it('moves one cell per arrow', () => {
    expect(navigate(at(5, 2), 'ArrowUp', bounds)).toEqual(at(4, 2));
    expect(navigate(at(5, 2), 'ArrowDown', bounds)).toEqual(at(6, 2));
    expect(navigate(at(5, 2), 'ArrowLeft', bounds)).toEqual(at(5, 1));
    expect(navigate(at(5, 2), 'ArrowRight', bounds)).toEqual(at(5, 3));
  });

  it('stays put at the edges', () => {
    expect(navigate(at(0, 0), 'ArrowUp', bounds)).toEqual(at(0, 0));
    expect(navigate(at(0, 0), 'ArrowLeft', bounds)).toEqual(at(0, 0));
    expect(navigate(at(9, 3), 'ArrowDown', bounds)).toEqual(at(9, 3));
    expect(navigate(at(9, 3), 'ArrowRight', bounds)).toEqual(at(9, 3));
  });

  it('extends the selection with shift instead of moving it', () => {
    const extended = navigate(at(2, 1), 'ArrowDown', bounds, { extend: true });
    expect(extended).toEqual({ anchor: { row: 2, column: 1 }, focus: { row: 3, column: 1 } });
  });

  it('shrinks an extended selection when shift goes back', () => {
    const grown: Selection = { anchor: { row: 2, column: 1 }, focus: { row: 5, column: 1 } };
    expect(navigate(grown, 'ArrowUp', bounds, { extend: true })?.focus).toEqual({
      row: 4,
      column: 1,
    });
  });

  it('jumps to the edge with the modifier', () => {
    expect(navigate(at(5, 2), 'ArrowUp', bounds, { jump: true })).toEqual(at(0, 2));
    expect(navigate(at(5, 2), 'ArrowDown', bounds, { jump: true })).toEqual(at(9, 2));
    expect(navigate(at(5, 2), 'ArrowLeft', bounds, { jump: true })).toEqual(at(5, 0));
    expect(navigate(at(5, 2), 'ArrowRight', bounds, { jump: true })).toEqual(at(5, 3));
  });

  it('Home and End work on the row, or the whole grid with the modifier', () => {
    expect(navigate(at(5, 2), 'Home', bounds)).toEqual(at(5, 0));
    expect(navigate(at(5, 2), 'End', bounds)).toEqual(at(5, 3));
    expect(navigate(at(5, 2), 'Home', bounds, { jump: true })).toEqual(at(0, 0));
    expect(navigate(at(5, 2), 'End', bounds, { jump: true })).toEqual(at(9, 3));
  });

  it('pages by the viewport height', () => {
    const big = { rowCount: 1000, columnCount: 2 };
    expect(navigate(at(100, 0), 'PageDown', big, { pageRows: 25 })).toEqual(at(125, 0));
    expect(navigate(at(100, 0), 'PageUp', big, { pageRows: 25 })).toEqual(at(75, 0));
  });

  it('pages at least one row even with a silly page size', () => {
    expect(navigate(at(5, 0), 'PageDown', bounds, { pageRows: 0 })).toEqual(at(6, 0));
  });

  it('clamps a page that would leave the grid', () => {
    expect(navigate(at(1, 0), 'PageUp', bounds, { pageRows: 50 })).toEqual(at(0, 0));
    expect(navigate(at(8, 0), 'PageDown', bounds, { pageRows: 50 })).toEqual(at(9, 0));
  });

  it('starts at the first cell when nothing is selected yet', () => {
    expect(navigate(undefined, 'ArrowDown', bounds)).toEqual(at(0, 0));
  });

  it('has nothing to move in an empty result', () => {
    expect(navigate(at(0, 0), 'ArrowDown', { rowCount: 0, columnCount: 0 })).toBeUndefined();
  });
});

describe('isNavigationKey', () => {
  it('accepts the keys the grid handles', () => {
    for (const key of [
      'ArrowUp',
      'ArrowDown',
      'ArrowLeft',
      'ArrowRight',
      'Home',
      'End',
      'PageUp',
      'PageDown',
    ]) {
      expect(isNavigationKey(key)).toBe(true);
    }
  });

  it('leaves other keys to the host', () => {
    for (const key of ['a', 'Enter', 'Escape', 'Tab', 'F5', ' ']) {
      expect(isNavigationKey(key)).toBe(false);
    }
  });
});

describe('several rectangles (V18.2)', () => {
  const box = (top: number, left: number, bottom: number, right: number) => ({
    top,
    left,
    bottom,
    right,
  });
  const cells = (boxes: readonly SelectionBox[]): string[] =>
    boxes
      .flatMap((one) =>
        Array.from({ length: one.bottom - one.top + 1 }, (_, row) =>
          Array.from(
            { length: one.right - one.left + 1 },
            (_unused, column) => `${one.top + row}:${one.left + column}`,
          ),
        ).flat(),
      )
      .sort();

  it('cuts a hole out of a rectangle', () => {
    const left = withoutBox(box(0, 0, 2, 2), box(1, 1, 1, 1));
    expect(left).toHaveLength(4);
    expect(cells(left)).toEqual(['0:0', '0:1', '0:2', '1:0', '1:2', '2:0', '2:1', '2:2']);
    expect(withoutBox(box(0, 0, 1, 1), box(5, 5, 6, 6))).toEqual([box(0, 0, 1, 1)]);
    expect(withoutBox(box(1, 1, 1, 1), box(0, 0, 9, 9))).toEqual([]);
  });

  it('counts a cell of two rectangles once', () => {
    const apart = separateBoxes([box(0, 0, 2, 2), box(1, 1, 3, 3)]);
    expect(apart.reduce((sum, one) => sum + boxSize(one), 0)).toBe(14);
    expect(new Set(cells(apart)).size).toBe(14);
  });

  it('adds a cell with Ctrl and takes it out again', () => {
    const first = togglePicked(undefined, { row: 0, column: 0 }, bounds);
    const both = togglePicked(first, { row: 4, column: 2 }, bounds);
    expect(both?.active).toEqual(at(4, 2));
    expect(both?.more).toEqual([box(0, 0, 0, 0)]);
    const one = togglePicked(both, { row: 4, column: 2 }, bounds);
    expect(one).toEqual({ active: at(0, 0), more: [] });
    expect(togglePicked(one, { row: 0, column: 0 }, bounds)).toBeUndefined();
  });

  it('takes a cell out of the middle of a rectangle', () => {
    const picked = {
      active: { anchor: { row: 0, column: 0 }, focus: { row: 2, column: 0 } },
      more: [],
    };
    const left = togglePicked(picked, { row: 1, column: 0 }, bounds);
    expect(cells([...(left?.more ?? []), selectionBox(must(left).active)])).toEqual(['0:0', '2:0']);
  });

  it('has nothing to add in an empty grid', () => {
    expect(togglePicked(undefined, { row: 0, column: 0 }, { rowCount: 0, columnCount: 2 })).toBe(
      undefined,
    );
  });

  it('stops at the most rectangles a request may carry', () => {
    const more = Array.from({ length: MAX_CELL_BLOCKS - 1 }, (_, row) =>
      box(row * 2, 0, row * 2, 0),
    );
    const many = { rowCount: 10_000, columnCount: 4 };
    const full = { active: at(9000, 0), more };
    expect(togglePicked(full, { row: 9500, column: 1 }, many)).toBe(full);
    expect(togglePicked(full, { row: 9000, column: 0 }, many)?.more).toHaveLength(more.length - 1);
  });

  it('describes one rectangle plainly, and several with a frame around them', () => {
    // Column 2 of the result is drawn first.
    const order = [2, 0, 1, 3];
    const orig = (position: number): number => order[position] ?? position;
    const single = {
      active: { anchor: { row: 3, column: 1 }, focus: { row: 1, column: 0 } },
      more: [],
    };
    expect(selectionInfo(single, orig)).toEqual({ top: 1, bottom: 3, columns: [2, 0] });
    const info = selectionInfo({ active: at(5, 3), more: [box(1, 0, 1, 0)] }, orig);
    expect(info).toEqual({
      top: 1,
      bottom: 5,
      columns: [2, 3],
      blocks: [
        { top: 1, bottom: 1, columns: [2] },
        { top: 5, bottom: 5, columns: [3] },
      ],
    });
    expect(blocksOf(info)).toHaveLength(2);
    expect(blocksOf(selectionInfo(single, orig))).toEqual([{ top: 1, bottom: 3, columns: [2, 0] }]);
  });
});
