import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as stub from '../../helpers/vscode-stub';

vi.mock('vscode', async () => ({
  ...(await import('../../helpers/vscode-stub')),
  workspace: { workspaceFolders: undefined, fs: { writeFile: vi.fn() } },
}));

import { splitStatements } from '../../../src/core/sql/split';
import { postgresDialect } from '../../../src/drivers/postgres/dialect';
import { ConnectionManager } from '../../../src/services/connection-manager';
import { ConnectionStore } from '../../../src/services/connection-store';
import { MetadataCache } from '../../../src/services/metadata-cache';
import { QueryRunner } from '../../../src/services/query-runner';
import { ResultStore } from '../../../src/services/result-store';
import { StreamExporter } from '../../../src/services/stream-export';
import type { ConnectionConfig } from '../../../src/shared/connection';
import { exportCommandHandlers } from '../../../src/vscode/export-commands';
import { FakeDriverProvider, type FakeDriver } from '../../helpers/fake-driver';
import { FakeMemento, FakeSecretStorage, RecordingLogger } from '../../helpers/fakes';

const DOC = 'untitled:Query-1.sql';

describe('Export → All Rows of a cut result', () => {
  let folder: string;
  let driver: FakeDriver;
  let store: ConnectionStore;
  let manager: ConnectionManager;
  let runner: QueryRunner;
  let connection: ConnectionConfig;
  let commands: ReturnType<typeof exportCommandHandlers>;

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'datanest-export-'));
    stub.resetWindow();
    stub.window.withProgress.mockImplementation((_options, task) =>
      task(
        { report: vi.fn() },
        { onCancellationRequested: () => new stub.Disposable(() => undefined) },
      ),
    );
    const logger = new RecordingLogger();
    store = new ConnectionStore({
      state: new FakeMemento(),
      secrets: new FakeSecretStorage(),
      logger,
    });
    const drivers = new FakeDriverProvider();
    driver = drivers.driver('postgres');
    driver.dialect = postgresDialect;
    driver.tracksTransactions = true;
    driver.sessionColumns = [{ name: 'id' }, { name: 'twice' }];
    driver.sessionRows = [
      [1, 2],
      [2, 4],
      [3, 6],
    ];
    driver.sessionMetadata.tables = [{ name: 'orders', kind: 'table' }];
    manager = new ConnectionManager({ store, drivers, logger });
    const results = new ResultStore({ serverOf: (owner) => manager.serverOf(owner) });
    runner = new QueryRunner({
      manager,
      results,
      cache: new MetadataCache({ logger }),
      limits: { rowLimit: () => 2 },
      logger,
    });
    connection = await store.add({ name: 'Shop', driver: 'postgres', host: 'h', user: 'u' });
    commands = exportCommandHandlers({
      results,
      manager,
      tables: { fullQuery: () => Promise.resolve(undefined), viewOf: () => undefined },
      exporter: new StreamExporter({ manager, logger }),
      runner,
      logger,
    });
    stub.window.showInformationMessage.mockResolvedValue('All Rows');
    stub.window.showSaveDialog.mockResolvedValue(stub.Uri.file(join(folder, 'out')));
  });

  afterEach(() => {
    rmSync(folder, { recursive: true, force: true });
  });

  async function run(sql: string): Promise<string> {
    const { results } = await runner.run({
      documentUri: DOC,
      target: { connectionId: connection.id },
      statements: splitStatements(sql, 'postgres'),
    });
    return results.at(-1)?.id ?? '';
  }

  const file = () => readFileSync(join(folder, 'out'), 'utf8');

  it('reads the rest on the session of the editor, where SET has taken it', async () => {
    const id = await run('SET search_path = archive; SELECT * FROM orders');
    await commands.exportResult(id, 'csv');
    expect(file()).toBe('id,twice\r\n1,2\r\n2,4\r\n3,6\r\n');
    expect(driver.sessions).toHaveLength(1);
    expect(driver.sessions[0]?.executed).toEqual([
      'SET search_path = archive',
      'SELECT * FROM orders',
      'SELECT * FROM orders',
    ]);
  });

  it('refuses when the editor has gone elsewhere since, and leaves no file', async () => {
    const id = await run('SELECT * FROM orders');
    await run('SET search_path = archive');
    await expect(commands.exportResult(id, 'csv')).rejects.toMatchObject({ code: 'unsupported' });
    expect(readdirSync(folder)).toEqual([]);
    expect(driver.sessions[0]?.executed).toHaveLength(2);
  });

  it('refuses when the connection leads to another server now', async () => {
    const id = await run('SELECT * FROM orders');
    await store.update(connection.id, {
      name: 'Shop',
      driver: 'postgres',
      host: 'other',
      user: 'u',
    });
    await expect(commands.exportResult(id, 'csv')).rejects.toMatchObject({ code: 'unsupported' });
    expect(driver.sessions.at(-1)?.executed).toEqual([]);
  });

  it('reads on a new session when the old one is gone and never left its place', async () => {
    const id = await run('SELECT * FROM orders');
    await manager.disconnect(connection.id);
    await commands.exportResult(id, 'csv');
    expect(file()).toContain('3,6');
    expect(driver.sessions).toHaveLength(2);
  });

  it('names the columns of the table in SQL, leaving computed ones out', async () => {
    const id = await run('SELECT id, id * 2 AS twice FROM orders');
    await commands.exportResult(id, 'sql');
    expect(file()).toContain('INSERT INTO "orders" ("id") VALUES\n(1),\n(2),\n(3);');
  });

  it('writes only the loaded rows when asked to, without touching the server', async () => {
    const id = await run('SELECT * FROM orders');
    stub.window.showInformationMessage.mockResolvedValueOnce('Only These 2 Rows');
    await commands.exportResult(id, 'csv');
    expect(driver.sessions[0]?.executed).toHaveLength(1);
  });

  it('writes nothing when the user backs out', async () => {
    const id = await run('SELECT * FROM orders');
    stub.window.showInformationMessage.mockResolvedValueOnce(undefined);
    await commands.exportResult(id, 'csv');
    expect(stub.window.showSaveDialog).not.toHaveBeenCalled();
    expect(readdirSync(folder)).toEqual([]);
  });
});
