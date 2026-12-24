import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import type { CopyError } from '../../../../../src/shared/copy-format';
import {
  resultGridProtocol,
  type ResultGridProtocol,
  type ResultTab,
} from '../../../../../src/shared/protocols/result-grid';
import { RpcPeer } from '../../../../../src/shared/rpc';
import App from '../../../../../webview/src/apps/result-grid/App.svelte';
import { createTranslator } from '../../../../../webview/src/lib/i18n';
import { chooseFromMenu, menuItem, menuLabels } from '../../../../helpers/webview/menu';
import { createLinkedTransports, flush } from '../../../../helpers/rpc';

type HostPeer = RpcPeer<ResultGridProtocol['host'], ResultGridProtocol['webview']>;

const TAB: ResultTab = {
  id: 'result-1',
  title: 'SELECT * FROM t',
  statement: 'SELECT * FROM t',
  columns: [{ name: 'id' }, { name: 'name' }, { name: 'note' }],
  rowCount: 3,
  truncated: false,
  durationMs: 1,
  changedCells: 0,
  insertedRows: 0,
  deletedRows: 0,
  revision: 0,
};

const EDITABLE: ResultTab = {
  ...TAB,
  edit: {
    editable: true,
    columns: [
      { dataType: 'int', kind: 'integer', nullable: false },
      { dataType: 'text', kind: 'text', nullable: true },
      { dataType: 'text', kind: 'text', nullable: true },
    ],
  },
};

async function open(
  tab: ResultTab = TAB,
  reply: { ok: boolean; error?: CopyError; rows?: number } = { ok: true, rows: 2 },
) {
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
  host.handle('rows', ({ resultId, offset }) => ({
    resultId,
    offset,
    rows: [
      [1, 'a', 'x'],
      [2, 'b', 'y'],
      [3, 'c', 'z'],
    ],
    rowCount: 3,
    changes: [],
    states: [],
  }));
  const copy = vi.fn((_: unknown) => reply);
  host.handle('copyAs', copy);
  render(App, { props: { rpc, t: createTranslator('en') } });
  await flush();
  host.emit('state', { tabs: [tab], activeId: tab.id, running: false });
  await waitFor(() => {
    expect(
      screen.queryAllByRole('gridcell').filter((item) => item.getAttribute('data-column') !== null)
        .length,
    ).toBeGreaterThan(0);
  });
  return { host, copy };
}

function cell(row: number, column: number): HTMLElement {
  const found = screen
    .queryAllByRole('gridcell')
    .filter((item) => item.getAttribute('data-column') === String(column))[row];
  if (found === undefined) {
    throw new Error(`no cell at ${row},${column}`);
  }
  return found;
}

describe('result grid "Copy as"', () => {
  it('copies the whole result when nothing is selected', async () => {
    const { copy } = await open();
    await chooseFromMenu('copy-as', 'Markdown table');
    await waitFor(() => {
      expect(copy).toHaveBeenCalledWith({ resultId: 'result-1', format: 'markdown' });
    });
  });

  it('copies the selected rectangle', async () => {
    const { copy } = await open();
    await fireEvent.pointerDown(cell(0, 1), { button: 0 });
    await fireEvent.pointerEnter(cell(1, 2), { buttons: 1 });
    await fireEvent.pointerMove(cell(1, 2), { buttons: 1 });
    await fireEvent.pointerUp(cell(1, 2));
    await chooseFromMenu('copy-as', 'JSON');
    await waitFor(() => {
      expect(copy).toHaveBeenCalledOnce();
    });
    const sent = copy.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(sent).toMatchObject({ resultId: 'result-1', format: 'json', top: 0, columns: [1, 2] });
  });

  it('says how many rows were copied', async () => {
    await open();
    await chooseFromMenu('copy-as', 'CSV');
    expect((await screen.findByTestId('copy-note')).textContent).toBe('Copied 2 rows');
  });

  it('forgets the note when the selection changes', async () => {
    await open();
    await chooseFromMenu('copy-as', 'CSV');
    await screen.findByTestId('copy-note');
    await fireEvent.pointerDown(cell(2, 0), { button: 0 });
    await waitFor(() => {
      expect(screen.queryByTestId('copy-note')).toBeNull();
    });
  });

  it('explains a refusal in words', async () => {
    await open(TAB, { ok: false, error: 'no-key' });
    await chooseFromMenu('copy-as', 'SQL INSERT');
    expect((await screen.findByRole('alert')).textContent).toBe(
      'UPDATE needs a result that is one table with a key',
    );
  });

  it('offers UPDATE only for an editable result', async () => {
    const closed = await open();
    const update = await menuItem('copy-as', 'SQL UPDATE');
    expect(update.getAttribute('aria-disabled')).toBe('true');
    // Picking it anyway does nothing.
    await fireEvent.click(update);
    await flush();
    expect(closed.copy).not.toHaveBeenCalled();
  });

  it('enables UPDATE when rows can be edited', async () => {
    await open(EDITABLE);
    expect((await menuItem('copy-as', 'SQL UPDATE')).getAttribute('aria-disabled')).toBeNull();
  });

  it('lists every format', async () => {
    await open();
    expect(await menuLabels('copy-as')).toEqual([
      'Text with headers',
      'CSV',
      'JSON',
      'Markdown table',
      'SQL INSERT',
      'SQL UPDATE',
      'IN (…) list',
    ]);
  });

  it('is not offered for a failed result', async () => {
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
    render(App, { props: { rpc, t: createTranslator('en') } });
    await flush();
    host.emit('state', {
      tabs: [{ ...TAB, columns: [], error: { code: 'syntax', message: 'bad' } }],
      activeId: 'result-1',
      running: false,
    });
    await screen.findByTestId('error');
    expect(screen.queryByTestId('copy-as')).toBeNull();
  });
});

