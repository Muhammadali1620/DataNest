import { fireEvent, render, screen } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import type { SqlHint, SqlHints } from '../../../../../src/shared/protocols/result-grid';
import SqlBar from '../../../../../webview/src/apps/result-grid/SqlBar.svelte';
import { createTranslator } from '../../../../../webview/src/lib/i18n';
import { must } from '../../../../helpers/must';

const keyword = (label: string): SqlHint => ({ kind: 'keyword', label, insert: label });
const START = 'SELECT * FROM "packs" ';

function bar(answer: (sql: string, offset: number) => Promise<SqlHints | undefined>) {
  const hintsFor = vi.fn(answer);
  const onRun = vi.fn((_sql: string) => Promise.resolve(undefined));
  render(SqlBar, {
    props: {
      statement: `${START}LIMIT 20`,
      running: false,
      onRun,
      hintsFor,
      modifier: 'Ctrl',
      t: createTranslator('en'),
    },
  });
  return { hintsFor, onRun };
}

/** A host that offers the same items for the word that begins after START. */
const offering =
  (...items: SqlHint[]) =>
  (_sql: string, offset: number): Promise<SqlHints> =>
    Promise.resolve({ from: START.length, to: offset, items });

const input = (): HTMLTextAreaElement => screen.getByTestId('sql-input');
const labels = (): (string | undefined)[] =>
  screen.queryAllByRole('option').map((option) => option.querySelector('.hint-label')?.textContent);
const marked = (): string | undefined =>
  screen
    .queryAllByRole('option')
    .find((option) => option.getAttribute('aria-selected') === 'true')
    ?.querySelector('.hint-label')?.textContent;

/** Types so that the caret ends up where `|` is. */
async function type(text: string, inputType = 'insertText'): Promise<void> {
  const caret = text.indexOf('|');
  input().value = text.replace('|', '');
  input().setSelectionRange(caret, caret);
  await fireEvent(input(), new InputEvent('input', { bubbles: true, inputType }));
}

const shown = async (...expected: string[]): Promise<void> => {
  await vi.waitFor(() => {
    expect(labels()).toEqual(expected);
  });
};

