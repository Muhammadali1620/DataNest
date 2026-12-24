import { beforeEach, describe, expect, it } from 'vitest';
import { ConnectionManager } from '../../../src/services/connection-manager';
import { ConnectionStore } from '../../../src/services/connection-store';
import type { ConnectionConfig, ConnectionInput } from '../../../src/shared/connection';
import type { Session } from '../../../src/drivers/driver';
import { type FakeDriver, FakeDriverProvider } from '../../helpers/fake-driver';
import { FakeMemento, FakeSecretStorage, RecordingLogger } from '../../helpers/fakes';

async function run(session: Session, sql: string): Promise<void> {
  for await (const _event of session.execute(sql)) {
    // drained
  }
}

const INPUT: ConnectionInput = { name: 'Shop', driver: 'mysql', host: 'old', user: 'app' };

describe('ConnectionManager after a connection was edited', () => {
  let store: ConnectionStore;
  let driver: FakeDriver;
  let manager: ConnectionManager;
  let connection: ConnectionConfig;

  beforeEach(async () => {
    const logger = new RecordingLogger();
    store = new ConnectionStore({
      state: new FakeMemento(),
      secrets: new FakeSecretStorage(),
      logger,
    });
    const drivers = new FakeDriverProvider();
    driver = drivers.driver('mysql');
    driver.tracksTransactions = true;
    manager = new ConnectionManager({ store, drivers, logger });
    connection = await store.add(INPUT, 'secret');
  });

  const acquire = async (owner = 'editor:a') =>
    await manager.acquire(owner, { connectionId: connection.id });

  it('opens a session on the new server instead of the one it had', async () => {
    const before = await acquire();
    await store.update(connection.id, { ...INPUT, host: 'new' });
    expect(manager.isStale('editor:a')).toBe(true);
    const after = await acquire();
    expect(after).not.toBe(before);
    expect(driver.opened.map((config) => config.host)).toEqual(['old', 'new']);
    expect(driver.sessions[0]?.isClosed).toBe(true);
    expect(manager.isStale('editor:a')).toBe(false);
    expect(await acquire()).toBe(after);
  });

  it('opens a new one for a changed password, and only for a changed one', async () => {
    const first = await acquire();
    await store.update(connection.id, INPUT, { kind: 'set', value: 'secret' });
    expect(await acquire()).toBe(first);
    await store.update(connection.id, INPUT, { kind: 'set', value: 'changed' });
    expect(await acquire()).not.toBe(first);
    expect(driver.opened.at(-1)?.password).toBe('changed');
  });

  it('opens a new one when the connection becomes read-only', async () => {
    await acquire();
    await store.update(connection.id, { ...INPUT, readOnly: true });
    await acquire();
    expect(driver.opened.at(-1)?.readOnly).toBe(true);
  });

  it('keeps the session when only the looks changed', async () => {
    const first = await acquire();
    await store.update(connection.id, { ...INPUT, name: 'New name', production: true });
    await store.setColor(connection.id, 'red');
    expect(manager.isStale('editor:a')).toBe(false);
    expect(await acquire()).toBe(first);
  });

  it('keeps a session with an open transaction until it ends', async () => {
    const session = await acquire();
    await run(session, 'BEGIN');
    await store.update(connection.id, { ...INPUT, host: 'new' });
    expect(await acquire()).toBe(session);
    expect(manager.staleOwners(connection.id)).toMatchObject([
      { owner: 'editor:a', inTransaction: true },
    ]);
    await run(session, 'COMMIT');
    expect(await acquire()).not.toBe(session);
  });

  it('does not pull the session from under a running statement', async () => {
    const session = await acquire();
    driver.holdExecute = true;
    const running = run(session, 'SELECT slow()');
    await Promise.resolve();
    await store.update(connection.id, { ...INPUT, host: 'new' });
    expect(await acquire()).toBe(session);
    expect(manager.staleOwners(connection.id)).toEqual([]);
    driver.releaseExecute();
    await running;
    expect(await acquire()).not.toBe(session);
  });

  it('keeps a pinned owner where it is until every pin is gone', async () => {
    const session = await acquire();
    const first = manager.pin('editor:a');
    const second = manager.pin('editor:a');
    await store.update(connection.id, { ...INPUT, host: 'new' });
    first();
    first();
    expect(await acquire()).toBe(session);
    expect(manager.staleOwners(connection.id)).toEqual([]);
    second();
    expect(await acquire()).not.toBe(session);
  });

  it('gives two callers at once one new session, and leaves none behind', async () => {
    await acquire();
    await store.update(connection.id, { ...INPUT, host: 'new' });
    const [a, b, c] = await Promise.all([acquire(), acquire(), acquire()]);
    expect(b).toBe(a);
    expect(c).toBe(a);
    expect(driver.sessions.filter((session) => !session.isClosed)).toHaveLength(1);
  });

  it('opens again when the settings change while the session is being opened', async () => {
    const opening = acquire();
    await store.update(connection.id, { ...INPUT, host: 'new' });
    await opening;
    await acquire();
    expect(driver.opened.at(-1)?.host).toBe('new');
    expect(driver.sessions.filter((session) => !session.isClosed)).toHaveLength(1);
  });

  it('names the server of a session, not of the settings', async () => {
    expect(manager.serverOf('editor:a')).toBeUndefined();
    const session = await acquire();
    const old = manager.serverOf('editor:a');
    await run(session, 'BEGIN');
    await store.update(connection.id, { ...INPUT, host: 'new' });
    expect(manager.serverOf('editor:a')).toBe(old);
    await run(session, 'ROLLBACK');
    await acquire();
    expect(manager.serverOf('editor:a')).not.toBe(old);
  });

  it('has nothing to say about owners and connections it does not know', async () => {
    expect(manager.isStale('editor:none')).toBe(false);
    expect(manager.staleOwners('gone')).toEqual([]);
    await acquire();
    await store.remove(connection.id);
    expect(manager.isStale('editor:a')).toBe(false);
  });

  it('lists the stale owners of the asked connection only', async () => {
    const other = await store.add({ ...INPUT, name: 'Other' });
    await acquire('editor:a');
    await acquire('editor:b');
    await manager.acquire('editor:c', { connectionId: other.id });
    await store.update(connection.id, { ...INPUT, host: 'new' });
    await store.update(other.id, { ...INPUT, host: 'new' });
    expect(manager.staleOwners(connection.id).map((entry) => entry.owner)).toEqual([
      'editor:a',
      'editor:b',
    ]);
  });
});