describe('cells picked here and there (V18.2)', () => {
  const picked = (): string[] =>
    screen
      .queryAllByRole('gridcell')
      .filter((item) => item.getAttribute('aria-selected') === 'true')
      .map((item) => item.textContent.trim());

  /** Clicks cells one after another, the later ones with Ctrl held. */
  async function pick(...cells: [number, number][]): Promise<void> {
    for (const [index, [row, column]] of cells.entries()) {
      await fireEvent.pointerDown(cell(row, column), { button: 0, ctrlKey: index > 0 });
      await fireEvent.pointerUp(window);
    }
  }

  it('adds cells with Ctrl, takes them out again, and starts over on a plain click', async () => {
    await open();
    await pick([0, 1], [2, 1], [1, 2]);
    expect(picked()).toEqual(['a', 'y', 'c']);
    await fireEvent.pointerDown(cell(2, 1), { button: 0, ctrlKey: true });
    expect(picked()).toEqual(['a', 'y']);
    // The button is still down after taking a cell out: moving on must not select.
    await fireEvent.pointerEnter(cell(2, 2));
    expect(picked()).toEqual(['a', 'y']);
    await fireEvent.pointerDown(cell(0, 0), { button: 0 });
    expect(picked()).toEqual(['1']);
  });

  it('drags a second rectangle with Ctrl and keeps the first', async () => {
    await open();
    await pick([0, 0]);
    await fireEvent.pointerDown(cell(1, 1), { button: 0, ctrlKey: true });
    await fireEvent.pointerEnter(cell(2, 2));
    await fireEvent.pointerUp(window);
    expect(picked()).toEqual(['1', 'b', 'y', 'c', 'z']);
  });

  it('copies the values of one column one per line, and says how many', async () => {
    const { host } = await open();
    const copied = vi.fn();
    host.on('copyText', copied);
    await pick([0, 1], [2, 1]);
    await fireEvent.keyDown(screen.getByTestId('grid'), { key: 'c', ctrlKey: true });
    await waitFor(() => {
      expect(copied).toHaveBeenCalledWith({ text: 'a\r\nc' });
    });
    expect((await screen.findByTestId('copy-note')).textContent).toContain('Copied cells: 2');
  });

  it('keeps the places of scattered cells, blank between them', async () => {
    const { host } = await open();
    const copied = vi.fn();
    host.on('copyText', copied);
    await pick([0, 0], [1, 2]);
    await fireEvent.keyDown(screen.getByTestId('grid'), { key: 'c', ctrlKey: true });
    await waitFor(() => {
      expect(copied).toHaveBeenCalledWith({ text: '1\t\r\n\ty' });
    });
  });

  it('sends the blocks with "Copy as"', async () => {
    const { copy } = await open();
    await pick([0, 1], [2, 1]);
    await chooseFromMenu('copy-as', 'JSON');
    await waitFor(() => {
      expect(copy).toHaveBeenCalledWith({
        resultId: 'result-1',
        format: 'json',
        top: 0,
        bottom: 2,
        columns: [1],
        blocks: [
          { top: 0, bottom: 0, columns: [1] },
          { top: 2, bottom: 2, columns: [1] },
        ],
      });
    });
  });

  it('keeps the blocks on a right click inside them, and drops them outside', async () => {
    await open();
    await pick([0, 1], [2, 1]);
    await fireEvent.contextMenu(cell(0, 1));
    expect(picked()).toEqual(['a', 'c']);
    await fireEvent.keyDown(screen.getByTestId('context-menu'), { key: 'Escape' });
    await fireEvent.contextMenu(cell(1, 0));
    expect(picked()).toEqual(['2']);
  });

  it('drops the blocks on an arrow key and on Ctrl+A', async () => {
    await open();
    await pick([0, 0], [1, 1]);
    await fireEvent.keyDown(screen.getByTestId('grid'), { key: 'ArrowDown' });
    expect(picked()).toEqual(['c']);
    await fireEvent.keyDown(screen.getByTestId('grid'), { key: 'a', ctrlKey: true });
    expect(picked()).toHaveLength(9);
  });
});

describe('a drag past the edge of the grid (V18.2)', () => {
  it('scrolls after the pointer and goes on selecting until the button is up', async () => {
    await open();
    const grid = screen.getByTestId('grid');
    const box = { x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 100, width: 800, height: 100 };
    vi.spyOn(grid, 'getBoundingClientRect').mockReturnValue(box as DOMRect);
    await fireEvent.pointerDown(cell(0, 0), { button: 0 });
    /** A plain mouse event: jsdom's pointer events carry no pressed buttons. */
    const move = (clientY: number, buttons: number): Promise<boolean> =>
      fireEvent(window, new MouseEvent('pointermove', { clientX: 100, clientY, buttons }));
    await move(5000, 1);
    await waitFor(() => {
      expect(cell(2, 0).getAttribute('aria-selected')).toBe('true');
    });
    expect(grid.scrollTop).toBeGreaterThan(0);
    // Let go outside the window: the next move carries no button and ends the drag.
    await move(5000, 0);
    const reached = grid.scrollTop;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(grid.scrollTop).toBe(reached);
  });
});
