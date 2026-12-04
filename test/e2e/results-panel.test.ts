// The result panel in a real editor: "Show Results" opens it beside the query and
// its page loads under our CSP, while a run without a connection opens nothing.

import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';

const EXTENSION_ID = 'datanest.datanest';
const VIEW_TYPE = 'datanest.results';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function resultTabs(): vscode.Tab[] {
  return vscode.window.tabGroups.all
    .flatMap((group) => group.tabs)
    .filter(
      (tab) =>
        tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith(VIEW_TYPE),
    );
}

async function waitForResultTabs(expected: number): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (resultTabs().length !== expected && Date.now() < deadline) {
    await sleep(50);
  }
  assert.equal(resultTabs().length, expected, `expected ${expected} result tab(s)`);
}

async function openQuery(content = 'SELECT 1;'): Promise<vscode.TextDocument> {
  const document = await vscode.workspace.openTextDocument({ language: 'sql', content });
  await vscode.window.showTextDocument(document, { preview: false });
  return document;
}

describe('results panel', () => {
  before(async () => {
    await vscode.extensions.getExtension(EXTENSION_ID)?.activate();
  });

  afterEach(async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await waitForResultTabs(0);
  });

  it('opens beside the query on demand', async () => {
    const document = await openQuery();
    await vscode.commands.executeCommand('datanest.results.show');
    await waitForResultTabs(1);
    assert.equal(resultTabs()[0]?.label, 'Results');
    // The editor keeps the focus: results appear next to the query, not over it.
    assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), document.uri.toString());
  });

  it('reuses the same panel for the same document', async () => {
    await openQuery();
    await vscode.commands.executeCommand('datanest.results.show');
    await waitForResultTabs(1);
    await vscode.commands.executeCommand('datanest.results.show');
    await sleep(300);
    assert.equal(resultTabs().length, 1);
  });

  it('gives every document its own panel', async () => {
    await openQuery('SELECT 1;');
    await vscode.commands.executeCommand('datanest.results.show');
    await waitForResultTabs(1);
    await openQuery('SELECT 2;');
    await vscode.commands.executeCommand('datanest.results.show');
    await waitForResultTabs(2);
  });

  it('opens no panel for a document that is not SQL', async () => {
    const document = await vscode.workspace.openTextDocument({
      language: 'plaintext',
      content: 'SELECT 1',
    });
    await vscode.window.showTextDocument(document, { preview: false });
    await vscode.commands.executeCommand('datanest.results.show');
    await sleep(300);
    assert.equal(resultTabs().length, 0);
  });

  it('opens no panel when a run stops at the connection picker', async () => {
    // Nothing is saved in the test host, so the run asks for a connection and
    // gives up; showing an empty result panel then would only be noise.
    await openQuery();
    await vscode.commands.executeCommand('datanest.query.run');
    await sleep(300);
    assert.equal(resultTabs().length, 0);
  });

  it('registers the commands', async () => {
    const all = await vscode.commands.getCommands(true);
    assert.ok(all.includes('datanest.results.show'));
    assert.ok(all.includes('datanest.results.export'));
    assert.ok(all.includes('datanest.results.pin'));
    assert.ok(all.includes('datanest.results.history'));
  });

  it('pinning without a result only says so (V12.5)', async () => {
    await openQuery();
    await vscode.commands.executeCommand('datanest.results.pin');
  });

  it('exporting without a result only says so', async () => {
    await openQuery();
    // No query has run, so there is nothing to write; the command must not throw.
    await vscode.commands.executeCommand('datanest.results.export');
  });
});

interface EditorLayout {
  readonly orientation: number;
  readonly groups?: readonly EditorLayout[];
}

/** The editor's own description of its grid: orientation 0 is side by side, 1 is stacked. */
async function layout(): Promise<EditorLayout> {
  return await vscode.commands.executeCommand<EditorLayout>('vscode.getEditorLayout');
}

/** Where the keyboard is; read anew each time, as focus moves under the test. */
function activeUri(): string | undefined {
  return vscode.window.activeTextEditor?.document.uri.toString();
}

function activeColumn(): vscode.ViewColumn | undefined {
  return vscode.window.activeTextEditor?.viewColumn;
}

/**
 * Waits for the keyboard to come back to an editor: "Show Results" returns at once, and
 * the panel is placed (and the editor focused again) a moment later.
 */
async function waitForFocus(uri: string, column?: vscode.ViewColumn): Promise<void> {
  const deadline = Date.now() + 15_000;
  const back = (): boolean =>
    activeUri() === uri && (column === undefined || activeColumn() === column);
  while (!back() && Date.now() < deadline) {
    await sleep(50);
  }
  assert.equal(activeUri(), uri, 'the editor has the keyboard again');
  if (column !== undefined) {
    assert.equal(activeColumn(), column);
  }
}

