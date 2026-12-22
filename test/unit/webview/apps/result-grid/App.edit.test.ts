import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import type { CellValue } from '../../../../../src/shared/cell-value';
import {
  resultGridProtocol,
  type ResultGridProtocol,
  type ResultTab,
} from '../../../../../src/shared/protocols/result-grid';
import { RpcPeer } from '../../../../../src/shared/rpc';
import App from '../../../../../webview/src/apps/result-grid/App.svelte';
import { createTranslator } from '../../../../../webview/src/lib/i18n';
import { createLinkedTransports, flush } from '../../../../helpers/rpc';

type HostPeer = RpcPeer<ResultGridProtocol['host'], ResultGridProtocol['webview']>;
interface EditAnswer {
  ok: boolean;
  error?: 'not-null' | 'invalid-integer' | 'not-editable';
}

const EDITABLE_TAB: ResultTab = {
  id: 'result-1',
  title: 'SELECT * FROM users',
  statement: 'SELECT * FROM users',
  columns: [{ name: 'id' }, { name: 'name' }, { name: 'active' }, { name: 'status' }],
  rowCount: 2,
  truncated: false,
  durationMs: 3,
  changedCells: 0,
  insertedRows: 0,
  deletedRows: 0,
  revision: 0,
  edit: {
    editable: true,
    columns: [
      { dataType: 'int', kind: 'integer', nullable: false },
      { dataType: 'varchar(20)', kind: 'text', nullable: true },
      { dataType: 'boolean', kind: 'boolean', nullable: true },
      { dataType: "enum('new','paid')", kind: 'enum', nullable: false, options: ['new', 'paid'] },
    ],
  },
};

const ROWS: CellValue[][] = [
  [1, 'alice', true, 'new'],
  [2, null, false, 'paid'],
];

interface Served {
  rows: CellValue[][];
  changes: { row: number; column: number; kind: 'value' | 'default' }[];
  states: { row: number; state: 'inserted' | 'deleted' }[];
}

async function open(tab: ResultTab = EDITABLE_TAB, answer: EditAnswer = { ok: true }) {
  const transports = createLinkedTransports();
  const host: HostPeer = new RpcPeer({
    local: resultGridProtocol.host,
    remote: resultGridProtocol.webview,
    transport: transports.host,
  });
  const rpc = new RpcPeer({
    local: resultGridProtocol.webview,
    remote: resultGridProtocol.host,
    transport: transports.webview,
  });
  const served: Served = { rows: ROWS, changes: [], states: [] };
  const rowsHandler = vi.fn(
    ({ resultId, offset, limit }: { resultId: string; offset: number; limit: number }) => ({
      resultId,
      offset,
      rows: served.rows.slice(offset, offset + limit),
      rowCount: served.rows.length,
      changes: served.changes,
      states: served.states,
    }),
  );
  const edits = vi.fn((_: unknown) => answer);
  const rowActions = vi.fn((_: unknown): { ok: boolean; error?: 'row-deleted'; row?: number } => ({
    ok: true,
  }));
  host.handle('rows', rowsHandler);
  host.handle('editCell', edits);
  host.handle('rowAction', rowActions);
  const saves = vi.fn((_: unknown): { ok: boolean; message?: string; statement?: string } => ({
    ok: true,
  }));
  const previews = vi.fn((_: unknown): { ok: boolean; message?: string } => ({ ok: true }));
  const discards = vi.fn((_: unknown) => ({ ok: true }));
  host.handle('saveChanges', saves);
  host.handle('previewChanges', previews);
  host.handle('discardChanges', discards);
  render(App, { props: { rpc, t: createTranslator('en') } });
  await flush();
  host.emit('state', { tabs: [tab], activeId: tab.id, running: false });
  await waitFor(() => {
    expect(cells().length).toBeGreaterThan(0);
  });
  return { host, served, edits, rowActions, rowsHandler, tab, saves, previews, discards };
}

function cells(): HTMLElement[] {
  return screen
    .queryAllByRole('gridcell')
    .filter((item) => item.getAttribute('data-column') !== null);
}

function cell(row: number, column: number): HTMLElement {
  const found = cells().filter((item) => item.getAttribute('data-column') === String(column))[row];
  if (found === undefined) {
    throw new Error(`no cell at ${row},${column}`);
  }
  return found;
}

