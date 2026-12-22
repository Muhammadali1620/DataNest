import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import {
  resultGridProtocol,
  type ResultGridProtocol,
  type ResultGridState,
  type ResultTab,
} from '../../../../../src/shared/protocols/result-grid';
import { RpcPeer } from '../../../../../src/shared/rpc';
import App from '../../../../../webview/src/apps/result-grid/App.svelte';
import { MIN_COLUMN_WIDTH } from '../../../../../webview/src/apps/result-grid/columns';
import { createTranslator } from '../../../../../webview/src/lib/i18n';
import { chooseFromMenu, menuLabels } from '../../../../helpers/webview/menu';
import { createLinkedTransports, flush } from '../../../../helpers/rpc';

type HostPeer = RpcPeer<ResultGridProtocol['host'], ResultGridProtocol['webview']>;

function tab(overrides: Partial<ResultTab> = {}): ResultTab {
  return {
    id: 'result-1',
    title: 'SELECT 1',
    statement: 'SELECT 1',
    columns: [{ name: 'id', dataType: 'int' }, { name: 'email' }],
    rowCount: 2,
    truncated: false,
    durationMs: 7,
    changedCells: 0,
    insertedRows: 0,
    deletedRows: 0,
    revision: 0,
    ...overrides,
  };
}

function setup(lang = 'en') {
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
  const ready = vi.fn();
  const selected = vi.fn();
  const cancelled = vi.fn();
  const copied = vi.fn();
  const revealed = vi.fn();
  const exported = vi.fn();
  const charted = vi.fn();
  const pinned = vi.fn();
  const history = vi.fn();
  host.on('ready', ready);
  host.on('selectTab', selected);
  host.on('cancel', cancelled);
  host.on('copyText', copied);
  host.on('revealError', revealed);
  host.on('exportResult', exported);
  host.on('chartResult', charted);
  host.on('pinResult', pinned);
  host.on('openHistory', history);
  const view = render(App, { props: { rpc, t: createTranslator(lang) } });
  return {
    host,
    rpc,
    ready,
    selected,
    cancelled,
    copied,
    revealed,
    exported,
    charted,
    pinned,
    history,
    view,
  };
}

const ROWS = [
  [1, 'alice@example.com'],
  [2, null],
];

/** Serves windows the way the host does: only the rows that were asked for. */
function serveRows(host: HostPeer, rows = ROWS): ReturnType<typeof vi.fn> {
  const handler = vi.fn(
    ({ resultId, offset, limit }: { resultId: string; offset: number; limit: number }) => ({
      resultId,
      offset,
      rows: rows.slice(offset, offset + limit),
      rowCount: rows.length,
      changes: [],
      states: [],
    }),
  );
  host.handle('rows', handler);
  return handler;
}

async function withState(state: ResultGridState, lang = 'en') {
  const harness = setup(lang);
  const handler = serveRows(harness.host);
  await flush();
  harness.host.emit('state', state);
  // The page renders the state asynchronously; every test starts after that.
  // ("Loading…" is no good as a signal: a row awaiting its cells says the same.)
  if (state.tabs.length > 0) {
    await waitFor(() => {
      expect(screen.queryByTestId('sql-bar')).not.toBeNull();
    });
  }
  return { ...harness, handler };
}

/** Row-number plus cell texts of every data row, in order. */
function cellTexts(): string[][] {
  return screen
    .getAllByRole('row')
    .filter((row) => row.querySelector('[role="gridcell"]') !== null)
    .map((row) =>
      [...row.querySelectorAll('[role="rowheader"], [role="gridcell"]')].map((cell) =>
        cell.textContent.trim(),
      ),
    );
}

function headerTexts(): string[] {
  return screen.getAllByRole('columnheader').map((cell) => cell.textContent.trim());
}