function resultColumns(): (vscode.ViewColumn | undefined)[] {
  return vscode.window.tabGroups.all
    .filter((group) =>
      group.tabs.some(
        (tab) =>
          tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith(VIEW_TYPE),
      ),
    )
    .map((group) => group.viewColumn);
}

describe('results panel position (V16.2)', () => {
  const setPosition = async (value: string | undefined): Promise<void> => {
    await vscode.workspace
      .getConfiguration('datanest')
      .update('results.position', value, vscode.ConfigurationTarget.Global);
  };

  before(async () => {
    await vscode.extensions.getExtension(EXTENSION_ID)?.activate();
  });

  beforeEach(async () => {
    await setPosition('below');
  });

  afterEach(async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await waitForResultTabs(0);
    await vscode.commands.executeCommand('vscode.setEditorLayout', {
      orientation: 0,
      groups: [{}],
    });
  });

  after(async () => {
    await setPosition(undefined);
  });

  it('opens under the query in a new group and leaves the cursor in the editor', async () => {
    const document = await openQuery();
    await vscode.commands.executeCommand('datanest.results.show');
    await waitForResultTabs(1);
    const grid = await layout();
    assert.equal(grid.orientation, 1, 'the groups are stacked');
    assert.equal(grid.groups?.length, 2);
    assert.deepEqual(resultColumns(), [vscode.ViewColumn.Two]);
    await waitForFocus(document.uri.toString(), vscode.ViewColumn.One);
  });

  it('puts the panels of other queries of the editor in the same group below', async () => {
    const first = await openQuery('SELECT 1;');
    await vscode.commands.executeCommand('datanest.results.show');
    await waitForResultTabs(1);
    await waitForFocus(first.uri.toString(), vscode.ViewColumn.One);
    const second = await openQuery('SELECT 2;');
    assert.equal(activeColumn(), vscode.ViewColumn.One);
    await vscode.commands.executeCommand('datanest.results.show');
    await waitForResultTabs(2);
    assert.equal(vscode.window.tabGroups.all.length, 2, 'no third group');
    assert.deepEqual(resultColumns(), [vscode.ViewColumn.Two]);
    await waitForFocus(second.uri.toString());
  });

  it('reuses a group that is already under the editor', async () => {
    await vscode.commands.executeCommand('vscode.setEditorLayout', {
      orientation: 1,
      groups: [{}, {}],
    });
    await vscode.commands.executeCommand('workbench.action.focusFirstEditorGroup');
    const document = await openQuery();
    assert.equal(activeColumn(), vscode.ViewColumn.One);
    await vscode.commands.executeCommand('datanest.results.show');
    await waitForResultTabs(1);
    assert.equal(vscode.window.tabGroups.all.length, 2);
    assert.deepEqual(resultColumns(), [vscode.ViewColumn.Two]);
    await waitForFocus(document.uri.toString());
  });

  it('goes under the editor it belongs to when the editors stand side by side', async () => {
    await openQuery('SELECT 1;');
    const right = await vscode.workspace.openTextDocument({
      language: 'sql',
      content: 'SELECT 2;',
    });
    await vscode.window.showTextDocument(right, {
      viewColumn: vscode.ViewColumn.Two,
      preview: false,
    });
    await vscode.commands.executeCommand('datanest.results.show');
    await waitForResultTabs(1);
    const grid = await layout();
    assert.equal(grid.orientation, 0, 'the two editors still stand side by side');
    assert.equal(grid.groups?.[0]?.groups?.length ?? 0, 0, 'nothing under the left editor');
    assert.equal(grid.groups?.[1]?.groups?.length, 2, 'the right editor got a group under it');
    await waitForFocus(right.uri.toString());
  });

  it('splits the editor once when the results are asked for twice at once', async () => {
    const document = await openQuery();
    await Promise.all([
      vscode.commands.executeCommand('datanest.results.show'),
      vscode.commands.executeCommand('datanest.results.show'),
    ]);
    await waitForResultTabs(1);
    await waitForFocus(document.uri.toString());
    await sleep(300);
    assert.equal(vscode.window.tabGroups.all.length, 2);
    assert.equal(resultTabs().length, 1);
  });

  it('still opens beside the query by default', async () => {
    await setPosition(undefined);
    const document = await openQuery();
    await vscode.commands.executeCommand('datanest.results.show');
    await waitForResultTabs(1);
    const grid = await layout();
    assert.equal(grid.orientation, 0, 'the groups stand side by side');
    assert.equal(grid.groups?.length, 2);
    await waitForFocus(document.uri.toString());
  });
});
