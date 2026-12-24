import { describe, expect, it } from 'vitest';
import type { EditableResult } from '../../../src/core/model/editability';
import { ConnectionManager } from '../../../src/services/connection-manager';
import { ConnectionStore } from '../../../src/services/connection-store';
import { ResultSaver } from '../../../src/services/result-saver';
import { ResultStore } from '../../../src/services/result-store';
import type { ConnectionInput } from '../../../src/shared/connection';
import { FakeDriverProvider } from '../../helpers/fake-driver';
import { FakeMemento, FakeSecretStorage, RecordingLogger } from '../../helpers/fakes';

const INPUT: ConnectionInput = { name: 'Shop', driver: 'mysql', host: 'old', user: 'app' };

const EDIT: EditableResult = {
  editable: true,
  table: { name: 'users' },
  columnMap: ['id', 'name'],
  columns: [
    { name: 'id', dataType: 'int', nullable: false, kind: 'integer' },
    { name: 'name', dataType: 'text', nullable: true, kind: 'text' },
  ],
  keyColumns: ['id'],
  keyIndexes: [0],
};

async function setup() {
  const logger = new RecordingLogger();
  const store = new ConnectionStore({
    state: new FakeMemento(),
    secrets: new FakeSecretStorage(),
    logger,
  });
  const drivers = new FakeDriverProvider();
  const driver = drivers.driver('mysql');
  driver.sessionAffectedFor = (sql) => (sql.startsWith('UPDATE') ? 1 : undefined);
  const manager = new ConnectionManager({ store, drivers, logger });
  const results = new ResultStore({ serverOf: (owner) => manager.serverOf(owner) });
  const connection = await store.add(INPUT);
  const saver = new ResultSaver({
    manager,
    results,
    isBusy: () => false,
    rowLimit: () => 100,
    logger,
  });
  const read = async () => {
    const target = { connectionId: connection.id };
    await manager.acquire('editor:a', target);
    const { id } = results.add({
      documentUri: 'a',
      statement: 'SELECT * FROM users',
      statementStart: 0,
      origin: { target, owner: 'editor:a' },
      columns: [{ name: 'id' }, { name: 'name' }],
      rows: [[1, 'Anna']],
      truncated: false,
      durationMs: 1,
      edit: EDIT,
    });
    results.setChange(id, 0, 1, { kind: 'value', value: 'Ann' });
    return id;
  };
  return { store, driver, manager, results, connection, saver, read };
}

describe('the server a result came from', () => {
  it('is kept with the result, whoever added it', async () => {
    const { manager, results, read } = await setup();
    const id = await read();
    expect(results.get(id)?.origin?.server).toBe(manager.serverOf('editor:a'));
  });

  it('is left out where nothing can tell it', () => {
    const results = new ResultStore();
    const { origin } = results.add({
      documentUri: 'a',
      statement: 'SELECT 1',
      statementStart: 0,
      origin: { target: { connectionId: 'c' }, owner: 'editor:a' },
      columns: [],
      rows: [],
      truncated: false,
      durationMs: 1,
    });
    expect(origin).toEqual({ target: { connectionId: 'c' }, owner: 'editor:a' });
  });

  it('refuses to save rows of one server to the table of another', async () => {
    const { store, driver, results, connection, saver, read } = await setup();
    const id = await read();
    await store.update(connection.id, { ...INPUT, host: 'new' });
    const outcome = await saver.save(id);
    expect(outcome).toMatchObject({ ok: false, code: 'moved' });
    expect(driver.sessions.flatMap((session) => session.executed)).toEqual([]);
    // The changes wait: going back to the old settings can still save them.
    expect(results.get(id)?.changedCells).toBe(1);
    await store.update(connection.id, INPUT);
    expect(await saver.save(id)).toMatchObject({ ok: true });
  });

  it('saves after a change that leads to the same server', async () => {
    const { store, driver, connection, saver, read } = await setup();
    const id = await read();
    await store.update(connection.id, { ...INPUT, user: 'other' });
    expect(await saver.save(id)).toMatchObject({ ok: true });
    expect(driver.lastSession?.executed.some((sql) => sql.startsWith('UPDATE'))).toBe(true);
  });
});
