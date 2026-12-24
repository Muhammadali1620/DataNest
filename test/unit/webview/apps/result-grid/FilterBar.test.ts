import { fireEvent, render, screen } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import { must } from '../../../../helpers/must';
import type { TableFilter } from '../../../../../src/shared/table-filter';
import FilterBar from '../../../../../webview/src/apps/result-grid/FilterBar.svelte';
import { createTranslator } from '../../../../../webview/src/lib/i18n';

function bar(
  extra: {
    applied?: TableFilter;
    columns?: string[];
    busy?: boolean;
    types?: ReadonlyMap<string, string>;
    valuesOf?: (column: string) => readonly string[];
    refusal?: string;
  } = {},
) {
  const { refusal, ...props } = extra;
  const onApply = vi.fn((_: TableFilter | null) => Promise.resolve(refusal));
  render(FilterBar, {
    props: {
      columns: ['id', 'name'],
      applied: undefined,
      busy: false,
      onApply,
      t: createTranslator('en'),
      ...props,
    },
  });
  return { onApply };
}

const apply = (): HTMLButtonElement => screen.getByTestId('filter-apply');

describe('FilterBar', () => {
  it('starts without conditions and with Apply disabled', () => {
    bar();
    expect(screen.queryAllByTestId('filter-row')).toHaveLength(0);
    expect(apply().disabled).toBe(true);
  });

  it('adds a row on the first column and holds back Apply until it has a value', async () => {
    bar();
    await fireEvent.click(screen.getByTestId('filter-add'));
    expect(screen.getAllByTestId('filter-row')).toHaveLength(1);
    expect(screen.getByLabelText<HTMLSelectElement>('Column').value).toBe('id');
    expect(apply().disabled).toBe(true);
    await fireEvent.input(screen.getByLabelText('Value'), { target: { value: '7' } });
    expect(apply().disabled).toBe(false);
  });

  it('sends the filter and a hand-written WHERE', async () => {
    const { onApply } = bar();
    await fireEvent.click(screen.getByTestId('filter-add'));
    await fireEvent.change(screen.getByLabelText('Column'), { target: { value: 'name' } });
    await fireEvent.change(screen.getByLabelText('Condition'), { target: { value: 'contains' } });
    await fireEvent.input(screen.getByLabelText('Value'), { target: { value: 'ann' } });
    await fireEvent.input(screen.getByTestId('filter-where'), { target: { value: 'id > 3' } });
    await fireEvent.click(apply());
    expect(onApply).toHaveBeenCalledWith({
      conditions: [{ column: 'name', operator: 'contains', value: 'ann' }],
      where: 'id > 3',
    });
  });

  it('applies on Enter in the value box', async () => {
    const { onApply } = bar();
    await fireEvent.click(screen.getByTestId('filter-add'));
    const value = screen.getByLabelText('Value');
    await fireEvent.input(value, { target: { value: '1' } });
    await fireEvent.keyDown(value, { key: 'Enter' });
    expect(onApply).toHaveBeenCalledOnce();
  });

  it('does not apply on Enter while a row is incomplete', async () => {
    const { onApply } = bar();
    await fireEvent.click(screen.getByTestId('filter-add'));
    await fireEvent.keyDown(screen.getByLabelText('Value'), { key: 'Enter' });
    expect(onApply).not.toHaveBeenCalled();
  });

  it('hides the value box for a NULL check, which then needs no value', async () => {
    const { onApply } = bar();
    await fireEvent.click(screen.getByTestId('filter-add'));
    await fireEvent.change(screen.getByLabelText('Condition'), { target: { value: 'isNull' } });
    expect(screen.queryByLabelText('Value')).toBeNull();
    await fireEvent.click(apply());
    expect(onApply).toHaveBeenCalledWith({ conditions: [{ column: 'id', operator: 'isNull' }] });
  });

  it('removes a row', async () => {
    bar();
    await fireEvent.click(screen.getByTestId('filter-add'));
    await fireEvent.click(screen.getByRole('button', { name: 'Remove condition' }));
    expect(screen.queryAllByTestId('filter-row')).toHaveLength(0);
  });

  it('shows the applied filter and offers Apply only once it changes', async () => {
    bar({ applied: { conditions: [{ column: 'id', operator: 'eq', value: '1' }] } });
    expect(screen.getByLabelText<HTMLInputElement>('Value').value).toBe('1');
    expect(apply().disabled).toBe(true);
    await fireEvent.input(screen.getByLabelText('Value'), { target: { value: '2' } });
    expect(apply().disabled).toBe(false);
  });

  it('clears the applied filter with null', async () => {
    const { onApply } = bar({
      applied: { conditions: [{ column: 'id', operator: 'eq', value: '1' }] },
    });
    await fireEvent.click(screen.getByTestId('filter-clear'));
    expect(onApply).toHaveBeenCalledWith(null);
    expect(screen.queryAllByTestId('filter-row')).toHaveLength(0);
  });

  it('applies a WHERE alone', async () => {
    const { onApply } = bar();
    await fireEvent.input(screen.getByTestId('filter-where'), { target: { value: 'id = 1' } });
    await fireEvent.click(apply());
    expect(onApply).toHaveBeenCalledWith({ conditions: [], where: 'id = 1' });
  });

  it('cannot clear what is not there, and does nothing while busy', () => {
    bar();
    expect(screen.getByTestId<HTMLButtonElement>('filter-clear').disabled).toBe(true);
  });

  it('does not apply while a request is in flight', async () => {
    const { onApply } = bar({ busy: true });
    await fireEvent.input(screen.getByTestId('filter-where'), { target: { value: 'id = 1' } });
    expect(apply().disabled).toBe(true);
    await fireEvent.keyDown(screen.getByTestId('filter-where'), { key: 'Enter' });
    expect(onApply).not.toHaveBeenCalled();
  });

  it('lets the column be typed when the columns are not known', async () => {
    const { onApply } = bar({ columns: [] });
    await fireEvent.click(screen.getByTestId('filter-add'));
    const column = screen.getByLabelText('Column');
    expect(column.tagName).toBe('INPUT');
    await fireEvent.input(column, { target: { value: 'sku' } });
    await fireEvent.input(screen.getByLabelText('Value'), { target: { value: '9' } });
    await fireEvent.click(apply());
    expect(onApply).toHaveBeenCalledWith({
      conditions: [{ column: 'sku', operator: 'eq', value: '9' }],
    });
  });

  it('keeps a column of the applied filter that the table no longer lists', () => {
    bar({ applied: { conditions: [{ column: 'gone', operator: 'isNull' }] } });
    expect(screen.getByLabelText<HTMLSelectElement>('Column').value).toBe('gone');
  });
});