describe('result grid App', () => {
  it('tells the host it is ready and waits for state', async () => {
    const { ready } = setup();
    await flush();
    expect(ready).toHaveBeenCalledOnce();
    expect(screen.getByText('Loading…')).toBeTruthy();
  });

  it('invites the user to run a query when there are no results', async () => {
    await withState({ tabs: [], running: false });
    await waitFor(() => {
      expect(screen.getByText('Run a query to see results here')).toBeTruthy();
    });
  });

  it('says it is running when a statement is in flight with no result yet', async () => {
    await withState({ tabs: [], running: true });
    await waitFor(() => {
      expect(screen.getByText('Running…')).toBeTruthy();
    });
  });

  it('shows the rows of the active result', async () => {
    const { handler } = await withState({ tabs: [tab()], activeId: 'result-1', running: false });
    await waitFor(() => {
      expect(screen.getByTestId('grid')).toBeTruthy();
    });
    // The window never exceeds the result: two rows means a limit of two.
    expect(handler).toHaveBeenCalledWith({ resultId: 'result-1', offset: 0, limit: 2 });
    await waitFor(() => {
      expect(cellTexts()).toEqual([
        ['1', '1', 'alice@example.com'],
        ['2', '2', 'NULL'],
      ]);
    });
  });

  it('shows the column names with their types, in order, after the gutter', async () => {
    await withState({ tabs: [tab()], activeId: 'result-1', running: false });
    await waitFor(() => {
      expect(headerTexts()).toEqual(['', 'id int', 'email']);
    });
  });

  it('numbers the rows from one', async () => {
    await withState({ tabs: [tab()], activeId: 'result-1', running: false });
    await waitFor(() => {
      expect(cellTexts().map((row) => row[0])).toEqual(['1', '2']);
    });
  });

  // jsdom does no layout, so the geometry is checked on the inline styles: in the
  // editor the first row was drawn at the top of the canvas, under the header.
  it('places the first row below the header, and makes room for the header', async () => {
    await withState({ tabs: [tab()], activeId: 'result-1', running: false });
    await waitFor(() => {
      expect(cellTexts()).toHaveLength(2);
    });
    const header = screen.getAllByRole('row')[0];
    const data = screen.getAllByRole('row').slice(1);
    expect(header?.querySelector('[role="columnheader"]')).not.toBeNull();
    expect(data.map((row) => row.style.top)).toEqual(['46px', '78px']);
    expect(header?.style.height).toBe('46px');
    expect(header?.parentElement?.style.height).toBe('110px');
  });

  it('summarizes the row count and the time', async () => {
    await withState({ tabs: [tab()], activeId: 'result-1', running: false });
    await waitFor(() => {
      expect(screen.getByTestId('summary').textContent).toContain('2 rows · 7 ms');
    });
  });

  it('summarizes affected rows for a write', async () => {
    await withState({
      tabs: [tab({ affectedRows: 5, rowCount: 0, columns: [] })],
      activeId: 'result-1',
      running: false,
    });
    await waitFor(() => {
      expect(screen.getByTestId('summary').textContent).toContain('5 rows affected · 7 ms');
    });
  });

  it('warns when the row limit cut the result', async () => {
    await withState({ tabs: [tab({ truncated: true })], activeId: 'result-1', running: false });
    await waitFor(() => {
      expect(screen.getByTestId('summary').textContent).toContain('the row limit cut this result');
    });
  });

  describe('edit badge', () => {
    it('shows that a result is editable', async () => {
      await withState({
        tabs: [tab({ edit: { editable: true } })],
        activeId: 'result-1',
        running: false,
      });
      await waitFor(() => {
        expect(screen.getByTestId('edit-badge').textContent.trim()).toBe('Editable');
      });
    });

    it('shows read-only with the reason as the tooltip, in the page language', async () => {
      await withState(
        {
          tabs: [tab({ edit: { editable: false, reason: 'no-key' } })],
          activeId: 'result-1',
          running: false,
        },
        'ru',
      );
      await waitFor(() => {
        const badge = screen.getByTestId('edit-badge');
        expect(badge.textContent.trim()).toBe('Только чтение');
        expect(badge.getAttribute('title')).toContain('ключа');
      });
    });

    it('shows nothing for a result without editing information', async () => {
      await withState({ tabs: [tab()], activeId: 'result-1', running: false });
      await waitFor(() => {
        expect(screen.getByTestId('summary')).toBeTruthy();
      });
      expect(screen.queryByTestId('edit-badge')).toBeNull();
    });
  });

  it('shows the error of a failed statement and asks for no rows', async () => {
    const { handler } = await withState({
      tabs: [tab({ error: { code: 'syntax', message: 'near "SELEC"' }, rowCount: 0 })],
      activeId: 'result-1',
      running: false,
    });
    await waitFor(() => {
      expect(screen.getByTestId('error').textContent).toContain('near "SELEC"');
    });
    expect(handler).not.toHaveBeenCalled();
    expect(screen.queryByTestId('grid')).toBeNull();
  });

  describe('tabs', () => {
    const two = {
      tabs: [tab(), tab({ id: 'result-2', title: 'SELECT 2', statement: 'SELECT 2' })],
      activeId: 'result-2',
      running: false,
    } satisfies ResultGridState;

    it('shows one tab per result and marks the active one', async () => {
      await withState(two);
      await waitFor(() => {
        expect(screen.getAllByRole('tab')).toHaveLength(2);
      });
      const active = screen.getAllByRole('tab').filter((item) => item.ariaSelected === 'true');
      expect(active).toHaveLength(1);
      expect(active[0]?.textContent.trim()).toBe('SELECT 2');
    });

    it('tells the host when the user switches tab, and loads its rows', async () => {
      const { selected, handler } = await withState(two);
      await waitFor(() => {
        expect(screen.getAllByRole('tab')).toHaveLength(2);
      });
      handler.mockClear();
      await fireEvent.click(screen.getByRole('tab', { name: 'SELECT 1' }));
      await waitFor(() => {
        expect(selected).toHaveBeenCalledWith({ resultId: 'result-1' });
      });
      expect(handler).toHaveBeenCalledWith({ resultId: 'result-1', offset: 0, limit: 2 });
    });

    it('does nothing when the active tab is clicked again', async () => {
      const { selected } = await withState(two);
      await waitFor(() => {
        expect(screen.getAllByRole('tab')).toHaveLength(2);
      });
      await fireEvent.click(screen.getByRole('tab', { name: 'SELECT 2' }));
      await flush();
      expect(selected).not.toHaveBeenCalled();
    });

    it('offers a cancel button only while running', async () => {
      const { host } = await withState({ ...two, running: true });
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
      });
      host.emit('state', { ...two, running: false });
      await waitFor(() => {
        expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
      });
    });

    it('asks the host to cancel when the button is pressed', async () => {
      const { cancelled } = await withState({ ...two, running: true });
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
      });
      await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => {
        expect(cancelled).toHaveBeenCalledOnce();
      });
    });
  });

  it('reports a failure to load rows', async () => {
    const harness = setup();
    harness.host.handle('rows', () => {
      throw new Error('The result is gone');
    });
    await flush();
    harness.host.emit('state', { tabs: [tab()], activeId: 'result-1', running: false });
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('The result is gone');
    });
  });

  it('renders row text as text, never as HTML', async () => {
    const harness = setup();
    serveRows(harness.host, [[1, '<img src=x onerror=alert(1)>']]);
    await flush();
    harness.host.emit('state', {
      tabs: [tab({ rowCount: 1 })],
      activeId: 'result-1',
      running: false,
    });
    await waitFor(() => {
      expect(cellTexts()).toEqual([['1', '1', '<img src=x onerror=alert(1)>']]);
    });
    expect(document.querySelector('img')).toBeNull();
  });

  it('asks for a window around the visible rows when the result is large', async () => {
    const harness = setup();
    const handler = vi.fn(
      ({ resultId, offset }: { resultId: string; offset: number; limit: number }) => ({
        resultId,
        offset,
        rows: ROWS,
        rowCount: 10_000,
        changes: [],
        states: [],
      }),
    );
    harness.host.handle('rows', handler);
    await flush();
    harness.host.emit('state', {
      tabs: [tab({ rowCount: 10_000 })],
      activeId: 'result-1',
      running: false,
    });
    await waitFor(() => {
      expect(handler).toHaveBeenCalled();
    });
    const asked = handler.mock.calls[0]?.[0];
    expect(asked?.offset).toBe(0);
    // Enough for the viewport and its overscan, and never a whole result.
    expect(asked?.limit).toBeGreaterThanOrEqual(20);
    expect(asked?.limit).toBeLessThan(10_000);
  });

  it('uses the page language', async () => {
    await withState({ tabs: [], running: false }, 'ru');
    await waitFor(() => {
      expect(screen.getByText('Выполните запрос, чтобы увидеть результат')).toBeTruthy();
    });
  });

  describe('virtualization', () => {
    it('renders only a window of rows for a huge result', async () => {
      const harness = setup();
      harness.host.handle('rows', ({ resultId, offset, limit }) => ({
        resultId,
        offset,
        rows: Array.from({ length: limit }, (_, index) => [offset + index, 'x']),
        rowCount: 100_000,
        changes: [],
        states: [],
      }));
      await flush();
      harness.host.emit('state', {
        tabs: [tab({ rowCount: 100_000 })],
        activeId: 'result-1',
        running: false,
      });
      await waitFor(() => {
        expect(cellTexts().length).toBeGreaterThan(0);
      });
      // A hundred thousand rows must never all be in the DOM.
      expect(cellTexts().length).toBeLessThan(100);
    });

    it('sizes the scroll canvas for the whole result', async () => {
      const harness = setup();
      serveRows(harness.host);
      await flush();
      harness.host.emit('state', {
        tabs: [tab({ rowCount: 1000 })],
        activeId: 'result-1',
        running: false,
      });
      await waitFor(() => {
        expect(screen.getByTestId('grid').querySelector('.canvas')).not.toBeNull();
      });
      const canvas = screen.getByTestId('grid').querySelector('.canvas');
      // 1000 rows at 22px each plus the header; the scrollbar must match the result, not the DOM.
      expect(canvas?.getAttribute('style')).toContain('height: 32046px');
    });

    it('exposes the row and column counts for assistive technology', async () => {
      await withState({ tabs: [tab({ rowCount: 500 })], activeId: 'result-1', running: false });
      // The header row and the row-number column count too.
      await waitFor(() => {
        expect(screen.getByTestId('grid').getAttribute('aria-rowcount')).toBe('501');
      });
      expect(screen.getByTestId('grid').getAttribute('aria-colcount')).toBe('3');
    });
  });

  describe('column resize', () => {
    it('offers a separator per column', async () => {
      await withState({ tabs: [tab()], activeId: 'result-1', running: false });
      await waitFor(() => {
        expect(screen.getAllByRole('separator')).toHaveLength(2);
      });
      expect(screen.getByRole('separator', { name: 'Resize column id' })).toBeTruthy();
    });

    it('changes the column width while the pointer moves', async () => {
      await withState({ tabs: [tab()], activeId: 'result-1', running: false });
      await waitFor(() => {
        expect(screen.getAllByRole('separator')).toHaveLength(2);
      });
      const header = screen.getAllByRole('columnheader')[1];
      const grip = screen.getByRole('separator', { name: 'Resize column id' });
      const before = header?.getAttribute('style') ?? '';
      await fireEvent.pointerDown(grip, { clientX: 100, pointerId: 1 });
      await fireEvent.pointerMove(grip, { clientX: 180, pointerId: 1 });
      await waitFor(() => {
        expect(header?.getAttribute('style')).not.toBe(before);
      });
      const width = Number(/width: (\d+)px/.exec(header?.getAttribute('style') ?? '')?.[1]);
      expect(width).toBeGreaterThan(80);
      await fireEvent.pointerUp(grip, { pointerId: 1 });
    });

    it('never narrows a column below the minimum', async () => {
      await withState({ tabs: [tab()], activeId: 'result-1', running: false });
      await waitFor(() => {
        expect(screen.getAllByRole('separator')).toHaveLength(2);
      });
      const header = screen.getAllByRole('columnheader')[1];
      const grip = screen.getByRole('separator', { name: 'Resize column id' });
      await fireEvent.pointerDown(grip, { clientX: 100, pointerId: 1 });
      await fireEvent.pointerMove(grip, { clientX: -5000, pointerId: 1 });
      await waitFor(() => {
        expect(header?.getAttribute('style')).toContain(`width: ${MIN_COLUMN_WIDTH}px`);
      });
      await fireEvent.pointerUp(grip, { pointerId: 1 });
    });

    it('stops following the pointer after the drag ends', async () => {
      await withState({ tabs: [tab()], activeId: 'result-1', running: false });
      await waitFor(() => {
        expect(screen.getAllByRole('separator')).toHaveLength(2);
      });
      const header = screen.getAllByRole('columnheader')[1];
      const grip = screen.getByRole('separator', { name: 'Resize column id' });
      await fireEvent.pointerDown(grip, { clientX: 100, pointerId: 1 });
      await fireEvent.pointerMove(grip, { clientX: 150, pointerId: 1 });
      await fireEvent.pointerUp(grip, { pointerId: 1 });
      const settled = header?.getAttribute('style');
      await fireEvent.pointerMove(grip, { clientX: 400, pointerId: 1 });
      expect(header?.getAttribute('style')).toBe(settled);
    });
  });

  describe('selection and copy', () => {
    async function grid() {
      const harness = await withState({
        tabs: [tab()],
        activeId: 'result-1',
        running: false,
      });
      // A row whose cells have not arrived renders one placeholder cell, so the
      // wait is for cells that carry a column index.
      await waitFor(() => {
        expect(
          screen
            .getAllByRole('gridcell')
            .filter((item) => item.getAttribute('data-column') !== null).length,
        ).toBeGreaterThan(0);
      });
      return harness;
    }

    function cell(row: number, column: number): HTMLElement {
      const cells = screen
        .getAllByRole('gridcell')
        .filter((item) => item.getAttribute('data-column') === String(column));
      const found = cells[row];
      if (found === undefined) {
        throw new Error(`no cell at row ${row}, column ${column}`);
      }
      return found;
    }

    it('selects a cell on click', async () => {
      await grid();
      await fireEvent.pointerDown(cell(0, 0), { button: 0 });
      await waitFor(() => {
        expect(cell(0, 0).getAttribute('aria-selected')).toBe('true');
      });
      expect(cell(0, 1).getAttribute('aria-selected')).toBe('false');
    });

    it('extends the selection by dragging over cells', async () => {
      await grid();
      await fireEvent.pointerDown(cell(0, 0), { button: 0 });
      await fireEvent.pointerEnter(cell(1, 1));
      await waitFor(() => {
        expect(cell(1, 1).getAttribute('aria-selected')).toBe('true');
      });
      expect(cell(0, 1).getAttribute('aria-selected')).toBe('true');
      expect(cell(1, 0).getAttribute('aria-selected')).toBe('true');
    });

    it('stops extending once the pointer is up', async () => {
      await grid();
      await fireEvent.pointerDown(cell(0, 0), { button: 0 });
      await fireEvent.pointerUp(screen.getByTestId('grid'));
      await fireEvent.pointerEnter(cell(1, 1));
      await waitFor(() => {
        expect(cell(0, 0).getAttribute('aria-selected')).toBe('true');
      });
      expect(cell(1, 1).getAttribute('aria-selected')).toBe('false');
    });

    it('extends with shift+click', async () => {
      await grid();
      await fireEvent.pointerDown(cell(0, 0), { button: 0 });
      await fireEvent.pointerUp(screen.getByTestId('grid'));
      await fireEvent.pointerDown(cell(1, 1), { button: 0, shiftKey: true });
      await waitFor(() => {
        expect(cell(0, 1).getAttribute('aria-selected')).toBe('true');
      });
    });

    it('moves the selection with the arrow keys', async () => {
      await grid();
      await fireEvent.pointerDown(cell(0, 0), { button: 0 });
      await fireEvent.keyDown(screen.getByTestId('grid'), { key: 'ArrowRight' });
      await waitFor(() => {
        expect(cell(0, 1).getAttribute('aria-selected')).toBe('true');
      });
      expect(cell(0, 0).getAttribute('aria-selected')).toBe('false');
    });

    it('extends with shift and an arrow key', async () => {
      await grid();
      await fireEvent.pointerDown(cell(0, 0), { button: 0 });
      await fireEvent.keyDown(screen.getByTestId('grid'), { key: 'ArrowDown', shiftKey: true });
      await waitFor(() => {
        expect(cell(1, 0).getAttribute('aria-selected')).toBe('true');
      });
      expect(cell(0, 0).getAttribute('aria-selected')).toBe('true');
    });

    it('selects everything with ctrl+A', async () => {
      await grid();
      await fireEvent.keyDown(screen.getByTestId('grid'), { key: 'a', ctrlKey: true });
      await waitFor(() => {
        expect(cell(1, 1).getAttribute('aria-selected')).toBe('true');
      });
      expect(cell(0, 0).getAttribute('aria-selected')).toBe('true');
    });

    it('copies the selected cell as TSV through the host', async () => {
      const { copied } = await grid();
      await fireEvent.pointerDown(cell(0, 1), { button: 0 });
      await fireEvent.keyDown(screen.getByTestId('grid'), { key: 'c', ctrlKey: true });
      await waitFor(() => {
        expect(copied).toHaveBeenCalledWith({ text: 'alice@example.com' });
      });
    });

    it('copies a range as rows and tabs', async () => {
      const { copied } = await grid();
      await fireEvent.pointerDown(cell(0, 0), { button: 0 });
      await fireEvent.pointerEnter(cell(1, 1));
      await fireEvent.keyDown(screen.getByTestId('grid'), { key: 'c', ctrlKey: true });
      await waitFor(() => {
        expect(copied).toHaveBeenCalledWith({
          // NULL copies as an empty cell, which pastes as blank.
          text: '1\talice@example.com\r\n2\t',
        });
      });
    });

    it('copies every selected row, however many windows they take (V17.4)', async () => {
      const harness = await grid();
      const rows = Array.from({ length: 4500 }, (_, index) => [index, 'x']);
      harness.handler.mockImplementation((params: unknown) => {
        const { resultId, offset, limit } = params as Record<'offset' | 'limit', number> & {
          resultId: string;
        };
        return {
          resultId,
          offset,
          rows: rows.slice(offset, offset + limit),
          rowCount: rows.length,
          changes: [],
          states: [],
        };
      });
      harness.host.emit('state', {
        tabs: [tab({ rowCount: rows.length })],
        activeId: 'result-1',
        running: false,
      });
      await flush();
      await fireEvent.keyDown(screen.getByTestId('grid'), { key: 'a', ctrlKey: true });
      await fireEvent.keyDown(screen.getByTestId('grid'), { key: 'c', ctrlKey: true });
      await waitFor(() => {
        expect(harness.copied).toHaveBeenCalledTimes(1);
      });
      const [{ text }] = harness.copied.mock.calls[0] as [{ text: string }];
      expect(text.split('\r\n')).toHaveLength(4500);
      expect(text.endsWith('4499\tx')).toBe(true);
    });

    it('refuses to copy more rows than a clipboard should hold, and says so', async () => {
      const { host, copied } = await grid();
      host.emit('state', {
        tabs: [tab({ rowCount: 100_001 })],
        activeId: 'result-1',
        running: false,
      });
      await flush();
      await fireEvent.keyDown(screen.getByTestId('grid'), { key: 'a', ctrlKey: true });
      await fireEvent.keyDown(screen.getByTestId('grid'), { key: 'c', ctrlKey: true });
      await waitFor(() => {
        expect(screen.queryByText(/Too many rows to copy/u)).not.toBeNull();
      });
      expect(copied).not.toHaveBeenCalled();
    });

    it('copies nothing when no cell is selected', async () => {
      const { copied } = await grid();
      await fireEvent.keyDown(screen.getByTestId('grid'), { key: 'c', ctrlKey: true });
      await flush();
      expect(copied).not.toHaveBeenCalled();
    });

    it('asks the host for exactly the selected rows', async () => {
      const harness = await grid();
      harness.handler.mockClear();
      await fireEvent.pointerDown(cell(1, 0), { button: 0 });
      await fireEvent.keyDown(screen.getByTestId('grid'), { key: 'c', ctrlKey: true });
      await waitFor(() => {
        expect(harness.handler).toHaveBeenCalledWith({
          resultId: 'result-1',
          offset: 1,
          limit: 1,
        });
      });
    });
  });

  describe('sorting', () => {
    it('asks the host to sort ascending on the first header click', async () => {
      const harness = await withState({
        tabs: [tab()],
        activeId: 'result-1',
        running: false,
      });
      const sort = vi.fn(({ resultId }: { resultId: string }) => ({ resultId, applied: true }));
      harness.host.handle('sort', sort);
      await waitFor(() => {
        expect(screen.getAllByRole('columnheader').length).toBeGreaterThan(1);
      });
      await fireEvent.click(screen.getByRole('button', { name: /^id/ }));
      await waitFor(() => {
        expect(sort).toHaveBeenCalledWith({ resultId: 'result-1', column: 0, direction: 'asc' });
      });
    });

    it('cycles ascending, descending, then back to the server order', async () => {
      const harness = setup();
      serveRows(harness.host);
      const sort = vi.fn(({ resultId }: { resultId: string }) => ({ resultId, applied: true }));
      harness.host.handle('sort', sort);
      await flush();
      harness.host.emit('state', { tabs: [tab()], activeId: 'result-1', running: false });
      await waitFor(() => {
        expect(screen.getAllByRole('columnheader').length).toBeGreaterThan(1);
      });

      await fireEvent.click(screen.getByRole('button', { name: /^id/ }));
      await waitFor(() => {
        expect(sort).toHaveBeenCalledTimes(1);
      });
      // The host answers by re-sending the state with the new order.
      harness.host.emit('state', {
        tabs: [tab({ sort: { column: 0, direction: 'asc' } })],
        activeId: 'result-1',
        running: false,
      });
      await waitFor(() => {
        expect(screen.getAllByRole('columnheader')[1]?.getAttribute('aria-sort')).toBe('ascending');
      });

      await fireEvent.click(screen.getByRole('button', { name: /^id/ }));
      await waitFor(() => {
        expect(sort).toHaveBeenLastCalledWith({
          resultId: 'result-1',
          column: 0,
          direction: 'desc',
        });
      });
      harness.host.emit('state', {
        tabs: [tab({ sort: { column: 0, direction: 'desc' } })],
        activeId: 'result-1',
        running: false,
      });
      await waitFor(() => {
        expect(screen.getAllByRole('columnheader')[1]?.getAttribute('aria-sort')).toBe(
          'descending',
        );
      });

      await fireEvent.click(screen.getByRole('button', { name: /^id/ }));
      await waitFor(() => {
        expect(sort).toHaveBeenLastCalledWith({ resultId: 'result-1', column: 0 });
      });
    });

    it('starts over at ascending when another column is clicked', async () => {
      const harness = await withState({
        tabs: [tab({ sort: { column: 0, direction: 'desc' } })],
        activeId: 'result-1',
        running: false,
      });
      const sort = vi.fn(({ resultId }: { resultId: string }) => ({ resultId, applied: true }));
      harness.host.handle('sort', sort);
      await waitFor(() => {
        expect(screen.getAllByRole('columnheader').length).toBeGreaterThan(2);
      });
      await fireEvent.click(screen.getByRole('button', { name: /^email/ }));
      await waitFor(() => {
        expect(sort).toHaveBeenCalledWith({ resultId: 'result-1', column: 1, direction: 'asc' });
      });
    });

    it('marks unsorted columns as such for assistive technology', async () => {
      await withState({
        tabs: [tab({ sort: { column: 0, direction: 'asc' } })],
        activeId: 'result-1',
        running: false,
      });
      await waitFor(() => {
        expect(screen.getAllByRole('columnheader')[2]?.getAttribute('aria-sort')).toBe('none');
      });
    });

    it('does not sort a failed result', async () => {
      const harness = await withState({
        tabs: [tab({ error: { code: 'syntax', message: 'bad' } })],
        activeId: 'result-1',
        running: false,
      });
      const sort = vi.fn(({ resultId }: { resultId: string }) => ({ resultId, applied: true }));
      harness.host.handle('sort', sort);
      await flush();
      expect(screen.queryByRole('columnheader')).toBeNull();
      expect(sort).not.toHaveBeenCalled();
    });
  });

  describe('quick search', () => {
    function serveSearch(host: HostPeer, matches: number[], total = matches.length) {
      const search = vi.fn(({ resultId }: { resultId: string }) => ({
        resultId,
        rows: matches,
        total,
      }));
      host.handle('search', search);
      return search;
    }

    it('asks the host and reports how many rows matched', async () => {
      const harness = await withState({
        tabs: [tab({ rowCount: 100 })],
        activeId: 'result-1',
        running: false,
      });
      const search = serveSearch(harness.host, [3, 7, 42]);
      await waitFor(() => {
        expect(screen.getByLabelText('Find in results')).toBeTruthy();
      });
      await fireEvent.input(screen.getByLabelText('Find in results'), {
        target: { value: 'example' },
      });
      await waitFor(() => {
        expect(search).toHaveBeenCalledWith({ resultId: 'result-1', text: 'example' });
      });
      await waitFor(() => {
        expect(screen.getByTestId('hits').textContent.trim()).toBe('1 of 3');
      });
    });

    it('keeps the answer of the latest text when an older one comes back last', async () => {
      const harness = await withState({
        tabs: [tab({ rowCount: 100 })],
        activeId: 'result-1',
        running: false,
      });
      // The first search is slow (a big result) and answers after the second.
      let answerFirst: (() => void) | undefined;
      harness.host.handle('search', ({ resultId, text }: { resultId: string; text: string }) =>
        text === 'ex'
          ? new Promise((resolve) => {
              answerFirst = () => {
                resolve({ resultId, rows: [1, 2, 3, 4], total: 4 });
              };
            })
          : { resultId, rows: [9], total: 1 },
      );
      const input = screen.getByLabelText('Find in results');
      await fireEvent.input(input, { target: { value: 'ex' } });
      await waitFor(() => {
        expect(answerFirst).toBeDefined();
      });
      await fireEvent.input(input, { target: { value: 'example' } });
      await waitFor(() => {
        expect(screen.getByTestId('hits').textContent.trim()).toBe('1 of 1');
      });
      answerFirst?.();
      await flush();
      expect(screen.getByTestId('hits').textContent.trim()).toBe('1 of 1');
    });

    it('keeps the matches it shows when an answer comes back overtaken (V9.6)', async () => {
      const harness = await withState({
        tabs: [tab({ rowCount: 100 })],
        activeId: 'result-1',
        running: false,
      });
      let calls = 0;
      harness.host.handle('search', ({ resultId }: { resultId: string }) =>
        ++calls === 1
          ? { resultId, rows: [3, 7], total: 2 }
          : { resultId, rows: [], total: 0, stale: true },
      );
      const input = screen.getByLabelText('Find in results');
      await fireEvent.input(input, { target: { value: 'ex' } });
      await waitFor(() => {
        expect(screen.getByTestId('hits').textContent.trim()).toBe('1 of 2');
      });
      // The same text again, e.g. after a sort: this answer was overtaken by a newer one.
      await fireEvent.input(input, { target: { value: 'ex' } });
      await waitFor(() => {
        expect(calls).toBe(2);
      });
      await flush();
      expect(screen.getByTestId('hits').textContent.trim()).toBe('1 of 2');
    });

    it('says when nothing matched', async () => {
      const harness = await withState({
        tabs: [tab({ rowCount: 100 })],
        activeId: 'result-1',
        running: false,
      });
      serveSearch(harness.host, []);
      await fireEvent.input(screen.getByLabelText('Find in results'), {
        target: { value: 'nobody' },
      });
      await waitFor(() => {
        expect(screen.getByTestId('hits').textContent.trim()).toBe('no matches');
      });
    });

    it('steps through the matches and wraps around', async () => {
      const harness = await withState({
        tabs: [tab({ rowCount: 100 })],
        activeId: 'result-1',
        running: false,
      });
      serveSearch(harness.host, [3, 7, 42]);
      await fireEvent.input(screen.getByLabelText('Find in results'), {
        target: { value: 'example' },
      });
      await waitFor(() => {
        expect(screen.getByTestId('hits').textContent.trim()).toBe('1 of 3');
      });
      await fireEvent.click(screen.getByLabelText('Next match'));
      await waitFor(() => {
        expect(screen.getByTestId('hits').textContent.trim()).toBe('2 of 3');
      });
      await fireEvent.click(screen.getByLabelText('Previous match'));
      await waitFor(() => {
        expect(screen.getByTestId('hits').textContent.trim()).toBe('1 of 3');
      });
      // Going back past the first match wraps to the last one.
      await fireEvent.click(screen.getByLabelText('Previous match'));
      await waitFor(() => {
        expect(screen.getByTestId('hits').textContent.trim()).toBe('3 of 3');
      });
    });

    it('moves to the next match on Enter and back with Shift+Enter', async () => {
      const harness = await withState({
        tabs: [tab({ rowCount: 100 })],
        activeId: 'result-1',
        running: false,
      });
      serveSearch(harness.host, [1, 5]);
      const box = screen.getByLabelText('Find in results');
      await fireEvent.input(box, { target: { value: 'x' } });
      await waitFor(() => {
        expect(screen.getByTestId('hits').textContent.trim()).toBe('1 of 2');
      });
      await fireEvent.keyDown(box, { key: 'Enter' });
      await waitFor(() => {
        expect(screen.getByTestId('hits').textContent.trim()).toBe('2 of 2');
      });
      await fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
      await waitFor(() => {
        expect(screen.getByTestId('hits').textContent.trim()).toBe('1 of 2');
      });
    });

    it('selects the row of the current match', async () => {
      const harness = await withState({
        tabs: [tab({ rowCount: 100 })],
        activeId: 'result-1',
        running: false,
      });
      serveSearch(harness.host, [1]);
      await fireEvent.input(screen.getByLabelText('Find in results'), {
        target: { value: 'bob' },
      });
      await waitFor(() => {
        // Row 1 of the result is the grid's third row: the header is the first.
        const row = screen
          .getAllByRole('row')
          .find((item) => item.getAttribute('aria-rowindex') === '3');
        expect(row?.querySelector('[aria-selected="true"]')).not.toBeNull();
      });
    });

    it('clears the matches when the box is emptied', async () => {
      const harness = await withState({
        tabs: [tab({ rowCount: 100 })],
        activeId: 'result-1',
        running: false,
      });
      serveSearch(harness.host, [1]);
      const box = screen.getByLabelText('Find in results');
      await fireEvent.input(box, { target: { value: 'bob' } });
      await waitFor(() => {
        expect(screen.getByTestId('hits')).toBeTruthy();
      });
      await fireEvent.input(box, { target: { value: '' } });
      await waitFor(() => {
        expect(screen.queryByTestId('hits')).toBeNull();
      });
    });

    it('forgets the search when another tab is opened', async () => {
      const harness = await withState({
        tabs: [tab(), tab({ id: 'result-2', title: 'SELECT 2' })],
        activeId: 'result-1',
        running: false,
      });
      serveSearch(harness.host, [0]);
      await fireEvent.input(screen.getByLabelText('Find in results'), {
        target: { value: 'alice' },
      });
      await waitFor(() => {
        expect(screen.getByTestId('hits')).toBeTruthy();
      });
      await fireEvent.click(screen.getByRole('tab', { name: 'SELECT 2' }));
      await waitFor(() => {
        expect(screen.queryByTestId('hits')).toBeNull();
      });
    });
  });

  describe('messages', () => {
    it('shows the error message, where it is and a way to get there', async () => {
      const { revealed } = await withState({
        tabs: [
          tab({
            error: { code: 'syntax', message: 'near "SELEC": syntax error', position: 7 },
            rowCount: 0,
          }),
        ],
        activeId: 'result-1',
        running: false,
      });
      await waitFor(() => {
        expect(screen.getByTestId('error').textContent).toContain('near "SELEC": syntax error');
      });
      // Positions are counted from one for a reader, from zero in the protocol.
      expect(screen.getByTestId('error').textContent).toContain('at character 8');
      await fireEvent.click(screen.getByRole('button', { name: 'Go to the error' }));
      await waitFor(() => {
        expect(revealed).toHaveBeenCalledWith({ resultId: 'result-1' });
      });
    });

    it('omits the position when the server did not give one', async () => {
      await withState({
        tabs: [tab({ error: { code: 'timeout', message: 'too slow' }, rowCount: 0 })],
        activeId: 'result-1',
        running: false,
      });
      await waitFor(() => {
        expect(screen.getByTestId('error').textContent).toContain('too slow');
      });
      expect(screen.getByTestId('error').textContent).not.toContain('at character');
      // The jump still works: it lands at the start of the statement.
      expect(screen.getByRole('button', { name: 'Go to the error' })).toBeTruthy();
    });

    it('reports a write by the rows it affected, with no grid', async () => {
      await withState({
        tabs: [tab({ affectedRows: 3, rowCount: 0, columns: [] })],
        activeId: 'result-1',
        running: false,
      });
      await waitFor(() => {
        expect(screen.getByTestId('summary').textContent).toContain('3 rows affected');
      });
      expect(screen.queryByTestId('grid')).toBeNull();
    });

    it('reports zero rows affected rather than staying silent', async () => {
      await withState({
        tabs: [tab({ affectedRows: 0, rowCount: 0, columns: [] })],
        activeId: 'result-1',
        running: false,
      });
      await waitFor(() => {
        expect(screen.getByTestId('summary').textContent).toContain('0 rows affected');
      });
    });

    it('gives every statement of a script its own tab', async () => {
      await withState({
        tabs: [
          tab({ id: 'result-1', title: 'SELECT 1', statement: 'SELECT 1' }),
          tab({ id: 'result-2', title: 'SELECT 2', statement: 'SELECT 2' }),
          tab({
            id: 'result-3',
            title: 'SELECTT 3',
            statement: 'SELECTT 3',
            error: { code: 'syntax', message: 'bad' },
          }),
        ],
        activeId: 'result-3',
        running: false,
      });
      await waitFor(() => {
        expect(screen.getAllByRole('tab')).toHaveLength(3);
      });
      // The failed statement's tab stands out and shows its message.
      expect(screen.getByTestId('error').textContent).toContain('bad');
      expect(screen.getByRole('tab', { name: 'SELECTT 3' }).className.includes('failed')).toBe(
        true,
      );
    });

    it('keeps the statement in the tab tooltip', async () => {
      await withState({
        tabs: [
          tab({ title: 'SELECT a, b…', statement: 'SELECT a, b FROM customers' }),
          tab({ id: 'result-2', title: 'SELECT 2', statement: 'SELECT 2' }),
        ],
        activeId: 'result-1',
        running: false,
      });
      await waitFor(() => {
        expect(screen.getByRole('tab', { name: 'SELECT a, b…' }).getAttribute('title')).toBe(
          'SELECT a, b FROM customers',
        );
      });
    });

    it('hides the tab row while there is a single result', async () => {
      await withState({ tabs: [tab()], activeId: 'result-1', running: false });
      expect(screen.queryByRole('tablist')).toBeNull();
      expect(screen.queryByRole('tab')).toBeNull();
    });
  });

  describe('table view pages', () => {
    function pagedTab(overrides: Partial<ResultTab> = {}): ResultTab {
      return tab({
        statement: 'SELECT * FROM customers LIMIT 2 OFFSET 0',
        title: 'SELECT * FROM customers…',
        page: { offset: 0, pageSize: 2, totalRows: 7 },
        ...overrides,
      });
    }

    it('shows which rows of how many are on screen', async () => {
      await withState({ tabs: [pagedTab()], activeId: 'result-1', running: false });
      await waitFor(() => {
        expect(screen.getByTestId('pager').textContent).toContain('rows 1–2 of 7');
      });
    });

    it('has no pager for an ordinary query result', async () => {
      await withState({ tabs: [tab()], activeId: 'result-1', running: false });
      await waitFor(() => {
        expect(screen.getByTestId('summary')).toBeTruthy();
      });
      expect(screen.queryByTestId('pager')).toBeNull();
    });

    it('cannot go back from the first page', async () => {
      await withState({ tabs: [pagedTab()], activeId: 'result-1', running: false });
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Previous' })).toBeTruthy();
      });
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Previous' }).disabled).toBe(
        true,
      );
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Next' }).disabled).toBe(false);
    });

    it('asks the host for the next and the previous page', async () => {
      const harness = await withState({
        tabs: [pagedTab({ page: { offset: 2, pageSize: 2, totalRows: 7 } })],
        activeId: 'result-1',
        running: false,
      });
      const pageTo = vi.fn(({ resultId }: { resultId: string }) => ({ resultId, applied: true }));
      harness.host.handle('pageTo', pageTo);
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Next' })).toBeTruthy();
      });
      await fireEvent.click(screen.getByRole('button', { name: 'Next' }));
      await waitFor(() => {
        expect(pageTo).toHaveBeenCalledWith({ resultId: 'result-1', offset: 4 });
      });
      await fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
      await waitFor(() => {
        expect(pageTo).toHaveBeenLastCalledWith({ resultId: 'result-1', offset: 0 });
      });
    });

    it('cannot go past the last page', async () => {
      await withState({
        tabs: [pagedTab({ page: { offset: 6, pageSize: 2, totalRows: 7 }, rowCount: 1 })],
        activeId: 'result-1',
        running: false,
      });
      await waitFor(() => {
        expect(screen.getByTestId('pager').textContent).toContain('rows 7–7 of 7');
      });
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Next' }).disabled).toBe(true);
    });

    it('still pages when the row count is unknown', async () => {
      await withState({
        tabs: [pagedTab({ page: { offset: 0, pageSize: 2 } })],
        activeId: 'result-1',
        running: false,
      });
      await waitFor(() => {
        expect(screen.getByTestId('pager').textContent).toContain('rows 1–2');
      });
      // A full page suggests there may be more.
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Next' }).disabled).toBe(false);
    });

    it('stops at the end when a short page arrives and the count is unknown', async () => {
      await withState({
        tabs: [pagedTab({ page: { offset: 0, pageSize: 10 } })],
        activeId: 'result-1',
        running: false,
      });
      await waitFor(() => {
        expect(screen.getByTestId('pager')).toBeTruthy();
      });
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Next' }).disabled).toBe(true);
    });

    it('shows an empty table honestly', async () => {
      await withState({
        tabs: [pagedTab({ rowCount: 0, page: { offset: 0, pageSize: 2, totalRows: 0 } })],
        activeId: 'result-1',
        running: false,
      });
      await waitFor(() => {
        expect(screen.getByTestId('pager').textContent).toContain('rows 0–0 of 0');
      });
    });
  });

  describe('export', () => {
    it('offers every format in one Export menu, everyday ones first', async () => {
      await withState({ tabs: [tab()], activeId: 'result-1', running: false });
      await screen.findByTestId('export');
      expect(await menuLabels('export')).toEqual([
        'CSV (.csv)',
        'JSON (.json)',
        'SQL INSERT (.sql)',
        'Markdown (.md)',
        'Excel (.xlsx)',
        'More options…',
      ]);
    });

    it('asks the host to write the shown result in the chosen format', async () => {
      const { exported } = await withState({
        tabs: [tab()],
        activeId: 'result-1',
        running: false,
      });
      await screen.findByTestId('export');
      await chooseFromMenu('export', 'CSV (.csv)');
      await waitFor(() => {
        expect(exported).toHaveBeenCalledWith({ resultId: 'result-1', format: 'csv' });
      });
      await chooseFromMenu('export', 'Excel (.xlsx)');
      await waitFor(() => {
        expect(exported).toHaveBeenLastCalledWith({ resultId: 'result-1', format: 'xlsx' });
      });
      await chooseFromMenu('export', 'SQL INSERT (.sql)');
      await waitFor(() => {
        expect(exported).toHaveBeenLastCalledWith({ resultId: 'result-1', format: 'sql' });
      });
    });

    it('closes the menu after a choice and gives the focus back to its button', async () => {
      await withState({ tabs: [tab()], activeId: 'result-1', running: false });
      await screen.findByTestId('export');
      await chooseFromMenu('export', 'JSON (.json)');
      expect(screen.queryByRole('menu')).toBeNull();
      expect(document.activeElement).toBe(screen.getByTestId('export'));
    });

    it('exports the tab the user is looking at', async () => {
      const { exported } = await withState({
        tabs: [tab(), tab({ id: 'result-2', title: 'SELECT 2' })],
        activeId: 'result-2',
        running: false,
      });
      await screen.findByTestId('export');
      await chooseFromMenu('export', 'CSV (.csv)');
      await waitFor(() => {
        expect(exported).toHaveBeenCalledWith({ resultId: 'result-2', format: 'csv' });
      });
    });

    it('opens a chart of the shown result (V8.7)', async () => {
      const { charted } = await withState({
        tabs: [tab(), tab({ id: 'result-2', title: 'SELECT 2' })],
        activeId: 'result-2',
        running: false,
      });
      await fireEvent.click(await screen.findByRole('button', { name: 'Chart' }));
      await waitFor(() => {
        expect(charted).toHaveBeenCalledWith({ resultId: 'result-2' });
      });
    });

    it('pins the shown result and lets go of the pin (V12.5)', async () => {
      const { pinned, host } = await withState({
        tabs: [tab(), tab({ id: 'result-2', title: 'SELECT 2' })],
        activeId: 'result-2',
        running: false,
      });
      await fireEvent.click(await screen.findByTestId('pin'));
      await waitFor(() => {
        expect(pinned).toHaveBeenCalledWith({ resultId: 'result-2', pinned: true });
      });
      host.emit('state', {
        tabs: [tab(), tab({ id: 'result-2', title: 'SELECT 2', pinned: true })],
        activeId: 'result-2',
        running: false,
      });
      const button = await screen.findByRole('button', { name: 'Unpin' });
      expect(button.getAttribute('aria-pressed')).toBe('true');
      expect(screen.getAllByTestId('tab-pin')).toHaveLength(1);
      await fireEvent.click(button);
      await waitFor(() => {
        expect(pinned).toHaveBeenLastCalledWith({ resultId: 'result-2', pinned: false });
      });
    });

    it('asks the host for the history of results (V12.5)', async () => {
      const { history } = await withState({
        tabs: [tab()],
        activeId: 'result-1',
        running: false,
      });
      await fireEvent.click(await screen.findByTestId('result-history'));
      await waitFor(() => {
        expect(history).toHaveBeenCalledTimes(1);
      });
    });

    it('offers no pin and no history for a statement without columns', async () => {
      await withState({
        tabs: [tab({ columns: [], rowCount: 0, affectedRows: 3 })],
        activeId: 'result-1',
        running: false,
      });
      await screen.findByTestId('export');
      expect(screen.queryByTestId('pin')).toBeNull();
      expect(screen.queryByTestId('result-history')).toBeNull();
    });

    it('offers no chart for a statement without columns', async () => {
      await withState({
        tabs: [tab({ columns: [], rowCount: 0, affectedRows: 3 })],
        activeId: 'result-1',
        running: false,
      });
      await screen.findByTestId('export');
      expect(screen.queryByRole('button', { name: 'Chart' })).toBeNull();
    });

    it('offers no export for a failed statement', async () => {
      await withState({
        tabs: [tab({ error: { code: 'syntax', message: 'bad' } })],
        activeId: 'result-1',
        running: false,
      });
      await waitFor(() => {
        expect(screen.getByTestId('error')).toBeTruthy();
      });
      expect(screen.queryByTestId('export')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Chart' })).toBeNull();
    });

    it('offers cancelling rather than exporting while a query runs', async () => {
      await withState({ tabs: [tab()], activeId: 'result-1', running: true });
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
      });
      expect(screen.queryByTestId('export')).toBeNull();
    });
  });
});

