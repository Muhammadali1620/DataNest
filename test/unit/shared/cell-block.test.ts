import { describe, expect, it } from 'vitest';
import { pickedCells, rowsCovered, rowsOf } from '../../../src/shared/cell-block';

describe('pickedCells', () => {
  it('lists rows in order with the columns picked in each, once', () => {
    const { rows, cells } = pickedCells([
      { top: 4, bottom: 5, columns: [1] },
      { top: 1, bottom: 1, columns: [2, 0] },
      { top: 5, bottom: 5, columns: [1, 3] },
    ]);
    expect(rows).toEqual([1, 4, 5]);
    expect(cells.map((columns) => [...columns])).toEqual([[2, 0], [1], [1, 3]]);
  });

  it('is empty without blocks', () => {
    expect(pickedCells([])).toEqual({ rows: [], cells: [] });
  });
});

describe('rowsOf', () => {
  it('lists each row once, in order', () => {
    const rows = rowsOf([
      { top: 3, bottom: 4, columns: [0] },
      { top: 0, bottom: 0, columns: [1] },
      { top: 4, bottom: 5, columns: [2] },
    ]);
    expect(rows).toEqual([0, 3, 4, 5]);
    expect(rowsOf([])).toEqual([]);
  });
});

describe('rowsCovered', () => {
  const span = (top: number, bottom: number) => ({ top, bottom, columns: [0] });

  it('counts a row of two blocks once, in any order', () => {
    expect(rowsCovered([span(5, 9), span(0, 6), span(6, 7), span(20, 20)])).toBe(11);
  });

  it('does not list a huge block, and skips a turned one', () => {
    expect(rowsCovered([span(0, 999_999_999)])).toBe(1_000_000_000);
    expect(rowsCovered([span(5, 1)])).toBe(0);
    expect(rowsCovered([])).toBe(0);
  });
});
