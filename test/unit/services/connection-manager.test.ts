import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DbError } from '../../../src/core/errors';
import type { ConnectionConfig } from '../../../src/shared/connection';
import { ConnectionManager } from '../../../src/services/connection-manager';
import { ConnectionStore } from '../../../src/services/connection-store';
import { FakeDriverProvider, linkLostError } from '../../helpers/fake-driver';
import { FakeMemento, FakeSecretStorage, RecordingLogger } from '../../helpers/fakes';
import { FakeTunnels, unreachable } from '../../helpers/fake-tunnels';
import type { HostKeyCheck } from '../../../src/services/tunnels';
import { mysqlDialect } from '../../../src/drivers/mysql/dialect';
import { redisDatabaseOf } from '../../../src/services/connection-manager';
import { bulk, FakeRedisDriver } from '../../helpers/fake-redis';
import { FakeMongoDriver } from '../../helpers/fake-mongo';
import { FakeElasticDriver } from '../../helpers/fake-elastic';

async function drain(events: AsyncIterable<unknown>): Promise<void> {
  for await (const _event of events) {
    // Only reaching the end matters here.
  }
}

describe('ConnectionManager', () => {
  let store: ConnectionStore;
  let secrets: FakeSecretStorage;
  let drivers: FakeDriverProvider;
  let logger: RecordingLogger;
  let manager: ConnectionManager;
  let mysql: ConnectionConfig;

  beforeEach(async () => {
    secrets = new FakeSecretStorage();
    logger = new RecordingLogger();
    store = new ConnectionStore({ state: new FakeMemento(), secrets, logger });
    drivers = new FakeDriverProvider();
    manager = new ConnectionManager({ store, drivers, logger });
    mysql = await store.add(
      {
        name: 'Local',
        driver: 'mysql',
        host: '127.0.0.1',
        port: 7306,
        user: 'root',
        database: 'app',
      },
      'secret',
    );
  });

  it('tells whether an owner stands at a target, opening nothing (V19.1)', async () => {
    const target = { connectionId: mysql.id };
    expect(manager.holds('editor:a', target)).toBe(false);
    await manager.acquire('editor:a', target);
    expect(manager.holds('editor:a', target)).toBe(true);
    expect(manager.holds('editor:a', { ...target, database: 'other' })).toBe(false);
    expect(manager.holds('editor:b', target)).toBe(false);
    expect(drivers.driver('mysql').sessions).toHaveLength(1);
  });

  describe('disabled connections (V13.1)', () => {
    it('refuses every kind of session and opens nothing', async () => {
      await store.setDisabled(mysql.id, true);
      for (const open of [
        () => manager.acquire('editor:a', { connectionId: mysql.id }),
        () => manager.connect(mysql.id),
        () => manager.connectAny(mysql.id),
      ]) {
        await expect(open()).rejects.toMatchObject({ code: 'permission-denied' });
      }
      expect(drivers.driver('mysql').sessions).toHaveLength(0);
      expect(manager.getState(mysql.id).status).toBe('disconnected');
    });

    it('names the connection in the refusal', async () => {
      await store.setDisabled(mysql.id, true);
      await expect(manager.connect(mysql.id)).rejects.toThrow(/Local/);
    });

    it('works again once it is switched back on', async () => {
      await store.setDisabled(mysql.id, true);
      await store.setDisabled(mysql.id, false);
      await expect(manager.connect(mysql.id)).resolves.toBeDefined();
    });
  });

  describe('acquire', () => {
    it('opens a session on first use and reuses it for the same owner', async () => {
      const first = await manager.acquire('editor:a', { connectionId: mysql.id });
      const second = await manager.acquire('editor:a', { connectionId: mysql.id });
      expect(second).toBe(first);
      expect(drivers.driver('mysql').sessions).toHaveLength(1);
    });

    it('gives every owner its own session', async () => {
      const a = await manager.acquire('editor:a', { connectionId: mysql.id });
      const b = await manager.acquire('editor:b', { connectionId: mysql.id });
      expect(a).not.toBe(b);
      expect(drivers.driver('mysql').sessions).toHaveLength(2);
    });

    it('passes the stored password and database to the driver', async () => {
      await manager.acquire('editor:a', { connectionId: mysql.id });
      expect(drivers.driver('mysql').opened[0]).toMatchObject({
        host: '127.0.0.1',
        port: 7306,
        user: 'root',
        database: 'app',
        password: 'secret',
      });
    });

    it('omits the password when none is stored', async () => {
      const bare = await store.add({ name: 'Bare', driver: 'mysql', host: 'h' });
      await manager.acquire('editor:a', { connectionId: bare.id });
      expect(drivers.driver('mysql').opened[0]).not.toHaveProperty('password');
    });

    it('overrides the database when the target asks for another one', async () => {
      await manager.acquire('editor:a', { connectionId: mysql.id, database: 'other' });
      expect(drivers.driver('mysql').opened[0]?.database).toBe('other');
    });

    it('replaces the session when the same owner switches database', async () => {
      const first = await manager.acquire('editor:a', { connectionId: mysql.id });
      const second = await manager.acquire('editor:a', {
        connectionId: mysql.id,
        database: 'other',
      });
      expect(second).not.toBe(first);
      expect(drivers.driver('mysql').sessions[0]?.isClosed).toBe(true);
      expect(drivers.driver('mysql').sessions).toHaveLength(2);
    });

    it('shares one open between concurrent callers', async () => {
      const [a, b] = await Promise.all([
        manager.acquire('editor:a', { connectionId: mysql.id }),
        manager.acquire('editor:a', { connectionId: mysql.id }),
      ]);
      expect(a).toBe(b);
      expect(drivers.driver('mysql').sessions).toHaveLength(1);
    });

    it('rejects an unknown connection id', async () => {
      await expect(manager.acquire('editor:a', { connectionId: 'missing' })).rejects.toMatchObject({
        name: 'DbError',
        code: 'not-found',
      });
    });

    it('reports a failed open as connection-failed and allows a retry', async () => {
      const driver = drivers.driver('mysql');
      driver.openError = new Error('server down');
      await expect(manager.acquire('editor:a', { connectionId: mysql.id })).rejects.toMatchObject({
        code: 'connection-failed',
      });
      expect(manager.getState(mysql.id)).toMatchObject({ status: 'error' });
      driver.openError = undefined;
      await manager.acquire('editor:a', { connectionId: mysql.id });
      expect(manager.getState(mysql.id).status).toBe('connected');
    });

    it('keeps a driver error code instead of masking it', async () => {
      drivers.driver('mysql').openError = new DbError('auth-failed', 'Access denied');
      await expect(manager.acquire('editor:a', { connectionId: mysql.id })).rejects.toMatchObject({
        code: 'auth-failed',
      });
    });
  });

  describe('state', () => {
    it('is disconnected until something connects', () => {
      expect(manager.getState(mysql.id)).toEqual({ status: 'disconnected' });
      expect(manager.connectedIds()).toEqual([]);
    });

    it('reports connecting, then connected', async () => {
      const seen: string[] = [];
      manager.onDidChangeState((id) => seen.push(`${id}:${manager.getState(id).status}`));
      await manager.connect(mysql.id);
      expect(seen).toEqual([`${mysql.id}:connecting`, `${mysql.id}:connected`]);
      expect(manager.connectedIds()).toEqual([mysql.id]);
    });

    it('stops notifying a disposed listener', async () => {
      let fired = 0;
      const subscription = manager.onDidChangeState(() => fired++);
      subscription.dispose();
      await manager.connect(mysql.id);
      expect(fired).toBe(0);
    });

    it('survives a throwing listener and logs it', async () => {
      let fired = 0;
      manager.onDidChangeState(() => {
        throw new Error('boom');
      });
      manager.onDidChangeState(() => fired++);
      await manager.connect(mysql.id);
      expect(fired).toBeGreaterThan(0);
      expect(logger.messages('warn')).toContain('A connection state listener failed');
    });
  });

  describe('release and disconnect', () => {
    it('closes the session of one owner and leaves others connected', async () => {
      await manager.acquire('editor:a', { connectionId: mysql.id });
      await manager.acquire('editor:b', { connectionId: mysql.id });
      await manager.release('editor:a');
      expect(drivers.driver('mysql').sessions[0]?.isClosed).toBe(true);
      expect(manager.getState(mysql.id).status).toBe('connected');
    });

    it('goes back to disconnected when the last session is released', async () => {
      await manager.acquire('editor:a', { connectionId: mysql.id });
      await manager.release('editor:a');
      expect(manager.getState(mysql.id)).toEqual({ status: 'disconnected' });
      expect(manager.connectedIds()).toEqual([]);
    });

    it('releasing an unknown owner is a no-op', async () => {
      await expect(manager.release('nobody')).resolves.toBeUndefined();
    });

    it('disconnect closes every session of the connection', async () => {
      await manager.acquire('editor:a', { connectionId: mysql.id });
      await manager.acquire('editor:b', { connectionId: mysql.id, database: 'other' });
      await manager.connect(mysql.id);
      await manager.disconnect(mysql.id);
      expect(drivers.driver('mysql').sessions.every((s) => s.isClosed)).toBe(true);
      expect(manager.getState(mysql.id)).toEqual({ status: 'disconnected' });
    });

    it('closes a session released while it was being opened (V17.4)', async () => {
      const driver = drivers.driver('mysql');
      for (const drop of [() => manager.release('editor:a'), () => manager.disconnect(mysql.id)]) {
        const pending = manager.acquire('editor:a', { connectionId: mysql.id });
        const outcome = expect(pending).rejects.toMatchObject({ code: 'cancelled' });
        await drop();
        await outcome;
        expect(driver.lastSession?.isClosed).toBe(true);
        expect(manager.sessionOf('editor:a')).toBeUndefined();
        expect(manager.getState(mysql.id)).toEqual({ status: 'disconnected' });
      }
      // The owner can connect again right away.
      const session = await manager.acquire('editor:a', { connectionId: mysql.id });
      expect(manager.sessionOf('editor:a')).toBe(session);
    });

    it('never hands out the session being opened on another database', async () => {
      const driver = drivers.driver('mysql');
      const [first, second] = await Promise.all([
        manager.acquire('editor:a', { connectionId: mysql.id, database: 'one' }),
        manager.acquire('editor:a', { connectionId: mysql.id, database: 'two' }),
      ]);
      expect(second).not.toBe(first);
      expect(driver.opened.map((config) => config.database)).toEqual(['one', 'two']);
      expect(manager.sessionOf('editor:a')).toBe(second);
    });

    it('disconnecting an idle connection is a no-op', async () => {
      await expect(manager.disconnect(mysql.id)).resolves.toBeUndefined();
      expect(manager.getState(mysql.id)).toEqual({ status: 'disconnected' });
    });

    it('a failing close is logged but does not stop the caller', async () => {
      await manager.acquire('editor:a', { connectionId: mysql.id });
      const session = drivers.driver('mysql').lastSession;
      if (!session) {
        throw new Error('expected a session');
      }
      session.close = () => Promise.reject(new Error('socket gone'));
      await expect(manager.release('editor:a')).resolves.toBeUndefined();
      expect(logger.messages('warn').some((m) => m.includes('editor:a'))).toBe(true);
    });
  });

  describe('reconnect after a dropped link', () => {
    it('drops the dead session and opens a fresh one on the next acquire', async () => {
      const driver = drivers.driver('mysql');
      const session = await manager.acquire('editor:a', { connectionId: mysql.id });
      const first = driver.lastSession;
      if (!first) {
        throw new Error('expected a session');
      }
      first.executeError = linkLostError();
      await expect(drain(session.execute('SELECT 1'))).rejects.toMatchObject({
        code: 'connection-failed',
      });
      expect(manager.getState(mysql.id)).toMatchObject({ status: 'error' });

      const next = await manager.acquire('editor:a', { connectionId: mysql.id });
      expect(next).not.toBe(session);
      expect(driver.sessions).toHaveLength(2);
      expect(manager.getState(mysql.id).status).toBe('connected');
      await drain(next.execute('SELECT 1'));
    });

    it('never retries the statement that hit the broken link', async () => {
      const driver = drivers.driver('mysql');
      const session = await manager.acquire('editor:a', { connectionId: mysql.id });
      const first = driver.lastSession;
      if (!first) {
        throw new Error('expected a session');
      }
      first.executeError = linkLostError();
      await expect(drain(session.execute('INSERT INTO t VALUES (1)'))).rejects.toMatchObject({
        code: 'connection-failed',
      });
      // Exactly one attempt reached the driver, and no second session ran it.
      expect(first.executed).toEqual(['INSERT INTO t VALUES (1)']);
      expect(driver.sessions).toHaveLength(1);
    });

    it('keeps other owners of the same connection connected', async () => {
      const driver = drivers.driver('mysql');
      const a = await manager.acquire('editor:a', { connectionId: mysql.id });
      await manager.acquire('editor:b', { connectionId: mysql.id });
      const broken = driver.sessions[0];
      if (!broken) {
        throw new Error('expected a session');
      }
      broken.executeError = linkLostError();
      await expect(drain(a.execute('SELECT 1'))).rejects.toMatchObject({
        code: 'connection-failed',
      });
      expect(manager.getState(mysql.id).status).toBe('connected');
    });
  });

  describe('test', () => {
    it('opens a throwaway session, runs one statement and closes it', async () => {
      await manager.test({ name: 'probe', driver: 'mysql', host: 'h' }, 'pw');
      const driver = drivers.driver('mysql');
      expect(driver.opened[0]).toMatchObject({ host: 'h', password: 'pw' });
      expect(driver.lastSession?.executed).toEqual(['SELECT 1']);
      expect(driver.lastSession?.isClosed).toBe(true);
    });

    it('leaves saved connections and statuses untouched', async () => {
      await manager.test({ name: 'probe', driver: 'mysql', host: 'h' });
      expect(store.list()).toHaveLength(1);
      expect(manager.getState(mysql.id)).toEqual({ status: 'disconnected' });
      expect(manager.connectedIds()).toEqual([]);
    });

    it('propagates a failing statement and still closes the session', async () => {
      const driver = drivers.driver('mysql');
      driver.executeError = new DbError('permission-denied', 'No SELECT right');
      await expect(
        manager.test({ name: 'probe', driver: 'mysql', host: 'h' }),
      ).rejects.toMatchObject({ code: 'permission-denied' });
      expect(driver.lastSession?.isClosed).toBe(true);
    });

    it('propagates a failing open', async () => {
      drivers.driver('mysql').openError = new DbError('auth-failed', 'Access denied');
      await expect(
        manager.test({ name: 'probe', driver: 'mysql', host: 'h' }),
      ).rejects.toMatchObject({ code: 'auth-failed' });
    });

    it('fails when the driver bundle cannot be loaded', async () => {
      drivers.loadError = new DbError('internal', 'bundle missing');
      await expect(
        manager.test({ name: 'probe', driver: 'mysql', host: 'h' }),
      ).rejects.toMatchObject({ code: 'internal' });
    });
  });

  describe('SSH tunnels', () => {
    let tunnels: FakeTunnels;
    let checkHostKey: HostKeyCheck;

    const viaSsh = {
      name: 'Prod',
      driver: 'mysql' as const,
      host: 'db.internal',
      port: 3306,
      user: 'app',
      ssh: { id: 'main', host: 'bastion', user: 'deploy', auth: 'password' as const },
    };

    beforeEach(() => {
      tunnels = new FakeTunnels();
      checkHostKey = () => Promise.resolve(true);
      manager = new ConnectionManager({ store, drivers, logger, tunnels, checkHostKey });
    });

    it('connects the driver to the local tunnel port, checking TLS against the real host', async () => {
      const config = await store.add(viaSsh, 'dbpw', { main: { password: 'sshpw' } });
      await manager.acquire('editor:a', { connectionId: config.id });
      expect(drivers.driver('mysql').opened[0]).toMatchObject({
        host: '127.0.0.1',
        port: 40_000,
        tlsServerName: 'db.internal',
        password: 'dbpw',
      });
      const [first] = tunnels.acquired;
      expect(first?.spec).toMatchObject({
        hops: [{ host: 'bastion', port: 22, user: 'deploy', auth: 'password', password: 'sshpw' }],
        target: { host: 'db.internal', port: 3306 },
        checkHostKey,
      });
    });

    it('reaches the server through a proxy with its stored password (V10.2.5)', async () => {
      const config = await store.add(
        { ...viaSsh, ssh: undefined, proxy: { kind: 'socks5', host: 'proxy', user: 'me' } },
        'dbpw',
        {},
        { proxyPassword: 'proxypw' },
      );
      await manager.acquire('editor:a', { connectionId: config.id });
      expect(tunnels.acquired[0]?.spec).toMatchObject({
        hops: [],
        proxy: { kind: 'socks5', host: 'proxy', port: 1080, user: 'me', password: 'proxypw' },
      });
      expect(drivers.driver('mysql').opened[0]).toMatchObject({ host: '127.0.0.1', port: 40_000 });
    });

    it('tests through a proxy with the password the form typed', async () => {
      await manager.test(
        { ...viaSsh, ssh: undefined, proxy: { kind: 'http', host: 'proxy' } },
        'dbpw',
        {},
        undefined,
        'typed',
      );
      expect(tunnels.privates[0]?.spec.proxy).toMatchObject({
        kind: 'http',
        port: 8080,
        password: 'typed',
      });
    });

    it('lends the tunnel to a program outside, until it lets go (V10.2.6)', async () => {
      const config = await store.add(viaSsh);
      const lease = await manager.leaseEndpoint(config.id);
      expect(lease.endpoint).toEqual({ host: '127.0.0.1', port: 40_000 });
      expect(tunnels.acquired).toHaveLength(1);
      await lease.release();
      expect(tunnels.released).toHaveLength(1);
      const direct = await store.add({ ...viaSsh, ssh: undefined, name: 'direct' });
      const none = await manager.leaseEndpoint(direct.id);
      expect(none.endpoint).toBeUndefined();
      await none.release();
      expect(tunnels.acquired).toHaveLength(1);
    });

    it('asks for one lease per session and gives it back when the session closes', async () => {
      const config = await store.add(viaSsh);
      await manager.acquire('editor:a', { connectionId: config.id });
      await manager.acquire('editor:b', { connectionId: config.id });
      expect(tunnels.acquired.map((entry) => entry.key)).toHaveLength(2);
      expect(new Set(tunnels.acquired.map((entry) => entry.key)).size).toBe(1);
      await manager.release('editor:a');
      expect(tunnels.released).toHaveLength(1);
      await manager.disconnect(config.id);
      expect(tunnels.released).toHaveLength(2);
    });

    it('lets go of the tunnel when the link drops', async () => {
      const config = await store.add(viaSsh);
      drivers.driver('mysql').executeError = linkLostError();
      const session = await manager.acquire('editor:a', { connectionId: config.id });
      await expect(drain(session.execute('SELECT 1'))).rejects.toThrow();
      await vi.waitFor(() => {
        expect(tunnels.released).toHaveLength(1);
      });
    });

    it('uses another tunnel key once the SSH settings change', async () => {
      const config = await store.add(viaSsh);
      await manager.acquire('editor:a', { connectionId: config.id });
      await manager.disconnect(config.id);
      await store.update(config.id, { ...viaSsh, ssh: { ...viaSsh.ssh, host: 'bastion2' } });
      await manager.acquire('editor:a', { connectionId: config.id });
      const [before, after] = tunnels.acquired.map((entry) => entry.key);
      expect(before).not.toBe(after);
    });

    it('explains a failed open with the SSH reason and gives the lease back', async () => {
      const config = await store.add(viaSsh);
      tunnels.forwardFailure = unreachable();
      drivers.driver('mysql').openError = new DbError('connection-failed', 'Connection lost');
      await expect(manager.acquire('editor:a', { connectionId: config.id })).rejects.toMatchObject({
        message: expect.stringContaining('cannot reach db:3306') as unknown,
      });
      expect(tunnels.released).toHaveLength(1);
      expect(manager.getState(config.id).status).toBe('error');
    });

    it('keeps the driver error when the tunnel itself had no trouble', async () => {
      const config = await store.add(viaSsh);
      drivers.driver('mysql').openError = new DbError('auth-failed', 'Access denied');
      await expect(manager.acquire('editor:a', { connectionId: config.id })).rejects.toMatchObject({
        code: 'auth-failed',
      });
    });

    it('fails the connection when the tunnel cannot open', async () => {
      const config = await store.add(viaSsh);
      tunnels.openError = new DbError('auth-failed', 'SSH login failed');
      await expect(manager.acquire('editor:a', { connectionId: config.id })).rejects.toMatchObject({
        code: 'auth-failed',
      });
      expect(drivers.driver('mysql').opened).toHaveLength(0);
      expect(manager.getState(config.id)).toEqual({ status: 'error', error: 'SSH login failed' });
    });

    it('opens no tunnel for direct connections', async () => {
      await manager.acquire('editor:a', { connectionId: mysql.id });
      expect(tunnels.acquired).toHaveLength(0);
      expect(drivers.driver('mysql').opened[0]).not.toHaveProperty('tlsServerName');
    });

    it('refuses SSH connections when no tunnel provider is wired in', async () => {
      manager = new ConnectionManager({ store, drivers, logger });
      const config = await store.add(viaSsh);
      await expect(manager.acquire('editor:a', { connectionId: config.id })).rejects.toMatchObject({
        code: 'unsupported',
      });
    });

    it('tests through a private tunnel with the given secrets and closes it', async () => {
      await manager.test(viaSsh, 'dbpw', { main: { password: 'typed' } });
      const [tunnel] = tunnels.privates;
      expect(tunnel?.spec.hops[0]?.password).toBe('typed');
      expect(tunnel?.closeCount).toBe(1);
      expect(drivers.driver('mysql').opened[0]).toMatchObject({ host: '127.0.0.1', port: 40_000 });
      expect(tunnels.acquired).toHaveLength(0);
    });

    it('closes the private tunnel when the test fails, with the SSH reason', async () => {
      tunnels.forwardFailure = unreachable();
      drivers.driver('mysql').openError = new DbError('connection-failed', 'reset');
      await expect(manager.test(viaSsh)).rejects.toMatchObject({
        message: expect.stringContaining('cannot reach') as unknown,
      });
      expect(tunnels.privates[0]?.closeCount).toBe(1);
    });

    it('refuses every host key when no check is wired in', async () => {
      manager = new ConnectionManager({ store, drivers, logger, tunnels });
      const config = await store.add(viaSsh);
      await manager.acquire('editor:a', { connectionId: config.id });
      const check = tunnels.acquired[0]?.spec.checkHostKey;
      expect(
        await check?.({ host: 'h', port: 22, algorithm: 'ssh-ed25519', fingerprint: 'SHA256:x' }),
      ).toBe(false);
    });
  });

  describe('isReadOnly', () => {
    it('follows the saved flag', async () => {
      expect(manager.isReadOnly(mysql.id)).toBe(false);
      await store.update(mysql.id, { ...mysql, readOnly: true });
      expect(manager.isReadOnly(mysql.id)).toBe(true);
      expect(manager.isReadOnly('missing')).toBe(false);
    });

    it('passes the flag to the driver, which opens the session read-only', async () => {
      await store.update(mysql.id, { ...mysql, readOnly: true });
      await manager.acquire('editor:a', { connectionId: mysql.id });
      expect(drivers.driver('mysql').opened[0]?.readOnly).toBe(true);
    });
  });

  describe('driverOf', () => {
    it('returns the driver of a saved connection', async () => {
      const driver = await manager.driverOf(mysql.id);
      expect(driver.id).toBe('mysql');
    });

    it('rejects an unknown connection', async () => {
      await expect(manager.driverOf('missing')).rejects.toMatchObject({ code: 'not-found' });
    });
  });

  describe('dispose', () => {
    it('closes every session and refuses further work', async () => {
      await manager.acquire('editor:a', { connectionId: mysql.id });
      await manager.acquire('editor:b', { connectionId: mysql.id });
      manager.dispose();
      expect(drivers.driver('mysql').sessions.every((s) => s.isClosed)).toBe(true);
      expect(manager.getState(mysql.id)).toEqual({ status: 'disconnected' });
      await expect(manager.acquire('editor:c', { connectionId: mysql.id })).rejects.toMatchObject({
        code: 'internal',
      });
    });

    it('is idempotent', async () => {
      await manager.connect(mysql.id);
      manager.dispose();
      expect(() => {
        manager.dispose();
      }).not.toThrow();
    });

    it('closes a session that finished opening after dispose', async () => {
      const driver = drivers.driver('mysql');
      const pending = manager.acquire('editor:a', { connectionId: mysql.id });
      manager.dispose();
      await expect(pending).rejects.toMatchObject({ code: 'internal' });
      expect(driver.sessions[0]?.isClosed).toBe(true);
    });
  });

  describe('treeOwner', () => {
    it('builds a stable owner key per connection', () => {
      expect(ConnectionManager.treeOwner('abc')).toBe('tree:abc');
      expect(ConnectionManager.treeOwner('abc')).not.toBe(ConnectionManager.treeOwner('def'));
    });
  });

  describe('transactions (V4.8)', () => {
    beforeEach(() => {
      drivers.driver('mysql').tracksTransactions = true;
    });

    it('reports the state of an owner and every change', async () => {
      const changes: unknown[] = [];
      manager.onDidChangeTransaction((change) => changes.push(change));
      expect(manager.transactionState('editor:a')).toBeUndefined();
      const session = await manager.acquire('editor:a', { connectionId: mysql.id });
      expect(manager.transactionState('editor:a')).toBe('idle');
      await drain(session.execute('BEGIN'));
      expect(manager.transactionState('editor:a')).toBe('open');
      await drain(session.execute('ROLLBACK'));
      expect(changes).toEqual([
        { owner: 'editor:a', connectionId: mysql.id, state: 'open' },
        { owner: 'editor:a', connectionId: mysql.id, state: 'idle' },
      ]);
    });

    it('says the transaction ended when its session is closed', async () => {
      const changes: unknown[] = [];
      manager.onDidChangeTransaction((change) => changes.push(change));
      const session = await manager.acquire('editor:a', { connectionId: mysql.id });
      await drain(session.execute('BEGIN'));
      await manager.release('editor:a');
      expect(changes.at(-1)).toEqual({
        owner: 'editor:a',
        connectionId: mysql.id,
        state: 'idle',
        ended: 'closed',
      });
    });

    it('says the transaction was lost with the link', async () => {
      const changes: { ended?: string }[] = [];
      manager.onDidChangeTransaction((change) => changes.push(change));
      const session = await manager.acquire('editor:a', { connectionId: mysql.id });
      await drain(session.execute('BEGIN'));
      const inner = drivers.driver('mysql').lastSession;
      if (inner !== undefined) {
        inner.executeError = linkLostError();
      }
      await expect(drain(session.execute('SELECT 1'))).rejects.toThrow();
      expect(changes.map((change) => change.ended)).toContain('lost');
    });

    it('lists the owners of a connection that have a transaction to end', async () => {
      const a = await manager.acquire('editor:a', { connectionId: mysql.id });
      await manager.acquire('editor:b', { connectionId: mysql.id });
      expect(manager.ownersInTransaction(mysql.id)).toEqual([]);
      await drain(a.execute('BEGIN'));
      expect(manager.ownersInTransaction(mysql.id)).toEqual(['editor:a']);
      expect(manager.ownersInTransaction('other')).toEqual([]);
    });

    it('stays quiet when an idle session closes, and survives a failing listener', async () => {
      const seen = vi.fn();
      manager.onDidChangeTransaction(() => {
        throw new Error('boom');
      });
      manager.onDidChangeTransaction(seen);
      await manager.acquire('editor:a', { connectionId: mysql.id });
      await manager.release('editor:a');
      expect(seen).not.toHaveBeenCalled();
      const session = await manager.acquire('editor:b', { connectionId: mysql.id });
      await drain(session.execute('BEGIN'));
      expect(seen).toHaveBeenCalledTimes(1);
    });
  });

  describe('session setup (V4.9)', () => {
    beforeEach(() => {
      drivers.driver('mysql').dialect = mysqlDialect;
    });

    async function withOptions(options: object, extra: object = {}) {
      return await store.add({
        name: 'Opt',
        driver: 'mysql',
        host: 'h',
        ...extra,
        options,
      });
    }

    it('runs the time zone and init SQL on every new session before handing it out', async () => {
      const config = await withOptions({ timeZone: 'UTC', initSql: 'SET a = 1; SET b = 2' });
      await manager.acquire('editor:a', { connectionId: config.id });
      await manager.acquire('editor:b', { connectionId: config.id });
      for (const session of drivers.driver('mysql').sessions) {
        expect(session.executed).toEqual(["SET time_zone = 'UTC'", 'SET a = 1', 'SET b = 2']);
      }
    });

    it('fails the connect, closes the session and says which statement failed', async () => {
      const config = await withOptions({ initSql: 'SET broken = 1' });
      drivers.driver('mysql').failExecuteWhen = (sql) => sql.includes('broken');
      await expect(manager.acquire('editor:a', { connectionId: config.id })).rejects.toThrow(
        'Init SQL failed at "SET broken = 1"',
      );
      expect(drivers.driver('mysql').lastSession?.isClosed).toBe(true);
      expect(manager.getState(config.id).status).toBe('error');
      expect(manager.sessionOf('editor:a')).toBeUndefined();
    });

    it('refuses init SQL that would lift read-only', async () => {
      const config = await withOptions(
        { initSql: 'SET SESSION TRANSACTION READ WRITE' },
        { readOnly: true },
      );
      await expect(manager.acquire('editor:a', { connectionId: config.id })).rejects.toThrow(
        'may not change anything',
      );
    });

    it('checks the setup in Test too', async () => {
      drivers.driver('mysql').failExecuteWhen = (sql) => sql.startsWith('SET time_zone');
      await expect(
        manager.test({ name: 't', driver: 'mysql', host: 'h', options: { timeZone: 'Mars' } }),
      ).rejects.toThrow('refused the time zone "Mars"');
    });

    it('keeps idle sessions alive when the connection asks', async () => {
      vi.useFakeTimers();
      try {
        const config = await withOptions({ keepAlive: 30 });
        await manager.acquire('editor:a', { connectionId: config.id });
        await vi.advanceTimersByTimeAsync(30_000);
        expect(drivers.driver('mysql').lastSession?.executed).toEqual(['SELECT 1']);
        await manager.release('editor:a');
        await vi.advanceTimersByTimeAsync(60_000);
        expect(drivers.driver('mysql').lastSession?.executed).toEqual(['SELECT 1']);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe('ConnectionManager with Redis (V7.1)', () => {
  let store: ConnectionStore;
  let drivers: FakeDriverProvider & { getRedis(): Promise<FakeRedisDriver> };
  let redis: FakeRedisDriver;
  let manager: ConnectionManager;
  let tunnels: FakeTunnels;
  let cache: ConnectionConfig;

  beforeEach(async () => {
    const logger = new RecordingLogger();
    store = new ConnectionStore({
      state: new FakeMemento(),
      secrets: new FakeSecretStorage(),
      logger,
    });
    redis = new FakeRedisDriver();
    drivers = Object.assign(new FakeDriverProvider(), { getRedis: () => Promise.resolve(redis) });
    tunnels = new FakeTunnels();
    manager = new ConnectionManager({
      store,
      drivers,
      logger,
      tunnels,
      checkHostKey: () => Promise.resolve(true),
    });
    cache = await store.add({ name: 'Cache', driver: 'redis', host: 'h', database: '2' }, 'pw');
  });

  it('opens a Redis session with the stored password and the database the target names', async () => {
    const session = await manager.acquireRedis('tree:x', { connectionId: cache.id });
    expect(redis.opened[0]).toMatchObject({ host: 'h', password: 'pw', database: '2' });
    expect(await session.call(['GET', 'k'])).toEqual(bulk('OK'));
    expect(manager.getState(cache.id)).toEqual({ status: 'connected' });
    expect(manager.redisSessionOf('tree:x')).toBe(session);
    expect(manager.sessionOf('tree:x')).toBeUndefined();
    await manager.acquireRedis('tree:y', { connectionId: cache.id, database: '5' });
    expect(redis.opened[1]?.database).toBe('5');
  });

  it('adds the Sentinel password to what the driver gets', async () => {
    const sentinel = await store.add(
      { name: 'S', driver: 'redis', host: 's', redis: { mode: 'sentinel', masterName: 'm' } },
      undefined,
      {},
      { sentinelPassword: 'spw' },
    );
    await manager.acquireRedis('a', { connectionId: sentinel.id });
    expect(redis.opened[0]).toMatchObject({ sentinelPassword: 'spw' });
    expect(redis.opened[0]).not.toHaveProperty('password');
  });

  it('runs the init commands before handing the session out', async () => {
    const withInit = await store.add({
      name: 'I',
      driver: 'redis',
      host: 'h',
      options: { initSql: 'CLIENT SETNAME app' },
    });
    await manager.acquireRedis('a', { connectionId: withInit.id });
    expect(redis.sessions[0]?.calls).toEqual([['CLIENT', 'SETNAME', 'app']]);
  });

  it('closes the session when an init command fails, and reports the connection failed', async () => {
    redis = new FakeRedisDriver((words) =>
      words[0] === 'CLIENT' ? new DbError('permission-denied', 'NOPERM') : bulk('OK'),
    );
    const withInit = await store.add({
      name: 'I',
      driver: 'redis',
      host: 'h',
      options: { initSql: 'CLIENT SETNAME app' },
    });
    await expect(manager.acquireRedis('a', { connectionId: withInit.id })).rejects.toMatchObject({
      code: 'permission-denied',
    });
    expect(redis.sessions[0]?.closed).toBe(true);
    expect(manager.getState(withInit.id).status).toBe('error');
  });

  it('keeps SQL and Redis apart, in both directions', async () => {
    const sql = await store.add({ name: 'Db', driver: 'mysql', host: 'h' });
    await expect(manager.acquire('a', { connectionId: cache.id })).rejects.toMatchObject({
      code: 'unsupported',
      message: expect.stringContaining('Redis connection') as unknown,
    });
    await expect(manager.acquireRedis('b', { connectionId: sql.id })).rejects.toMatchObject({
      code: 'unsupported',
    });
    await expect(manager.driverOf(cache.id)).rejects.toMatchObject({ code: 'unsupported' });
    expect(manager.familyOf(cache.id)).toBe('redis');
    expect(manager.familyOf(sql.id)).toBe('sql');
    expect(redis.opened).toEqual([]);
  });

  it('connects the tree on the database the connection names', async () => {
    await manager.connectAny(cache.id);
    expect(manager.redisSessionOf(ConnectionManager.treeOwner(cache.id, '2'))).toBeDefined();
    const sql = await store.add({ name: 'Db', driver: 'mysql', host: 'h' });
    await manager.connectAny(sql.id);
    expect(manager.sessionOf(ConnectionManager.treeOwner(sql.id))).toBeDefined();
  });

  it('closes every Redis session on disconnect', async () => {
    await manager.acquireRedis('a', { connectionId: cache.id });
    await manager.acquireRedis('b', { connectionId: cache.id });
    await manager.disconnect(cache.id);
    expect(redis.sessions.every((session) => session.closed)).toBe(true);
    expect(manager.getState(cache.id)).toEqual({ status: 'disconnected' });
    expect(manager.connectedIds()).toEqual([]);
  });

  it('drops a session whose link is gone, and opens a new one next time', async () => {
    const first = await manager.acquireRedis('a', { connectionId: cache.id });
    await redis.sessions[0]?.close();
    await expect(first.call(['PING'])).rejects.toMatchObject({ code: 'connection-failed' });
    expect(manager.redisSessionOf('a')).toBeUndefined();
    expect(manager.getState(cache.id).status).toBe('error');
    const second = await manager.acquireRedis('a', { connectionId: cache.id });
    expect(second).not.toBe(first);
    expect(redis.opened).toHaveLength(2);
  });

  it('goes through an SSH tunnel to one server', async () => {
    const tunnelled = await store.add({
      name: 'T',
      driver: 'redis',
      host: 'cache.internal',
      ssh: { id: 'b', host: 'bastion', user: 'u', auth: 'agent' },
    });
    await manager.acquireRedis('a', { connectionId: tunnelled.id });
    expect(redis.opened[0]).toMatchObject({
      host: '127.0.0.1',
      port: 40_000,
      tlsServerName: 'cache.internal',
    });
    await manager.disconnect(tunnelled.id);
    expect(tunnels.released).toHaveLength(1);
  });

  it('releases the tunnel when the driver cannot open', async () => {
    redis.openError = new DbError('auth-failed', 'WRONGPASS');
    const tunnelled = await store.add({
      name: 'T',
      driver: 'redis',
      host: 'cache.internal',
      ssh: { id: 'b', host: 'bastion', user: 'u', auth: 'agent' },
    });
    await expect(manager.acquireRedis('a', { connectionId: tunnelled.id })).rejects.toMatchObject({
      code: 'auth-failed',
    });
    expect(tunnels.released).toHaveLength(1);
  });

  it('tests settings with PING and closes the throwaway session', async () => {
    await manager.test(
      { name: 'p', driver: 'redis', host: 'h', redis: { mode: 'sentinel', masterName: 'm' } },
      'pw',
      {},
      'spw',
    );
    expect(redis.opened[0]).toMatchObject({ password: 'pw', sentinelPassword: 'spw' });
    expect(redis.sessions[0]?.calls).toEqual([['PING']]);
    expect(redis.sessions[0]?.closed).toBe(true);
    expect(manager.connectedIds()).toEqual([]);
  });

  it('tests through a private SSH tunnel and closes it', async () => {
    await manager.test(
      {
        name: 'p',
        driver: 'redis',
        host: 'cache.internal',
        ssh: { id: 'b', host: 'bastion', user: 'u', auth: 'password' },
      },
      'pw',
      { b: { password: 'typed' } },
    );
    expect(redis.opened[0]).toMatchObject({ host: '127.0.0.1', port: 40_000 });
    expect(tunnels.privates[0]?.spec.hops[0]?.password).toBe('typed');
    expect(tunnels.privates[0]?.closeCount).toBe(1);
    expect(redis.sessions[0]?.closed).toBe(true);
  });

  it('gives the SSH reason when a test cannot open through the tunnel', async () => {
    tunnels.forwardFailure = new DbError('connection-failed', 'The SSH server cannot reach it');
    redis.openError = new DbError('connection-failed', 'reset');
    await expect(
      manager.test({
        name: 'p',
        driver: 'redis',
        host: 'cache.internal',
        ssh: { id: 'b', host: 'bastion', user: 'u', auth: 'agent' },
      }),
    ).rejects.toMatchObject({ message: 'The SSH server cannot reach it' });
    expect(tunnels.privates[0]?.closeCount).toBe(1);
  });

  it('fails a test whose init commands fail, still closing the session', async () => {
    redis = new FakeRedisDriver((words) =>
      words[0] === 'SET' ? new DbError('permission-denied', 'NOPERM') : bulk('OK'),
    );
    await expect(
      manager.test({ name: 'p', driver: 'redis', host: 'h', options: { initSql: 'SET a b' } }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
    expect(redis.sessions[0]?.closed).toBe(true);
  });

  it('says Redis is not available without the driver', async () => {
    const plain = new ConnectionManager({
      store,
      drivers: new FakeDriverProvider(),
      logger: new RecordingLogger(),
    });
    await expect(plain.acquireRedis('a', { connectionId: cache.id })).rejects.toMatchObject({
      code: 'unsupported',
    });
  });
});

describe('ConnectionManager with MongoDB (V7.5)', () => {
  let store: ConnectionStore;
  let mongo: FakeMongoDriver;
  let manager: ConnectionManager;
  let tunnels: FakeTunnels;
  let shop: ConnectionConfig;

  beforeEach(async () => {
    const logger = new RecordingLogger();
    store = new ConnectionStore({
      state: new FakeMemento(),
      secrets: new FakeSecretStorage(),
      logger,
    });
    mongo = new FakeMongoDriver();
    tunnels = new FakeTunnels();
    manager = new ConnectionManager({
      store,
      drivers: Object.assign(new FakeDriverProvider(), {
        getMongo: () => Promise.resolve(mongo),
      }),
      logger,
      tunnels,
      checkHostKey: () => Promise.resolve(true),
    });
    shop = await store.add(
      { name: 'Shop', driver: 'mongodb', host: 'h', user: 'app', database: 'shop' },
      'pw',
    );
  });

  it('opens a MongoDB session with the stored password, one per owner', async () => {
    const session = await manager.acquireMongo('tree:x', { connectionId: shop.id });
    expect(mongo.configs[0]).toMatchObject({ host: 'h', user: 'app', password: 'pw' });
    expect(manager.getState(shop.id)).toEqual({ status: 'connected' });
    expect(manager.mongoSessionOf('tree:x')).toBe(session);
    expect(manager.redisSessionOf('tree:x')).toBeUndefined();
    expect(manager.sessionOf('tree:x')).toBeUndefined();
    expect(await manager.acquireMongo('tree:x', { connectionId: shop.id })).toBe(session);
    await manager.acquireMongo('page', { connectionId: shop.id });
    expect(mongo.configs).toHaveLength(2);
  });

  it('keeps SQL, Redis and MongoDB apart', async () => {
    const sql = await store.add({ name: 'Db', driver: 'mysql', host: 'h' });
    const cache = await store.add({ name: 'Cache', driver: 'redis', host: 'h' });
    await expect(manager.acquire('a', { connectionId: shop.id })).rejects.toMatchObject({
      code: 'unsupported',
      message: expect.stringContaining('MongoDB connection') as unknown,
    });
    await expect(manager.acquireMongo('b', { connectionId: sql.id })).rejects.toMatchObject({
      code: 'unsupported',
      message: expect.stringContaining('not a MongoDB connection') as unknown,
    });
    await expect(manager.acquireRedis('c', { connectionId: shop.id })).rejects.toMatchObject({
      code: 'unsupported',
    });
    await expect(manager.acquireMongo('d', { connectionId: cache.id })).rejects.toMatchObject({
      code: 'unsupported',
    });
    await expect(manager.driverOf(shop.id)).rejects.toMatchObject({ code: 'unsupported' });
    expect(manager.familyOf(shop.id)).toBe('mongodb');
    expect(mongo.configs).toEqual([]);
  });

  it('connects the tree with one session for every database', async () => {
    await manager.connectAny(shop.id);
    expect(manager.mongoSessionOf(ConnectionManager.treeOwner(shop.id))).toBeDefined();
  });

  it('drops a session whose link is gone, and opens a new one next time', async () => {
    const first = await manager.acquireMongo('a', { connectionId: shop.id });
    await mongo.sessions[0]?.close();
    await expect(first.listDatabases()).rejects.toMatchObject({ code: 'connection-failed' });
    expect(manager.mongoSessionOf('a')).toBeUndefined();
    expect(manager.getState(shop.id).status).toBe('error');
    const second = await manager.acquireMongo('a', { connectionId: shop.id });
    expect(second).not.toBe(first);
  });

  it('closes every MongoDB session on disconnect', async () => {
    await manager.acquireMongo('a', { connectionId: shop.id });
    await manager.acquireMongo('b', { connectionId: shop.id });
    await manager.disconnect(shop.id);
    expect(mongo.sessions.every((session) => session.closed)).toBe(true);
    expect(manager.connectedIds()).toEqual([]);
  });

  it('goes through an SSH tunnel to one server, checking TLS against the real name', async () => {
    const tunnelled = await store.add({
      name: 'T',
      driver: 'mongodb',
      host: 'db.internal',
      ssh: { id: 'b', host: 'bastion', user: 'u', auth: 'agent' },
    });
    await manager.acquireMongo('a', { connectionId: tunnelled.id });
    expect(mongo.configs[0]).toMatchObject({
      host: '127.0.0.1',
      port: 40_000,
      tlsServerName: 'db.internal',
    });
    await manager.disconnect(tunnelled.id);
    expect(tunnels.released).toHaveLength(1);
  });

  it('releases the tunnel and reports the failure when the driver cannot open', async () => {
    mongo.failure = new DbError('auth-failed', 'Authentication failed.');
    const tunnelled = await store.add({
      name: 'T',
      driver: 'mongodb',
      host: 'db.internal',
      ssh: { id: 'b', host: 'bastion', user: 'u', auth: 'agent' },
    });
    await expect(manager.acquireMongo('a', { connectionId: tunnelled.id })).rejects.toMatchObject({
      code: 'auth-failed',
    });
    expect(tunnels.released).toHaveLength(1);
    expect(manager.getState(tunnelled.id)).toMatchObject({ status: 'error' });
  });

  it('tests settings by opening and closing a throwaway session', async () => {
    await manager.test({ name: 'p', driver: 'mongodb', host: 'h', user: 'u' }, 'secret');
    expect(mongo.configs[0]).toMatchObject({ id: 'test', password: 'secret' });
    expect(mongo.sessions[0]?.closed).toBe(true);
    expect(manager.connectedIds()).toEqual([]);
    mongo.failure = new DbError('connection-failed', 'refused');
    await expect(manager.test({ name: 'p', driver: 'mongodb', host: 'h' })).rejects.toMatchObject({
      code: 'connection-failed',
    });
  });

  it('says MongoDB is not available without the driver', async () => {
    const plain = new ConnectionManager({
      store,
      drivers: new FakeDriverProvider(),
      logger: new RecordingLogger(),
    });
    await expect(plain.acquireMongo('a', { connectionId: shop.id })).rejects.toMatchObject({
      code: 'unsupported',
    });
  });
});

describe('ConnectionManager with Elasticsearch (V7.8)', () => {
  async function setup() {
    const logger = new RecordingLogger();
    const store = new ConnectionStore({
      state: new FakeMemento(),
      secrets: new FakeSecretStorage(),
      logger,
    });
    const elastic = new FakeElasticDriver();
    const tunnels = new FakeTunnels();
    const manager = new ConnectionManager({
      store,
      drivers: Object.assign(new FakeDriverProvider(), {
        getElastic: () => Promise.resolve(elastic),
      }),
      logger,
      tunnels,
      checkHostKey: () => Promise.resolve(true),
    });
    const search = await store.add(
      { name: 'Search', driver: 'elasticsearch', host: 'h', user: 'elastic' },
      'pw',
    );
    return { store, elastic, manager, search, tunnels };
  }

  it('opens a session with the stored password and keeps the families apart', async () => {
    const { manager, elastic, search, store } = await setup();
    const session = await manager.acquireElastic('tree:x', { connectionId: search.id });
    expect(elastic.configs[0]).toMatchObject({ host: 'h', user: 'elastic', password: 'pw' });
    expect(manager.elasticSessionOf('tree:x')).toBe(session);
    expect(manager.mongoSessionOf('tree:x')).toBeUndefined();
    expect(manager.familyOf(search.id)).toBe('elasticsearch');
    await expect(manager.acquire('a', { connectionId: search.id })).rejects.toMatchObject({
      message: expect.stringContaining('Elasticsearch connection') as unknown,
    });
    const sql = await store.add({ name: 'Db', driver: 'mysql', host: 'h' });
    await expect(manager.acquireElastic('b', { connectionId: sql.id })).rejects.toMatchObject({
      message: expect.stringContaining('not an Elasticsearch connection') as unknown,
    });
    await expect(manager.driverOf(search.id)).rejects.toMatchObject({ code: 'unsupported' });
  });

  it('connects the tree, drops a lost session and closes all on disconnect', async () => {
    const { manager, elastic, search } = await setup();
    await manager.connectAny(search.id);
    const tree = manager.elasticSessionOf(ConnectionManager.treeOwner(search.id));
    expect(tree).toBeDefined();
    await elastic.sessions[0]?.close();
    await expect(tree?.request({ method: 'GET', path: '/' })).rejects.toMatchObject({
      code: 'connection-failed',
    });
    expect(manager.elasticSessionOf(ConnectionManager.treeOwner(search.id))).toBeUndefined();
    await manager.acquireElastic('a', { connectionId: search.id });
    await manager.disconnect(search.id);
    expect(elastic.sessions.every((session) => session.closed)).toBe(true);
  });

  it('goes through an SSH tunnel and tests settings with a throwaway session', async () => {
    const { manager, elastic, store, tunnels } = await setup();
    const tunnelled = await store.add({
      name: 'T',
      driver: 'elasticsearch',
      host: 'es.internal',
      ssh: { id: 'b', host: 'bastion', user: 'u', auth: 'agent' },
    });
    await manager.acquireElastic('a', { connectionId: tunnelled.id });
    expect(elastic.configs[0]).toMatchObject({
      host: '127.0.0.1',
      port: 40_000,
      tlsServerName: 'es.internal',
    });
    await manager.disconnect(tunnelled.id);
    expect(tunnels.released).toHaveLength(1);
    await manager.test({ name: 't', driver: 'elasticsearch', host: 'h' }, 'secret');
    expect(elastic.configs.at(-1)).toMatchObject({ id: 'test', password: 'secret' });
    expect(elastic.sessions.at(-1)?.closed).toBe(true);
    elastic.failure = new DbError('auth-failed', 'no');
    await expect(
      manager.test({ name: 't', driver: 'elasticsearch', host: 'h' }),
    ).rejects.toMatchObject({
      code: 'auth-failed',
    });
  });

  it('says Elasticsearch is not available without the driver', async () => {
    const { store, search } = await setup();
    const plain = new ConnectionManager({
      store,
      drivers: new FakeDriverProvider(),
      logger: new RecordingLogger(),
    });
    await expect(plain.acquireElastic('a', { connectionId: search.id })).rejects.toMatchObject({
      code: 'unsupported',
    });
  });
});

describe('redisDatabaseOf', () => {
  it('is the number the connection names, 0 without one', () => {
    expect(redisDatabaseOf({})).toBe('0');
    expect(redisDatabaseOf({ database: ' ' })).toBe('0');
    expect(redisDatabaseOf({ database: '03' })).toBe('3');
  });
});