describe('result grid App with a million rows', () => {
  const MILLION = 1_000_000;

  it('draws only the rows on screen and asks the host for one window', async () => {
    const harness = setup();
    const handler = vi.fn(
      ({ resultId, offset, limit }: { resultId: string; offset: number; limit: number }) => ({
        resultId,
        offset,
        rows: Array.from({ length: Math.min(limit, MILLION - offset) }, (_, index) => [
          offset + index,
          `user${offset + index}@example.com`,
        ]),
        rowCount: MILLION,
        changes: [],
        states: [],
      }),
    );
    harness.host.handle('rows', handler);
    await flush();
    harness.host.emit('state', {
      tabs: [tab({ rowCount: MILLION })],
      activeId: 'result-1',
      running: false,
    });
    await waitFor(() => {
      expect(cellTexts()[0]?.slice(1)).toEqual(['0', 'user0@example.com']);
    });
    // A few dozen rows in the DOM, not a million (ARCHITECTURE.md §7).
    expect(cellTexts().length).toBeLessThan(60);
    for (const [request] of handler.mock.calls) {
      expect(request.limit).toBeLessThanOrEqual(1000);
    }
    // The scrollbar still spans every row.
    const canvas = document.querySelector<HTMLElement>('.canvas');
    expect(canvas?.style.height).toBe(`${MILLION * 32 + 46}px`);
  });
});