describe('FilterBar AND / OR', () => {
  const two: TableFilter = {
    conditions: [
      { column: 'id', operator: 'isNull' },
      { column: 'name', operator: 'isNull' },
    ],
  };

  it('labels the first row "Where" and gives the others a join button', () => {
    bar({ applied: two });
    expect(screen.getAllByTestId('filter-join')).toHaveLength(1);
    expect(screen.getByTestId('filter-join').textContent.trim()).toBe('AND');
  });

  it('flips a join to OR, and sends it', async () => {
    const { onApply } = bar({ applied: two });
    await fireEvent.click(screen.getByTestId('filter-join'));
    expect(screen.getByTestId('filter-join').textContent.trim()).toBe('OR');
    expect(apply().disabled).toBe(false);
    await fireEvent.click(apply());
    expect(onApply).toHaveBeenCalledWith({
      conditions: [
        { column: 'id', operator: 'isNull' },
        { column: 'name', operator: 'isNull', join: 'or' },
      ],
    });
  });

  it('flips back to AND and has nothing to apply again', async () => {
    bar({ applied: two });
    await fireEvent.click(screen.getByTestId('filter-join'));
    await fireEvent.click(screen.getByTestId('filter-join'));
    expect(screen.getByTestId('filter-join').textContent.trim()).toBe('AND');
    expect(apply().disabled).toBe(true);
  });

  it('shows a stored OR as OR', () => {
    bar({
      applied: {
        conditions: [
          { column: 'id', operator: 'isNull' },
          { column: 'name', operator: 'isNull', join: 'or' },
        ],
      },
    });
    expect(screen.getByTestId('filter-join').textContent.trim()).toBe('OR');
  });

  it('has no join button for a single condition', () => {
    bar({ applied: { conditions: [{ column: 'id', operator: 'isNull' }] } });
    expect(screen.queryByTestId('filter-join')).toBeNull();
  });

  describe('WHERE (V18.1)', () => {
    const where = (): HTMLInputElement => screen.getByTestId('filter-where');
    const hints = (): string[] =>
      screen.queryAllByRole('option').map((option) => option.textContent.trim());

    /** Types a whole text as the keyboard would leave it: the caret at the end. */
    async function type(text: string): Promise<void> {
      where().value = text;
      where().setSelectionRange(text.length, text.length);
      await fireEvent.input(where());
    }

    it('says why a filter was refused under the field, until it is changed', async () => {
      const { onApply } = bar({ refusal: 'column "nme" does not exist' });
      await type('nme > 1');
      await fireEvent.click(apply());
      expect((await screen.findByTestId('filter-error')).textContent).toContain('"nme"');
      expect(onApply).toHaveBeenCalledOnce();
      expect(where().getAttribute('aria-invalid')).toBe('true');
      expect(where().value).toBe('nme > 1');
      await type('name > 1');
      expect(screen.queryByTestId('filter-error')).toBeNull();
      expect(where().getAttribute('aria-invalid')).toBe('false');
    });

    it('shows an example made of the columns', () => {
      bar({
        types: new Map([
          ['id', 'integer'],
          ['name', 'text'],
        ]),
      });
      expect(where().placeholder).toBe("Type a condition, e.g. id > 10 AND name LIKE '%abc%'");
    });

    it('offers the columns on a click, then operators, then values, then AND', async () => {
      const { onApply } = bar({ valuesOf: (column) => (column === 'name' ? ["O'Hara"] : []) });
      await fireEvent.click(where());
      expect(hints().slice(0, 2)).toEqual(['id', 'name']);
      await type('NA');
      expect(hints()).toEqual(['name']);
      await fireEvent.keyDown(where(), { key: 'Enter' });
      await vi.waitFor(() => {
        expect(where().value).toBe('name ');
      });
      expect(hints()[0]).toBe('=');
      await type('name = ');
      expect(hints()[0]).toBe("O'Hara");
      await fireEvent.keyDown(where(), { key: 'ArrowDown' });
      await fireEvent.keyDown(where(), { key: 'Tab' });
      await vi.waitFor(() => {
        expect(where().value).toBe("name = 'O''Hara' ");
      });
      expect(hints()).toEqual(['AND', 'OR']);
      // Nothing is marked, so Enter applies the filter instead of taking a hint.
      await fireEvent.keyDown(where(), { key: 'Enter' });
      expect(onApply).toHaveBeenCalledWith({ conditions: [], where: "name = 'O''Hara'" });
      expect(hints()).toEqual([]);
    });

    it('takes a hint with the mouse and puts the caret inside it', async () => {
      bar();
      await type('name ');
      const like = screen.getAllByRole('option').find((item) => item.textContent.includes('LIKE'));
      await fireEvent.pointerUp(must(like));
      await vi.waitFor(() => {
        expect(where().value).toBe("name LIKE '%%'");
      });
      expect(where().selectionStart).toBe("name LIKE '%".length);
    });

    it('walks the list with the arrows, wraps, and closes on Escape and blur', async () => {
      bar();
      await type('name = 1 ');
      const marked = (): string | undefined =>
        screen
          .queryAllByRole('option')
          .find((option) => option.getAttribute('aria-selected') === 'true')
          ?.textContent.trim();
      expect(marked()).toBeUndefined();
      await fireEvent.keyDown(where(), { key: 'ArrowUp' });
      expect(marked()).toBe('OR');
      await fireEvent.keyDown(where(), { key: 'ArrowDown' });
      expect(marked()).toBe('AND');
      await fireEvent.keyDown(where(), { key: 'Escape' });
      expect(hints()).toEqual([]);
      await fireEvent.keyDown(where(), { key: 'ArrowDown' });
      expect(hints()).toEqual(['AND', 'OR']);
      await fireEvent.blur(where());
      expect(hints()).toEqual([]);
      await fireEvent.keyDown(where(), { key: ' ', ctrlKey: true });
      expect(hints()).toEqual(['AND', 'OR']);
    });

    it('shows no hints while a part of the text is selected', async () => {
      bar();
      where().value = 'name';
      where().setSelectionRange(0, 4);
      await fireEvent.click(where());
      expect(hints()).toEqual([]);
    });
  });
});
