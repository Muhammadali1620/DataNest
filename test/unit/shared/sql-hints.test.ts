import { describe, expect, it } from 'vitest';
import { fittingHints } from '../../../src/shared/sql-hints';

const items = ['ORDER BY', 'width', 'customer_id', 'id', 'idle', 'created_at'].map((label) => ({
  label,
}));
const find = (typed: string): string[] => fittingHints(items, typed).map((item) => item.label);

describe('fittingHints', () => {
  it('keeps everything in order while nothing is typed', () => {
    expect(find('')).toEqual(items.map((item) => item.label));
  });

  it('puts the exact name first, then beginnings, parts and pieces', () => {
    expect(find('id')).toEqual(['id', 'idle', 'customer_id', 'width']);
  });

  it('does not mind the case', () => {
    expect(find('ord')).toEqual(['ORDER BY']);
    expect(find('CREATED')).toEqual(['created_at']);
  });

  it('finds a name by its letters in order, the first one right', () => {
    expect(find('crat')).toEqual(['created_at']);
    expect(find('tac')).toEqual([]);
    expect(find('zz')).toEqual([]);
  });
});