describe('hints of the SQL line (V19.1)', () => {
  it('offers what the host says and puts the chosen one in the place of the word', async () => {
    const { hintsFor, onRun } = bar(offering(keyword('WHERE'), keyword('WHEN')));
    await type(`${START}wh| LIMIT 20`);
    await shown('WHERE', 'WHEN');
    expect(hintsFor).toHaveBeenCalledWith(`${START}wh LIMIT 20`, START.length + 2);
    await fireEvent.keyDown(input(), { key: 'Enter' });
    await vi.waitFor(() => {
      expect(input().value).toBe(`${START}WHERE LIMIT 20`);
    });
    expect(input().selectionStart).toBe(START.length + 5);
    await shown();
    // What was put in is what runs.
    await fireEvent.keyDown(input(), { key: 'Enter', ctrlKey: true });
    expect(onRun).toHaveBeenCalledWith(`${START}WHERE LIMIT 20`);
  });

  it('selects the first argument of a function', async () => {
    bar(
      offering({
        kind: 'function',
        label: 'LOWER',
        insert: 'LOWER(text)',
        selectFrom: 6,
        selectTo: 10,
        detail: 'LOWER(text)',
      }),
    );
    await type(`${START}lo|`);
    await shown('LOWER');
    await fireEvent.keyDown(input(), { key: 'Tab' });
    await vi.waitFor(() => {
      expect(input().value.slice(input().selectionStart, input().selectionEnd)).toBe('text');
    });
  });

  it('takes one with the mouse and shows where a column is from', async () => {
    bar(
      offering({
        kind: 'column',
        label: 'deletedAt',
        insert: '"deletedAt"',
        description: 'packs',
        detail: 'bigint',
      }),
    );
    await type(`${START}de|`);
    await shown('deletedAt');
    const option = must(screen.getAllByRole('option')[0]);
    expect(option.textContent).toContain('packs');
    expect(option.textContent).toContain('bigint');
    await fireEvent.pointerUp(option);
    await vi.waitFor(() => {
      expect(input().value).toBe(`${START}"deletedAt"`);
    });
  });

  it('walks with the arrows, wraps, and closes on Escape, a click and blur', async () => {
    bar(offering(keyword('WHERE'), keyword('WHEN')));
    await type(`${START}w|`);
    await shown('WHERE', 'WHEN');
    expect(marked()).toBe('WHERE');
    await fireEvent.keyDown(input(), { key: 'ArrowUp' });
    expect(marked()).toBe('WHEN');
    await fireEvent.keyDown(input(), { key: 'ArrowDown' });
    expect(marked()).toBe('WHERE');
    for (const close of [
      () => fireEvent.keyDown(input(), { key: 'Escape' }),
      () => fireEvent.keyDown(input(), { key: 'ArrowLeft' }),
      () => fireEvent.keyDown(input(), { key: 'Enter', shiftKey: true }),
      () => fireEvent.click(input()),
      () => fireEvent.blur(input()),
    ]) {
      await close();
      expect(labels()).toEqual([]);
      await fireEvent.keyDown(input(), { key: ' ', ctrlKey: true });
      await shown('WHERE', 'WHEN');
    }
  });

  it('runs with Ctrl+Enter even while the list is open', async () => {
    const { onRun } = bar(offering(keyword('WHERE')));
    await type(`${START}w|`);
    await shown('WHERE');
    await fireEvent.keyDown(input(), { key: 'Enter', ctrlKey: true });
    expect(onRun).toHaveBeenCalledWith(`${START}w`);
    expect(labels()).toEqual([]);
  });

  it('narrows the list at once and drops an answer that comes too late', async () => {
    const answers: ((hints: SqlHints) => void)[] = [];
    bar(async () => await new Promise((resolve) => answers.push(resolve)));
    const give = (index: number, ...items: SqlHint[]): void => {
      must(answers[index])({ from: START.length, to: START.length + 1, items });
    };
    await type(`${START}w|`);
    give(0, keyword('WHERE'), keyword('WITH'));
    await shown('WHERE', 'WITH');
    await type(`${START}wi|`);
    expect(labels()).toEqual(['WITH']);
    await type(`${START}wit|`);
    give(2, keyword('WITH'));
    give(1, keyword('LATE'));
    await shown('WITH');
    await type(`${START}wit |`);
    expect(labels()).toEqual([]);
  });

  it('keeps the mark the arrows set while the answer was on its way', async () => {
    const answers: ((hints: SqlHints) => void)[] = [];
    bar(async () => await new Promise((resolve) => answers.push(resolve)));
    const both = {
      from: START.length,
      to: START.length + 1,
      items: [keyword('WHERE'), keyword('WHEN')],
    };
    await type(`${START}w|`);
    must(answers[0])(both);
    await shown('WHERE', 'WHEN');
    await type(`${START}wh|`);
    await fireEvent.keyDown(input(), { key: 'ArrowDown' });
    must(answers[1])({ ...both, items: [keyword('WHEN'), keyword('WHERE')] });
    await shown('WHEN', 'WHERE');
    expect(marked()).toBe('WHEN');
  });

  it('does not open on deleting, pasting, a number or a selection', async () => {
    const { hintsFor } = bar(offering(keyword('WHERE')));
    await type(`${START}w|`, 'deleteContentBackward');
    await type(`${START}wh|`, 'insertFromPaste');
    await type(`${START}LIMIT 2|`);
    input().setSelectionRange(0, 3);
    await fireEvent.keyDown(input(), { key: ' ', ctrlKey: true });
    expect(hintsFor).not.toHaveBeenCalled();
    expect(labels()).toEqual([]);
  });

  it('is silent when the word is complete or the host has no answer', async () => {
    const { hintsFor } = bar(offering(keyword('WHERE')));
    await type(`${START}WHERE|`);
    await vi.waitFor(() => {
      expect(hintsFor).toHaveBeenCalledOnce();
    });
    expect(labels()).toEqual([]);
    hintsFor.mockResolvedValue(undefined);
    await type(`${START}x|`);
    expect(labels()).toEqual([]);
  });

  it('leaves Enter to the text while no list is open', async () => {
    bar(offering());
    expect(await fireEvent.keyDown(input(), { key: 'Enter' })).toBe(true);
    expect(await fireEvent.keyDown(input(), { key: 'Tab' })).toBe(true);
  });
});