/** Lists of the page itself, not cell editors: the page size of a table view. */
const TOOLBAR_MENUS = ['page-size'];

/** The editor a cell opens; the page's own lists are not it. */
function queryEditor(): HTMLElement | null {
  return (
    screen
      .queryAllByRole('combobox')
      .find((item) => !TOOLBAR_MENUS.includes(item.getAttribute('data-testid') ?? '')) ?? null
  );
}

async function findEditor(): Promise<HTMLElement> {
  return waitFor(() => {
    const found = queryEditor();
    if (found === null) {
      throw new Error('no editor');
    }
    return found;
  });
}

describe('result grid editing', () => {
  it('opens an editor on double-click, filled with the exact value', async () => {
    await open();
    await fireEvent.dblClick(cell(0, 1));
    const input = await screen.findByDisplayValue('alice');
    expect(input.tagName).toBe('INPUT');
  });

  it('sends the typed text on Enter and closes the editor', async () => {
    const { edits } = await open();
    await fireEvent.dblClick(cell(0, 1));
    const input = await screen.findByDisplayValue('alice');
    await fireEvent.input(input, { target: { value: 'bob' } });
    await fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(edits).toHaveBeenCalledWith({
        resultId: 'result-1',
        row: 0,
        column: 1,
        input: { kind: 'text', text: 'bob' },
      });
    });
    await waitFor(() => {
      expect(screen.queryByDisplayValue('bob')).toBeNull();
    });
  });

  it('opens with Enter on the selected cell and sends nothing on Escape', async () => {
    const { edits } = await open();
    await fireEvent.pointerDown(cell(1, 0), { button: 0 });
    await fireEvent.keyDown(screen.getByTestId('grid'), { key: 'Enter' });
    const input = await screen.findByDisplayValue('2');
    await fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByDisplayValue('2')).toBeNull();
    });
    expect(edits).not.toHaveBeenCalled();
  });

  it('leaves NULL alone when nothing was typed (V17.4)', async () => {
    const { edits } = await open();
    await fireEvent.dblClick(cell(1, 1));
    const input = await waitFor(() => {
      const found = document.querySelector<HTMLInputElement>('input.editor');
      if (found === null) {
        throw new Error('no editor');
      }
      return found;
    });
    expect(input.value).toBe('');
    await fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(document.querySelector('input.editor')).toBeNull();
    });
    expect(edits).not.toHaveBeenCalled();
  });

  it('writes an empty text when the user typed and erased', async () => {
    const { edits } = await open();
    await fireEvent.dblClick(cell(0, 1));
    const input = await screen.findByDisplayValue('alice');
    await fireEvent.input(input, { target: { value: '' } });
    await fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(edits).toHaveBeenCalledWith(
        expect.objectContaining({ input: { kind: 'text', text: '' } }),
      );
    });
  });

  it('edits a text with line breaks in its dialog, which keeps them (V17.4)', async () => {
    const { host, served, edits, tab } = await open();
    served.rows = [[1, 'line one\r\nline two', true, 'new'], ROWS[1] ?? []];
    host.emit('state', { tabs: [{ ...tab, revision: 1 }], activeId: tab.id, running: false });
    await waitFor(() => {
      expect(cell(0, 1).textContent).toContain('line one');
    });
    await fireEvent.dblClick(cell(0, 1));
    const area = await screen.findByTestId<HTMLTextAreaElement>('value-dialog-text');
    expect(document.querySelector('input.editor')).toBeNull();
    // A text area gives line feeds back; the value had Windows line ends.
    await fireEvent.input(area, { target: { value: 'line one\nline 2' } });
    await fireEvent.keyDown(area, { key: 'Enter', ctrlKey: true });
    await waitFor(() => {
      expect(edits).toHaveBeenCalledWith(
        expect.objectContaining({ input: { kind: 'text', text: 'line one\r\nline 2' } }),
      );
    });
  });

  it('keeps the editor open and says why when the host refuses', async () => {
    await open(EDITABLE_TAB, { ok: false, error: 'invalid-integer' });
    await fireEvent.dblClick(cell(0, 0));
    const input = await screen.findByDisplayValue('1');
    await fireEvent.input(input, { target: { value: 'abc' } });
    await fireEvent.keyDown(input, { key: 'Enter' });
    const tip = await screen.findByTestId('edit-error');
    expect(tip.textContent).toBe('Enter a whole number');
    expect(screen.getByDisplayValue('abc')).toBeTruthy();
  });

  it('gives a boolean and an enum a choice instead of free text', async () => {
    await open();
    await fireEvent.dblClick(cell(0, 2));
    const bool = await findEditor();
    expect([...bool.querySelectorAll('option')].map((option) => option.textContent)).toEqual([
      'true',
      'false',
    ]);
    await fireEvent.keyDown(bool, { key: 'Escape' });
    await waitFor(() => {
      expect(queryEditor()).toBeNull();
    });
    await fireEvent.dblClick(cell(0, 3));
    const status = await findEditor();
    expect([...status.querySelectorAll('option')].map((option) => option.textContent)).toEqual([
      'new',
      'paid',
    ]);
  });

  it('sends a chosen value at once', async () => {
    const { edits } = await open();
    await fireEvent.dblClick(cell(0, 3));
    const status = await findEditor();
    await fireEvent.change(status, { target: { value: 'paid' } });
    await waitFor(() => {
      expect(edits).toHaveBeenCalledWith({
        resultId: 'result-1',
        row: 0,
        column: 3,
        input: { kind: 'text', text: 'paid' },
      });
    });
  });

  it('sets NULL and DEFAULT from the buttons for the focused cell', async () => {
    const { edits } = await open();
    await fireEvent.pointerDown(cell(0, 1), { button: 0 });
    await fireEvent.click(screen.getByRole('button', { name: 'Set NULL' }));
    await waitFor(() => {
      expect(edits).toHaveBeenCalledWith({
        resultId: 'result-1',
        row: 0,
        column: 1,
        input: { kind: 'null' },
      });
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Set DEFAULT' }));
    await waitFor(() => {
      expect(edits).toHaveBeenCalledWith({
        resultId: 'result-1',
        row: 0,
        column: 1,
        input: { kind: 'default' },
      });
    });
  });

  it('disables Set NULL on a column that is NOT NULL', async () => {
    await open();
    await fireEvent.pointerDown(cell(0, 0), { button: 0 });
    await waitFor(() => {
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Set NULL' }).disabled).toBe(
        true,
      );
    });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Set DEFAULT' }).disabled).toBe(
      false,
    );
  });

  it('sets NULL with the Delete key', async () => {
    const { edits } = await open();
    await fireEvent.pointerDown(cell(0, 1), { button: 0 });
    await fireEvent.keyDown(screen.getByTestId('grid'), { key: 'Delete' });
    await waitFor(() => {
      expect(edits).toHaveBeenCalledWith({
        resultId: 'result-1',
        row: 0,
        column: 1,
        input: { kind: 'null' },
      });
    });
  });

  it('shows why an action failed', async () => {
    await open(EDITABLE_TAB, { ok: false, error: 'not-null' });
    await fireEvent.pointerDown(cell(0, 1), { button: 0 });
    await fireEvent.click(screen.getByRole('button', { name: 'Set NULL' }));
    const problem = await screen.findByTestId('action-error');
    expect(problem.textContent).toBe('This column does not accept NULL');
  });

  it('highlights a changed cell and labels a DEFAULT', async () => {
    const { host, served, tab } = await open();
    served.rows = [
      [1, 'bob', true, 'new'],
      [2, null, false, 'paid'],
    ];
    served.changes = [
      { row: 0, column: 1, kind: 'value' },
      { row: 1, column: 1, kind: 'default' },
    ];
    host.emit('state', {
      tabs: [{ ...tab, revision: 2, changedCells: 2 }],
      activeId: tab.id,
      running: false,
    });
    await waitFor(() => {
      // On screen the value; for screen readers a word that it is not saved yet.
      expect(cell(0, 1).textContent.trim()).toBe('bob (changed, not saved)');
      expect(cell(0, 1).querySelector('.sr-only')?.textContent).toBe('(changed, not saved)');
    });
    expect(cell(0, 1).classList.contains('changed')).toBe(true);
    expect(cell(1, 1).textContent.trim()).toBe('DEFAULT (changed, not saved)');
    expect(cell(1, 1).classList.contains('defaulted')).toBe(true);
    expect(cell(0, 0).classList.contains('changed')).toBe(false);
    expect(screen.getByTestId('changed-count').textContent.trim()).toBe('2 unsaved changes');
  });

  it('reads the rows again when only the pending changes moved', async () => {
    const { host, rowsHandler, tab } = await open();
    const before = rowsHandler.mock.calls.length;
    host.emit('state', {
      tabs: [{ ...tab, revision: 1, changedCells: 1 }],
      activeId: tab.id,
      running: false,
    });
    await waitFor(() => {
      expect(rowsHandler.mock.calls.length).toBeGreaterThan(before);
    });
  });

  it('is read-only without an editor, buttons or hint for a read-only result', async () => {
    const { edit: _edit, ...rest } = EDITABLE_TAB;
    const { edits } = await open({ ...rest, edit: { editable: false, reason: 'no-key' } });
    await fireEvent.dblClick(cell(0, 1));
    await fireEvent.pointerDown(cell(0, 1), { button: 0 });
    await fireEvent.keyDown(screen.getByTestId('grid'), { key: 'Enter' });
    await fireEvent.keyDown(screen.getByTestId('grid'), { key: 'Delete' });
    await flush();
    // The SQL bar above the grid is a text box too; only the cell editor matters here.
    expect(queryEditor()).toBeNull();
    expect(screen.queryByTestId('editbar')).toBeNull();
    expect(edits).not.toHaveBeenCalled();
  });

  it('does not edit a computed column', async () => {
    const tab: ResultTab = {
      ...EDITABLE_TAB,
      edit: {
        editable: true,
        columns: [
          { dataType: 'int', kind: 'integer', nullable: false },
          null,
          { dataType: 'blob', kind: 'binary', nullable: true },
          { dataType: 'int', kind: 'integer', nullable: true },
        ],
      },
    };
    await open(tab);
    await fireEvent.dblClick(cell(0, 1));
    await fireEvent.dblClick(cell(0, 2));
    await flush();
    expect(queryEditor()).toBeNull();
  });

  describe('rows', () => {
    it('adds a row with the button, scrolling to the one the host made', async () => {
      const { rowActions } = await open();
      rowActions.mockReturnValueOnce({ ok: true, row: 2 });
      await fireEvent.click(screen.getByRole('button', { name: 'Add row' }));
      await waitFor(() => {
        expect(rowActions).toHaveBeenCalledWith({ resultId: 'result-1', action: 'add', rows: [] });
      });
    });

    it('adds a row with the Insert key', async () => {
      const { rowActions } = await open();
      await fireEvent.keyDown(screen.getByTestId('grid'), { key: 'Insert' });
      await waitFor(() => {
        expect(rowActions).toHaveBeenCalledWith({ resultId: 'result-1', action: 'add', rows: [] });
      });
    });

    it('duplicates and deletes every row the selection touches', async () => {
      const { rowActions } = await open();
      await fireEvent.pointerDown(cell(0, 1), { button: 0 });
      await fireEvent.pointerEnter(cell(1, 2));
      await fireEvent.click(screen.getByRole('button', { name: 'Duplicate' }));
      await waitFor(() => {
        expect(rowActions).toHaveBeenCalledWith({
          resultId: 'result-1',
          action: 'duplicate',
          rows: [0, 1],
        });
      });
      await fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
      await waitFor(() => {
        expect(rowActions).toHaveBeenCalledWith({
          resultId: 'result-1',
          action: 'delete',
          rows: [0, 1],
        });
      });
    });

    it('deletes with Ctrl+Delete, while plain Delete still sets NULL', async () => {
      const { rowActions, edits } = await open();
      await fireEvent.pointerDown(cell(1, 1), { button: 0 });
      await fireEvent.keyDown(screen.getByTestId('grid'), { key: 'Delete', ctrlKey: true });
      await waitFor(() => {
        expect(rowActions).toHaveBeenCalledWith({
          resultId: 'result-1',
          action: 'delete',
          rows: [1],
        });
      });
      expect(edits).not.toHaveBeenCalled();
    });

    it('shows deleted and new rows and offers Restore only for deleted ones', async () => {
      const { host, served, rowActions, tab } = await open();
      served.states = [{ row: 1, state: 'deleted' }];
      host.emit('state', {
        tabs: [{ ...tab, revision: 1, deletedRows: 1 }],
        activeId: tab.id,
        running: false,
      });
      await waitFor(() => {
        expect(screen.getAllByRole('row').some((row) => row.classList.contains('deleted'))).toBe(
          true,
        );
      });
      await fireEvent.pointerDown(cell(0, 0), { button: 0 });
      await waitFor(() => {
        expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Restore' }).disabled).toBe(
          true,
        );
      });
      await fireEvent.pointerDown(cell(1, 0), { button: 0 });
      await waitFor(() => {
        expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Restore' }).disabled).toBe(
          false,
        );
      });
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Delete' }).disabled).toBe(true);
      await fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
      await waitFor(() => {
        expect(rowActions).toHaveBeenCalledWith({
          resultId: 'result-1',
          action: 'restore',
          rows: [1],
        });
      });
    });

    it('marks new and deleted rows by a sign and in words, not by colour alone', async () => {
      const { host, served, tab } = await open();
      served.rows = [...ROWS, [null, null, null, null]];
      served.states = [
        { row: 0, state: 'deleted' },
        { row: 2, state: 'inserted' },
      ];
      host.emit('state', {
        tabs: [{ ...tab, revision: 1, insertedRows: 1, deletedRows: 1 }],
        activeId: tab.id,
        running: false,
      });
      const header = (row: number): HTMLElement | undefined =>
        screen.getAllByRole('rowheader')[row];
      await waitFor(() => {
        expect(header(2)?.querySelector('.mark')?.textContent).toBe('+');
      });
      expect(header(2)?.querySelector('.mark')?.getAttribute('aria-hidden')).toBe('true');
      expect(header(2)?.querySelector('.sr-only')?.textContent).toBe('new row,');
      expect(header(0)?.querySelector('.mark')?.textContent).toBe('−');
      expect(header(0)?.querySelector('.sr-only')?.textContent).toBe('deleted row,');
      expect(header(1)?.querySelector('.mark')).toBeNull();
      expect(header(1)?.textContent.trim()).toBe('2');
    });

    it('grows the grid by the rows waiting to be inserted', async () => {
      const { host, served, tab } = await open();
      served.rows = [...ROWS, [null, null, null, null]];
      served.states = [{ row: 2, state: 'inserted' }];
      host.emit('state', {
        tabs: [{ ...tab, revision: 1, insertedRows: 1 }],
        activeId: tab.id,
        running: false,
      });
      await waitFor(() => {
        expect(
          screen.getAllByRole('row').filter((row) => row.classList.contains('inserted')),
        ).toHaveLength(1);
      });
      expect(screen.getByTestId('grid').getAttribute('aria-rowcount')).toBe('4');
      expect(screen.getByTestId('changed-count').textContent.trim()).toBe('1 unsaved changes');
    });

    it('says why a row action was refused', async () => {
      const { rowActions } = await open();
      rowActions.mockReturnValueOnce({ ok: false, error: 'row-deleted' });
      await fireEvent.click(screen.getByRole('button', { name: 'Add row' }));
      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toContain('marked for deletion');
    });

    it('offers no row actions on a read-only result', async () => {
      const { edit: _edit, ...rest } = EDITABLE_TAB;
      const { rowActions } = await open({ ...rest, edit: { editable: false, reason: 'view' } });
      await fireEvent.keyDown(screen.getByTestId('grid'), { key: 'Insert' });
      await fireEvent.keyDown(screen.getByTestId('grid'), { key: 'Delete', ctrlKey: true });
      await flush();
      expect(screen.queryByRole('button', { name: 'Add row' })).toBeNull();
      expect(rowActions).not.toHaveBeenCalled();
    });
  });

  describe('saving', () => {
    async function withPending() {
      const harness = await open();
      harness.host.emit('state', {
        tabs: [{ ...harness.tab, revision: 1, changedCells: 2, insertedRows: 1 }],
        activeId: harness.tab.id,
        running: false,
      });
      await screen.findByTestId('changes-bar');
      // The rows are read again after the state moved.
      await waitFor(() => {
        expect(cells().length).toBeGreaterThan(1);
      });
      return harness;
    }

    it('shows no changes bar while nothing is pending', async () => {
      await open();
      expect(screen.queryByTestId('changes-bar')).toBeNull();
    });

    it('counts every kind of pending change on the Save button', async () => {
      await withPending();
      expect(screen.getByRole('button', { name: 'Save 3 changes' })).toBeTruthy();
    });

    it('saves and asks the host for nothing else', async () => {
      const { saves } = await withPending();
      await fireEvent.click(screen.getByRole('button', { name: 'Save 3 changes' }));
      await waitFor(() => {
        expect(saves).toHaveBeenCalledWith({ resultId: 'result-1' });
      });
      expect(screen.queryByTestId('save-error')).toBeNull();
    });

    it('saves with Ctrl+S', async () => {
      const { saves } = await withPending();
      await fireEvent.keyDown(screen.getByTestId('grid'), { key: 's', ctrlKey: true });
      await waitFor(() => {
        expect(saves).toHaveBeenCalledOnce();
      });
    });

    it('shows why a save failed and the statement that failed', async () => {
      const { saves } = await withPending();
      saves.mockReturnValueOnce({
        ok: false,
        message: 'Duplicate entry',
        statement: 'UPDATE users SET id = 1',
      });
      await fireEvent.click(screen.getByRole('button', { name: 'Save 3 changes' }));
      const problem = await screen.findByTestId('save-error');
      expect(problem.textContent).toContain('Duplicate entry');
      expect(problem.textContent).toContain('UPDATE users SET id = 1');
    });

    it('clears the failure on the next try', async () => {
      const { saves } = await withPending();
      saves.mockReturnValueOnce({ ok: false, message: 'Nope' });
      await fireEvent.click(screen.getByRole('button', { name: 'Save 3 changes' }));
      await screen.findByTestId('save-error');
      await fireEvent.click(screen.getByRole('button', { name: 'Save 3 changes' }));
      await waitFor(() => {
        expect(screen.queryByTestId('save-error')).toBeNull();
      });
    });

    it('previews the SQL and shows a refusal', async () => {
      const { previews } = await withPending();
      previews.mockReturnValueOnce({ ok: false, message: 'There are no changes to save' });
      await fireEvent.click(screen.getByRole('button', { name: 'Preview SQL' }));
      await waitFor(() => {
        expect(previews).toHaveBeenCalledWith({ resultId: 'result-1' });
      });
      expect((await screen.findByTestId('save-error')).textContent).toContain('no changes');
    });

    it('discards through the host, which asks the user first', async () => {
      const { discards } = await withPending();
      await fireEvent.click(screen.getByRole('button', { name: 'Discard all' }));
      await waitFor(() => {
        expect(discards).toHaveBeenCalledWith({ resultId: 'result-1' });
      });
    });

    it('reverts the selected rows', async () => {
      const { rowActions } = await withPending();
      await fireEvent.pointerDown(cell(1, 0), { button: 0 });
      await fireEvent.click(screen.getByRole('button', { name: 'Revert rows' }));
      await waitFor(() => {
        expect(rowActions).toHaveBeenCalledWith({
          resultId: 'result-1',
          action: 'revert',
          rows: [1],
        });
      });
    });

    it('does not save with Ctrl+S when there is nothing pending', async () => {
      const { saves } = await open();
      await fireEvent.keyDown(screen.getByTestId('grid'), { key: 's', ctrlKey: true });
      await flush();
      expect(saves).not.toHaveBeenCalled();
    });

    it('does not save with Ctrl+S on a read-only result', async () => {
      const { edit: _edit, ...rest } = EDITABLE_TAB;
      const { saves } = await open({
        ...rest,
        changedCells: 1,
        edit: { editable: false, reason: 'view' },
      });
      await fireEvent.keyDown(screen.getByTestId('grid'), { key: 's', ctrlKey: true });
      await flush();
      expect(saves).not.toHaveBeenCalled();
    });
  });

  describe('NOT NULL columns', () => {
    function marked(): string[] {
      return screen
        .getAllByRole('columnheader')
        .filter((header) => header.querySelector('[data-testid="not-null"]') !== null)
        .map((header) => header.getAttribute('data-column') ?? '');
    }

    it('shows a red mark in the header of each NOT NULL column only', async () => {
      await open();
      expect(marked()).toEqual(['0', '3']);
      const first = screen
        .getAllByRole('columnheader')
        .find((header) => header.getAttribute('data-column') === '0');
      expect(first?.textContent).toContain('NOT NULL: a value is required');
      expect(first?.querySelector('[data-testid="not-null"]')?.getAttribute('aria-hidden')).toBe(
        'true',
      );
    });

    it('shows no mark when the result is read-only', async () => {
      const { edit: _edit, ...rest } = EDITABLE_TAB;
      await open({ ...rest, edit: { editable: false, reason: 'view' } });
      expect(marked()).toEqual([]);
    });
  });
});
