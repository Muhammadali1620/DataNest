import { describe, expect, it } from 'vitest';
import { must } from '../../../../helpers/must';
import {
  applyHint,
  columnText,
  exampleWhere,
  hintsAt,
  type HintColumn,
  MAX_HINTS,
  valueText,
} from '../../../../../webview/src/apps/result-grid/where-hints';

const COLUMNS: HintColumn[] = [
  { name: 'id', dataType: 'integer' },
  { name: 'file', dataType: 'text' },
  { name: 'file_id', dataType: 'text' },
  { name: 'my col', dataType: 'boolean' },
];
const VALUES: Record<string, string[]> = { id: ['1', '10'], file: ['a.mp4', "b'c"], file_id: [] };
const at = (text: string, caret = text.length) =>
  hintsAt(text, caret, COLUMNS, (column) => VALUES[column] ?? []);
const labels = (text: string, caret?: number): string[] =>
  at(text, caret).items.map((item) => item.label);

describe('hintsAt', () => {
  it('starts with the columns and their types', () => {
    const hints = at('');
    expect(hints.items.slice(0, 4).map((item) => item.label)).toEqual(COLUMNS.map((c) => c.name));
    expect(hints.items[0]?.detail).toBe('integer');
    expect(hints.eager).toBe(false);
    expect(labels('')).toContain('NOT');
  });

  it('finds a column by its start in any case, then by its middle', () => {
    expect(labels('FI')).toEqual(['file', 'file_id']);
    expect(at('FI').eager).toBe(true);
    expect(labels('_i')).toEqual(['file_id']);
    expect(labels('zzz')).toEqual([]);
  });

  it('does not press Enter for a word that is complete', () => {
    expect(at('file').eager).toBe(false);
    expect(labels('file')).toEqual(['file', 'file_id']);
    expect(labels('file_id')).toEqual([]);
  });

  it('offers operators after a column or a call', () => {
    expect(labels('file ')[0]).toBe('=');
    expect(labels('`my col` ')).toContain('IS NULL');
    expect(labels('LOWER(file) ')).toContain('=');
    expect(labels('file is ')).toEqual(['NULL', 'NOT NULL']);
    expect(labels('file is not ')).toEqual(['NULL', 'NOT NULL']);
    expect(labels('file not l')).toEqual(["LIKE '%…%'"]);
    expect(labels('file not ')).toEqual(["LIKE '%…%'", 'IN (…)', 'BETWEEN … AND …']);
  });

  it('offers the values seen in the column, never eagerly', () => {
    expect(labels('file = ').slice(0, 3)).toEqual(['a.mp4', "b'c", 'NULL']);
    expect(labels("file = 'b")).toEqual(["b'c"]);
    expect(at('id = 1')).toMatchObject({ eager: false, from: 5 });
    expect(labels('id = 1')).toEqual(['10']);
    expect(labels('id IN (1, ').slice(0, 2)).toEqual(['1', '10']);
    expect(labels('id BETWEEN 1 AND ').slice(0, 2)).toEqual(['1', '10']);
    expect(labels("file LIKE '%m")).toEqual([]);
  });

  it('offers AND and OR after a finished condition, and columns after them', () => {
    expect(labels('id = 1 ')).toEqual(['AND', 'OR']);
    expect(labels('id IN (1) ')).toEqual(['AND', 'OR']);
    expect(labels('id = file ')).toEqual(['AND', 'OR']);
    expect(labels('id BETWEEN 1 AND 2 ')).toEqual(['AND', 'OR']);
    expect(labels('file IS NULL ')).toEqual(['AND', 'OR']);
    expect(labels('id = 1 a')).toEqual(['AND']);
    expect(labels('id = 1 AND ')[0]).toBe('id');
    expect(labels('id = 1 OR (')[0]).toBe('id');
    expect(labels('where ')[0]).toBe('id');
    expect(labels('NOT ')[0]).toBe('id');
    expect(labels('COALESCE(id, ')[0]).toBe('id');
  });

  it('looks only at the text before the caret', () => {
    expect(labels('fi = 1', 2)).toEqual(['file', 'file_id']);
    expect(at('fi = 1', 2)).toMatchObject({ from: 0, to: 2 });
  });

  it('gives no hints inside a text or a number that stands nowhere', () => {
    expect(labels("'abc")).toEqual([]);
    expect(labels('12')).toEqual([]);
    expect(labels('`my')).toEqual(['my col']);
  });

  it('keeps a long list short', () => {
    const many = Array.from({ length: 200 }, (_, index) => ({ name: `c${index}` }));
    expect(hintsAt('', 0, many, () => []).items).toHaveLength(MAX_HINTS);
  });
});

describe('applyHint', () => {
  it('replaces the word being typed and leaves the rest', () => {
    const hints = at('FI = 1', 2);
    const [file] = hints.items;
    expect(applyHint('FI = 1', hints, must(file))).toEqual({
      text: 'file = 1',
      caret: 4,
    });
  });

  it('puts the caret where the hint wants it', () => {
    const hints = at('id ');
    const list = hints.items.find((item) => item.label === 'IN (…)');
    expect(applyHint('id ', hints, must(list))).toEqual({
      text: 'id IN ()',
      caret: 7,
    });
  });
});

describe('the texts put in', () => {
  it('writes odd column names in backticks', () => {
    expect(columnText('deletedAt')).toBe('deletedAt');
    expect(columnText('имя')).toBe('имя');
    expect(columnText('my col')).toBe('`my col`');
    expect(columnText('1st')).toBe('`1st`');
    expect(columnText('a`b c')).toBe('a`b c');
  });

  it('writes a number bare only in a number column', () => {
    expect(valueText('10', 'integer')).toBe('10');
    expect(valueText('-1.5', 'decimal(5,2)')).toBe('-1.5');
    expect(valueText('true', 'boolean')).toBe('true');
    expect(valueText('10', 'text')).toBe("'10'");
    expect(valueText('10', undefined)).toBe("'10'");
    expect(valueText("O'Hara", 'text')).toBe("'O''Hara'");
  });

  it('makes an example of the columns there are', () => {
    expect(exampleWhere(COLUMNS)).toBe("id > 10 AND file LIKE '%abc%'");
    expect(exampleWhere([{ name: 'x' }])).toBe("price > 10 AND status = 'new'");
  });
});
