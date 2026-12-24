import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionManager } from '../../../src/services/connection-manager';
import { ConnectionStore } from '../../../src/services/connection-store';
import { StaleSessions } from '../../../src/services/stale-sessions';
import type { ConnectionConfig, ConnectionInput } from '../../../src/shared/connection';
import { type FakeDriver, FakeDriverProvider } from '../../helpers/fake-driver';
import { FakeMemento, FakeSecretStorage, RecordingLogger } from '../../helpers/fakes';

const INPUT: ConnectionInput = { name: 'Shop', driver: 'mysql', host: 'old', user: 'app' };

/** Lets every promise that can settle do so. */
const settled = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('StaleSessions', () => {
  let store: ConnectionStore;
  let driver: FakeDriver;
  let manager: ConnectionManager;
  let connection: ConnectionConfig;
  let logger: RecordingLogger;
  let answers: (boolean | Promise<boolean>)[];
  let watcher: StaleSessions;
  const confirm = vi.fn<(connectionId: string, open: number) => Promise<boolean>>();
  const onChanged = vi.fn<(connectionId: string) => void>();

  beforeEach(async () => {
    logger = new RecordingLogger();
    store = new ConnectionStore({
      state: new FakeMemento(),
      secrets: new FakeSecretStorage(),
      logger,
    });
    const drivers = new FakeDriverProvider();
    driver = drivers.driver('mysql');
    driver.tracksTransactions = true;
    manager = new ConnectionManager({ store, drivers, logger });
    connection = await store.add(INPUT);
    answers = [];
    confirm.mockReset().mockImplementation(() => Promise.resolve(answers.shift() ?? false));
    onChanged.mockReset();
    watcher = new StaleSessions({ store, manager, confirm, onChanged, logger });
  });

  async function open(owner: string, ...sql: string[]): Promise<void> {
    const session = await manager.acquire(owner, { connectionId: connection.id });
    for (const statement of sql) {
      for await (const _event of session.execute(statement)) {
        // drained
      }
    }
  }

  const edit = async (change: Partial<ConnectionInput>): Promise<void> => {
    await store.update(connection.id, { ...INPUT, ...change });
    await settled();
  };

  it('closes idle sessions of an edited connection without a question', async () => {
    await open('tree:x');
    await open('editor:a');
    await edit({ host: 'new' });
    expect(manager.connectedIds()).toEqual([]);
    expect(manager.getState(connection.id).status).toBe('disconnected');
    expect(confirm).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalledWith(connection.id);
  });

  it('leaves sessions alone when only the looks changed', async () => {
    await open('editor:a');
    await edit({ name: 'Renamed', color: 'red', folder: 'Work', production: true });
    expect(manager.sessionOf('editor:a')).toBeDefined();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('leaves the sessions of other connections alone', async () => {
    const other = await store.add({ ...INPUT, name: 'Other' });
    await manager.acquire('editor:o', { connectionId: other.id });
    await open('editor:a');
    await edit({ host: 'new' });
    expect(manager.connectedIds()).toEqual([other.id]);
  });

  it('asks before it rolls an open transaction back, and closes on yes', async () => {
    await open('editor:a', 'BEGIN');
    await open('editor:b');
    answers = [true];
    await edit({ host: 'new' });
    expect(confirm).toHaveBeenCalledExactlyOnceWith(connection.id, 1);
    expect(manager.connectedIds()).toEqual([]);
  });

  it('keeps the transaction on no, and does not ask about the same settings again', async () => {
    await open('editor:a', 'BEGIN');
    await open('editor:b');
    await edit({ host: 'new' });
    expect(manager.sessionOf('editor:a')).toBeDefined();
    expect(manager.sessionOf('editor:b')).toBeUndefined();
    await store.setColor(connection.id, 'blue');
    await settled();
    expect(confirm).toHaveBeenCalledTimes(1);
    answers = [true];
    await edit({ host: 'newer' });
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(manager.sessionOf('editor:a')).toBeUndefined();
  });

  it('asks one question at a time, and closes nothing that was committed meanwhile', async () => {
    await open('editor:a', 'BEGIN');
    let answer: (yes: boolean) => void = () => undefined;
    answers = [
      new Promise((resolve) => {
        answer = resolve;
      }),
    ];
    await edit({ host: 'new' });
    await edit({ host: 'newer' });
    expect(confirm).toHaveBeenCalledTimes(1);
    await open('editor:a', 'COMMIT');
    await open('editor:a');
    const current = manager.sessionOf('editor:a');
    answer(true);
    await settled();
    expect(manager.sessionOf('editor:a')).toBe(current);
    expect(driver.opened.at(-1)?.host).toBe('newer');
  });

  it('asks again about settings that changed under the open question', async () => {
    await open('editor:a', 'BEGIN');
    let answer: (yes: boolean) => void = () => undefined;
    answers = [
      new Promise((resolve) => {
        answer = resolve;
      }),
      false,
    ];
    await edit({ host: 'new' });
    await edit({ host: 'newer' });
    answer(false);
    await settled();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(manager.sessionOf('editor:a')).toBeDefined();
  });

  it('lets a task finish on the session it holds', async () => {
    await open('task:dump-1', 'BEGIN');
    await edit({ host: 'new' });
    expect(confirm).not.toHaveBeenCalled();
    expect(manager.sessionOf('task:dump-1')).toBeDefined();
  });

  it('logs a question that failed instead of throwing it into the void', async () => {
    await open('editor:a', 'BEGIN');
    answers = [Promise.reject(new Error('no window'))];
    await edit({ host: 'new' });
    expect(logger.messages('warn')).toContain(
      'Could not close the sessions of an edited connection',
    );
    answers = [true];
    await edit({ host: 'newer' });
    expect(manager.sessionOf('editor:a')).toBeUndefined();
  });

  it('stops watching once disposed', async () => {
    await open('editor:a');
    watcher.dispose();
    await edit({ host: 'new' });
    expect(manager.sessionOf('editor:a')).toBeDefined();
  });
});
