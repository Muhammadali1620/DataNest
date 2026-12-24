import { beforeEach, describe, expect, it } from 'vitest';
import { DbError } from '../../../src/core/errors';
import type { ConnectionInput } from '../../../src/shared/connection';
import {
  CONNECTIONS_STATE_KEY,
  ConnectionStore,
  passwordSecretKey,
  proxySecretKey,
  registrySecretKey,
  sentinelSecretKey,
  sshSecretKey,
} from '../../../src/services/connection-store';
import {
  type ProjectFiles,
  type ProjectFolder,
  ProjectConnections,
  projectConnectionId,
} from '../../../src/services/project-connections';
import { FakeMemento, FakeSecretStorage, RecordingLogger } from '../../helpers/fakes';

const mysqlInput: ConnectionInput = {
  name: 'Local MySQL',
  driver: 'mysql',
  host: '127.0.0.1',
  port: 7306,
  user: 'root',
  database: 'app',
};

describe('ConnectionStore', () => {
  let state: FakeMemento;
  let secrets: FakeSecretStorage;
  let logger: RecordingLogger;
  let store: ConnectionStore;

  beforeEach(() => {
    state = new FakeMemento();
    secrets = new FakeSecretStorage();
    logger = new RecordingLogger();
    store = new ConnectionStore({ state, secrets, logger });
  });

  describe('two windows (V17.4)', () => {
    it('keep what the other one saved', async () => {
      const other = new ConnectionStore({ state, secrets, logger });
      const mine = await store.add(mysqlInput);
      const theirs = await other.add({ ...mysqlInput, name: 'Theirs' });
      await other.createFolder('Shared');
      await store.setColor(mine.id, 'red');
      expect(store.list().map((item) => item.name)).toEqual(['Local MySQL', 'Theirs']);
      await other.remove(theirs.id);
      await store.add({ ...mysqlInput, name: 'Third' });
      const fresh = new ConnectionStore({ state, secrets, logger });
      expect(fresh.list().map((item) => item.name)).toEqual(['Local MySQL', 'Third']);
      expect(fresh.folders()).toEqual(['Shared']);
      expect(fresh.get(mine.id)?.color).toBe('red');
    });

    it('keep the list at hand when the saved one cannot be read', async () => {
      await store.add(mysqlInput);
      await state.update('connections', { version: 99 });
      expect(store.reload()).toBe(false);
      expect(store.list()).toHaveLength(1);
    });
  });

  describe('add', () => {
    it('adds a connection with a unique id and persists it', async () => {
      const first = await store.add(mysqlInput, 'secret');
      const second = await store.add({ name: 'Other', driver: 'sqlite', file: '/db' });
      expect(first.id).not.toBe(second.id);
      expect(store.list().map((c) => c.name)).toEqual(['Local MySQL', 'Other']);
      const reloaded = new ConnectionStore({ state, secrets, logger });
      expect(reloaded.list()).toEqual(store.list());
    });

    it('stores the password only in secrets, never in state', async () => {
      const config = await store.add(mysqlInput, 'hunter2');
      expect(await store.getPassword(config.id)).toBe('hunter2');
      expect(JSON.stringify([...state.data.entries()])).not.toContain('hunter2');
      expect(JSON.stringify(store.list())).not.toContain('hunter2');
    });

    it('does not create a secret for an empty or missing password', async () => {
      const a = await store.add(mysqlInput);
      const b = await store.add({ ...mysqlInput, name: 'b' }, '');
      expect(secrets.data.size).toBe(0);
      expect(await store.getPassword(a.id)).toBeUndefined();
      expect(await store.getPassword(b.id)).toBeUndefined();
    });

    it('trims text fields and drops empty optional ones', async () => {
      const config = await store.add({
        name: '  Padded  ',
        driver: 'mysql',
        host: ' h ',
        user: '  ',
        database: '',
      });
      expect(config).toMatchObject({ name: 'Padded', host: 'h' });
      expect(config.user).toBeUndefined();
      expect(config.database).toBeUndefined();
    });

    it('drops fields that do not apply to the driver kind', async () => {
      const config = await store.add({
        name: 'File',
        driver: 'sqlite',
        file: '/db',
        host: 'ignored',
        port: 7306,
        user: 'ignored',
      });
      expect(config.host).toBeUndefined();
      expect(config.port).toBeUndefined();
      expect(config.user).toBeUndefined();
      expect(config.file).toBe('/db');
    });

    it('rejects invalid input', async () => {
      await expect(store.add({ name: '', driver: 'mysql', host: 'h' })).rejects.toThrow(
        'name-empty',
      );
      await expect(store.add({ name: 'x', driver: 'sqlite' })).rejects.toThrow('file-empty');
      expect(store.list()).toEqual([]);
    });
  });

  describe('update', () => {
    it('replaces the config and keeps the order', async () => {
      const a = await store.add(mysqlInput);
      await store.add({ name: 'B', driver: 'sqlite', file: '/b' });
      await store.update(a.id, { ...mysqlInput, name: 'Renamed' });
      expect(store.list().map((c) => c.name)).toEqual(['Renamed', 'B']);
    });

    it('keeps the password by default', async () => {
      const a = await store.add(mysqlInput, 'old');
      await store.update(a.id, mysqlInput);
      expect(await store.getPassword(a.id)).toBe('old');
    });

    it('replaces the password with kind=set', async () => {
      const a = await store.add(mysqlInput, 'old');
      await store.update(a.id, mysqlInput, { kind: 'set', value: 'new' });
      expect(await store.getPassword(a.id)).toBe('new');
    });

    it('erases the password with kind=clear or an empty set', async () => {
      const a = await store.add(mysqlInput, 'old');
      await store.update(a.id, mysqlInput, { kind: 'clear' });
      expect(await store.getPassword(a.id)).toBeUndefined();
      await store.update(a.id, mysqlInput, { kind: 'set', value: 'x' });
      await store.update(a.id, mysqlInput, { kind: 'set', value: '' });
      expect(await store.getPassword(a.id)).toBeUndefined();
    });

    it('throws not-found for an unknown id', async () => {
      await expect(store.update('missing', mysqlInput)).rejects.toMatchObject({
        name: 'DbError',
        code: 'not-found',
      });
    });
  });

  describe('remove', () => {
    it('removes the config together with its password', async () => {
      const a = await store.add(mysqlInput, 'secret');
      await store.remove(a.id);
      expect(store.list()).toEqual([]);
      expect(secrets.data.has(passwordSecretKey(a.id))).toBe(false);
    });

    it('is a silent no-op for an unknown id', async () => {
      await store.add(mysqlInput);
      await expect(store.remove('missing')).resolves.toBeUndefined();
      expect(store.list()).toHaveLength(1);
    });
  });

  describe('duplicate', () => {
    it('copies the config and its password under a new id', async () => {
      const a = await store.add(mysqlInput, 'secret');
      const copy = await store.duplicate(a.id);
      expect(copy.id).not.toBe(a.id);
      expect(copy.name).toBe('Local MySQL (copy)');
      expect(copy.host).toBe(a.host);
      expect(await store.getPassword(copy.id)).toBe('secret');
    });

    it('numbers copies when the name is taken and accepts an explicit name', async () => {
      const a = await store.add(mysqlInput);
      const first = await store.duplicate(a.id);
      const second = await store.duplicate(a.id);
      expect(first.name).toBe('Local MySQL (copy)');
      expect(second.name).toBe('Local MySQL (copy 2)');
      const named = await store.duplicate(a.id, 'Staging');
      expect(named.name).toBe('Staging');
    });

    it('does not invent a password when the source has none', async () => {
      const a = await store.add(mysqlInput);
      const copy = await store.duplicate(a.id);
      expect(await store.getPassword(copy.id)).toBeUndefined();
      expect(secrets.data.size).toBe(0);
    });

    it('throws not-found for an unknown id', async () => {
      await expect(store.duplicate('missing')).rejects.toMatchObject({ code: 'not-found' });
    });
  });

  describe('onDidChange', () => {
    it('fires once per mutation and not for reads', async () => {
      let fired = 0;
      store.onDidChange(() => fired++);
      const a = await store.add(mysqlInput);
      await store.update(a.id, mysqlInput);
      await store.duplicate(a.id);
      store.list();
      await store.getPassword(a.id);
      await store.remove(a.id);
      expect(fired).toBe(4);
    });

    it('does not fire after the listener is disposed or for no-op removes', async () => {
      let fired = 0;
      const subscription = store.onDidChange(() => fired++);
      await store.remove('missing');
      subscription.dispose();
      await store.add(mysqlInput);
      expect(fired).toBe(0);
    });

    it('a throwing listener is logged and does not break others', async () => {
      let fired = 0;
      store.onDidChange(() => {
        throw new Error('boom');
      });
      store.onDidChange(() => fired++);
      await store.add(mysqlInput);
      expect(fired).toBe(1);
      expect(logger.messages('warn')).toContain('A connection change listener failed');
    });
  });

  describe('corrupted state', () => {
    it('starts empty and logs when the stored value has a wrong shape', () => {
      const badState = new FakeMemento(new Map([[CONNECTIONS_STATE_KEY, { version: 99 }]]));
      const log = new RecordingLogger();
      const broken = new ConnectionStore({ state: badState, secrets, logger: log });
      expect(broken.list()).toEqual([]);
      expect(log.messages('error')).toContain('Saved connections are corrupted and were ignored');
    });

    it('rejects a config entry with an injected unknown field', () => {
      const badState = new FakeMemento(
        new Map([
          [
            CONNECTIONS_STATE_KEY,
            {
              version: 1,
              items: [{ id: 'a', name: 'ok', driver: 'mysql', host: 'h', __proto__injected: true }],
            },
          ],
        ]),
      );
      const broken = new ConnectionStore({ state: badState, secrets, logger });
      expect(broken.list()).toEqual([]);
    });

    it('errors from the store surface as DbError, not silent corruption', async () => {
      await expect(store.update('missing', mysqlInput)).rejects.toBeInstanceOf(DbError);
    });
  });

  describe('SSH', () => {
    const viaSsh: ConnectionInput = {
      ...mysqlInput,
      ssh: { id: 'main', host: ' bastion ', port: 2222, user: ' deploy ', auth: 'password' },
    };

    it('saves the hop trimmed and its secrets in SecretStorage only', async () => {
      const config = await store.add(viaSsh, 'db', { main: { password: 'sshpw', passphrase: '' } });
      expect(config.ssh).toEqual({
        id: 'main',
        host: 'bastion',
        port: 2222,
        user: 'deploy',
        auth: 'password',
      });
      expect(secrets.data.get(sshSecretKey(config.id, 'main', 'password'))).toBe('sshpw');
      expect(secrets.data.has(sshSecretKey(config.id, 'main', 'passphrase'))).toBe(false);
      expect(JSON.stringify(state.get(CONNECTIONS_STATE_KEY))).not.toContain('sshpw');
      expect(await store.getSshSecrets(config.id)).toEqual({ main: { password: 'sshpw' } });
    });

    it('saves the algorithm rules of a hop trimmed, without blank kinds (V13.10)', async () => {
      const config = await store.add({
        ...mysqlInput,
        ssh: {
          id: 'main',
          host: 'old',
          user: 'u',
          auth: 'agent',
          algorithms: { kex: ' +diffie-hellman-group1-sha1 ', cipher: '  ', hmac: 'hmac-md5' },
          jumps: [
            { id: 'j', host: 'e', user: 'u', auth: 'agent', algorithms: { kex: '', cipher: ' ' } },
          ],
        },
      });
      expect(config.ssh?.algorithms).toEqual({
        kex: '+diffie-hellman-group1-sha1',
        hmac: 'hmac-md5',
      });
      expect(config.ssh?.jumps?.[0]).not.toHaveProperty('algorithms');
      const reloaded = new ConnectionStore({ state, secrets, logger });
      expect(reloaded.get(config.id)?.ssh?.algorithms).toEqual(config.ssh?.algorithms);
    });

    it('refuses a rule that names an algorithm ssh2 does not know (V13.10)', async () => {
      await expect(
        store.add({
          ...mysqlInput,
          ssh: {
            id: 'main',
            host: 'h',
            user: 'u',
            auth: 'agent',
            algorithms: { kex: '+nonsense' },
          },
        }),
      ).rejects.toMatchObject({ code: 'unsupported' });
    });

    it('keeps only the fields of the chosen method', async () => {
      const config = await store.add({
        ...mysqlInput,
        ssh: {
          id: 'main',
          host: 'b',
          user: 'u',
          auth: 'agent',
          keyFile: '/key',
          agentSocket: ' /run/agent ',
        },
      });
      expect(config.ssh).toEqual({
        id: 'main',
        host: 'b',
        user: 'u',
        auth: 'agent',
        agentSocket: '/run/agent',
      });
    });

    it('keeps SSH settings for a SQLite file: it is then on that server (V12.8)', async () => {
      const config = await store.add({ name: 'f', driver: 'sqlite', file: '/db', ssh: viaSsh.ssh });
      expect(config.ssh).toMatchObject({ host: 'bastion' });
    });

    it('refuses a hop that cannot be used', async () => {
      await expect(
        store.add({ ...mysqlInput, ssh: { id: 'main', host: '', user: 'u', auth: 'password' } }),
      ).rejects.toMatchObject({ message: expect.stringContaining('ssh-host-empty') as unknown });
      await expect(
        store.add({ ...mysqlInput, ssh: { id: 'a b', host: 'h', user: 'u', auth: 'password' } }),
      ).rejects.toMatchObject({ message: expect.stringContaining('ssh-id-invalid') as unknown });
    });

    it('keeps, replaces and erases hop secrets on update', async () => {
      const config = await store.add(viaSsh, undefined, { main: { password: 'one' } });
      await store.update(config.id, viaSsh);
      expect(await store.getSshSecrets(config.id)).toEqual({ main: { password: 'one' } });
      await store.update(config.id, viaSsh, undefined, {
        main: { password: { kind: 'set', value: 'two' }, passphrase: { kind: 'set', value: 'pp' } },
      });
      expect(await store.getSshSecrets(config.id)).toEqual({
        main: { password: 'two', passphrase: 'pp' },
      });
      await store.update(config.id, viaSsh, undefined, {
        main: { password: { kind: 'clear' }, passphrase: { kind: 'set', value: '' } },
      });
      expect(await store.getSshSecrets(config.id)).toEqual({ main: {} });
    });

    it('erases the secrets of a hop that was removed or replaced', async () => {
      const config = await store.add(viaSsh, 'db', { main: { password: 'p', passphrase: 'q' } });
      await store.update(config.id, {
        ...viaSsh,
        ssh: { id: 'other', host: 'bastion', user: 'deploy', auth: 'password' },
      });
      expect(secrets.data.has(sshSecretKey(config.id, 'main', 'password'))).toBe(false);
      expect(secrets.data.has(sshSecretKey(config.id, 'main', 'passphrase'))).toBe(false);
      await store.update(config.id, mysqlInput);
      expect(store.get(config.id)?.ssh).toBeUndefined();
      expect(await store.getPassword(config.id)).toBe('db');
    });

    it('removes and duplicates hop secrets along with the connection', async () => {
      const config = await store.add(viaSsh, undefined, { main: { password: 'p' } });
      const copy = await store.duplicate(config.id);
      expect(copy.ssh).toEqual(config.ssh);
      expect(await store.getSshSecrets(copy.id)).toEqual({ main: { password: 'p' } });
      await store.remove(config.id);
      expect(secrets.data.has(sshSecretKey(config.id, 'main', 'password'))).toBe(false);
      expect(await store.getSshSecrets(copy.id)).toEqual({ main: { password: 'p' } });
    });

    it('has no SSH secrets for unknown or direct connections', async () => {
      expect(await store.getSshSecrets('missing')).toEqual({});
      const direct = await store.add(mysqlInput);
      expect(await store.getSshSecrets(direct.id)).toEqual({});
    });

    it('loads saved state with an SSH hop and rejects a broken one', () => {
      const good = new FakeMemento(
        new Map<string, unknown>([
          [
            CONNECTIONS_STATE_KEY,
            {
              version: 1,
              items: [{ id: 'x', name: 'n', driver: 'mysql', host: 'h', ssh: viaSsh.ssh }],
            },
          ],
        ]),
      );
      expect(new ConnectionStore({ state: good, secrets, logger }).get('x')?.ssh?.id).toBe('main');
      const bad = new FakeMemento(
        new Map<string, unknown>([
          [
            CONNECTIONS_STATE_KEY,
            {
              version: 1,
              items: [{ id: 'x', name: 'n', driver: 'mysql', host: 'h', ssh: { id: 'main' } }],
            },
          ],
        ]),
      );
      expect(new ConnectionStore({ state: bad, secrets, logger }).list()).toEqual([]);
    });

    it('stores jumps normalized, with secrets per jump, and erases those of a removed jump', async () => {
      const main = { id: 'main', host: 'bastion', user: 'deploy', auth: 'password' as const };
      const jumpB = { id: 'b', host: 'b.example', user: 'j', auth: 'key' as const, keyFile: '/k' };
      const jumps = [
        { id: 'a', host: ' a.example ', user: 'j', auth: 'password' as const, keyFile: '/x' },
        jumpB,
      ];
      const config = await store.add({ ...viaSsh, ssh: { ...main, jumps } }, undefined, {
        a: { password: 'pa' },
        b: { passphrase: 'pb' },
        main: { password: 'pm' },
      });
      expect(config.ssh?.jumps).toEqual([
        { id: 'a', host: 'a.example', user: 'j', auth: 'password' },
        { id: 'b', host: 'b.example', user: 'j', auth: 'key', keyFile: '/k' },
      ]);
      expect(await store.getSshSecrets(config.id)).toEqual({
        a: { password: 'pa' },
        b: { passphrase: 'pb' },
        main: { password: 'pm' },
      });
      await store.update(config.id, { ...viaSsh, ssh: { ...main, jumps: [jumpB] } });
      expect(secrets.data.has(sshSecretKey(config.id, 'a', 'password'))).toBe(false);
      expect(await store.getSshSecrets(config.id)).toEqual({
        b: { passphrase: 'pb' },
        main: { password: 'pm' },
      });
    });

    it('drops an empty jump list', async () => {
      const config = await store.add({
        ...viaSsh,
        ssh: { id: 'main', host: 'bastion', user: 'deploy', auth: 'password', jumps: [] },
      });
      expect(config.ssh).not.toHaveProperty('jumps');
    });
  });
});

describe('ConnectionStore SSL', () => {
  it('keeps the mode and trimmed files, and drops SSL for file databases', async () => {
    const store = new ConnectionStore({
      state: new FakeMemento(),
      secrets: new FakeSecretStorage(),
      logger: new RecordingLogger(),
    });
    const config = await store.add({
      ...mysqlInput,
      ssl: { mode: 'verify-ca', ca: ' /etc/ca.crt ', cert: '', key: ' ' },
    });
    expect(config.ssl).toEqual({ mode: 'verify-ca', ca: '/etc/ca.crt' });
    const file = await store.add({
      name: 'f',
      driver: 'sqlite',
      file: '/db',
      ssl: { mode: 'require' },
    });
    expect(file.ssl).toBeUndefined();
    await expect(
      store.add({ ...mysqlInput, ssl: { mode: 'require', cert: '/c' } }),
    ).rejects.toThrow('ssl-cert-without-key');
  });
});

describe('ConnectionStore folders', () => {
  let state: FakeMemento;
  let store: ConnectionStore;
  const input = (name: string, folder?: string): ConnectionInput => ({
    name,
    driver: 'mysql',
    host: 'h',
    ...(folder === undefined ? {} : { folder }),
  });
  const order = () => store.list().map((config) => `${config.folder ?? '-'}:${config.name}`);

  beforeEach(() => {
    state = new FakeMemento();
    store = new ConnectionStore({
      state,
      secrets: new FakeSecretStorage(),
      logger: new RecordingLogger(),
    });
  });

  it('creates folders in order and refuses empty, too long or taken names', async () => {
    await store.createFolder(' Prod ');
    await store.createFolder('Dev');
    expect(store.folders()).toEqual(['Prod', 'Dev']);
    await expect(store.createFolder('Prod')).rejects.toThrow('already exists');
    await expect(store.createFolder('  ')).rejects.toThrow('name');
    await expect(store.createFolder('x'.repeat(201))).rejects.toThrow('name');
  });

  it('saves folders and connections as version 2 and reads them back', async () => {
    await store.createFolder('Prod');
    await store.add(input('a', 'Prod'));
    expect(state.get(CONNECTIONS_STATE_KEY)).toMatchObject({ version: 2, folders: ['Prod'] });
    const reloaded = new ConnectionStore({
      state,
      secrets: new FakeSecretStorage(),
      logger: new RecordingLogger(),
    });
    expect(reloaded.folders()).toEqual(['Prod']);
    expect(reloaded.list()[0]?.folder).toBe('Prod');
  });

  it('reads version 1 state without folders', () => {
    const old = new FakeMemento(
      new Map<string, unknown>([
        [
          CONNECTIONS_STATE_KEY,
          { version: 1, items: [{ id: 'x', name: 'n', driver: 'mysql', host: 'h' }] },
        ],
      ]),
    );
    const loaded = new ConnectionStore({
      state: old,
      secrets: new FakeSecretStorage(),
      logger: new RecordingLogger(),
    });
    expect(loaded.folders()).toEqual([]);
    expect(loaded.list()).toHaveLength(1);
  });

  it('lists a folder a connection names even when the list lost it', async () => {
    await store.add(input('a', 'Imported'));
    expect(store.folders()).toEqual(['Imported']);
    const broken = new FakeMemento(
      new Map<string, unknown>([
        [
          CONNECTIONS_STATE_KEY,
          {
            version: 2,
            folders: ['A', 'A'],
            items: [{ id: 'x', name: 'n', driver: 'mysql', host: 'h', folder: 'B' }],
          },
        ],
      ]),
    );
    expect(
      new ConnectionStore({
        state: broken,
        secrets: new FakeSecretStorage(),
        logger: new RecordingLogger(),
      }).folders(),
    ).toEqual(['A', 'B']);
  });

  it('renames a folder with its connections, and refuses a taken name', async () => {
    await store.createFolder('Prod');
    await store.createFolder('Dev');
    await store.add(input('a', 'Prod'));
    expect(await store.renameFolder('Prod', ' Live ')).toBe('Live');
    expect(store.folders()).toEqual(['Live', 'Dev']);
    expect(store.list()[0]?.folder).toBe('Live');
    await expect(store.renameFolder('Live', 'Dev')).rejects.toThrow('already exists');
    await expect(store.renameFolder('Missing', 'X')).rejects.toMatchObject({ code: 'not-found' });
    expect(await store.renameFolder('Dev', 'Dev')).toBe('Dev');
  });

  it('removes a folder and moves its connections to the top level', async () => {
    await store.createFolder('Prod');
    const a = await store.add(input('a', 'Prod'));
    await store.removeFolder('Prod');
    expect(store.folders()).toEqual([]);
    expect(store.get(a.id)).not.toHaveProperty('folder');
    await expect(store.removeFolder('Prod')).rejects.toMatchObject({ code: 'not-found' });
  });

  it('moves a folder in front of another one, or last', async () => {
    for (const name of ['A', 'B', 'C']) {
      await store.createFolder(name);
    }
    await store.moveFolder('C', { before: 'A' });
    expect(store.folders()).toEqual(['C', 'A', 'B']);
    await store.moveFolder('C');
    expect(store.folders()).toEqual(['A', 'B', 'C']);
    await store.moveFolder('A', { before: 'missing' });
    expect(store.folders()).toEqual(['B', 'C', 'A']);
    await store.moveFolder('B', { before: 'B' });
    expect(store.folders()).toEqual(['B', 'C', 'A']);
  });

  it('moves connections into a folder, keeping their order, after its last one', async () => {
    await store.createFolder('Prod');
    const a = await store.add(input('a'));
    const b = await store.add(input('b', 'Prod'));
    const c = await store.add(input('c'));
    await store.add(input('d'));
    await store.moveConnections([c.id, a.id], { folder: 'Prod' });
    expect(order()).toEqual(['Prod:b', 'Prod:a', 'Prod:c', '-:d']);
    await store.moveConnections([b.id], { folder: 'Prod', before: a.id });
    expect(order()).toEqual(['Prod:b', 'Prod:a', 'Prod:c', '-:d']);
    await store.moveConnections([c.id], { folder: 'Prod', before: b.id });
    expect(order()).toEqual(['Prod:c', 'Prod:b', 'Prod:a', '-:d']);
  });

  it('moves connections to the top level, at its end or before one', async () => {
    await store.createFolder('Prod');
    const a = await store.add(input('a', 'Prod'));
    const b = await store.add(input('b'));
    await store.moveConnections([a.id], {});
    expect(order()).toEqual(['-:b', '-:a']);
    expect(store.get(a.id)).not.toHaveProperty('folder');
    await store.moveConnections([a.id], { before: b.id });
    expect(order()).toEqual(['-:a', '-:b']);
  });

  it('refuses a folder that does not exist and ignores unknown ids', async () => {
    const a = await store.add(input('a'));
    await expect(store.moveConnections([a.id], { folder: 'Nope' })).rejects.toMatchObject({
      code: 'not-found',
    });
    let changes = 0;
    store.onDidChange(() => {
      changes += 1;
    });
    await store.moveConnections(['missing'], {});
    expect(changes).toBe(0);
  });

  it('sets and clears a color, and keeps both through edits and copies', async () => {
    const a = await store.add({ ...input('a'), color: 'red' });
    expect(a.color).toBe('red');
    await store.setColor(a.id, 'blue');
    expect(store.get(a.id)?.color).toBe('blue');
    const copy = await store.duplicate(a.id);
    expect(copy.color).toBe('blue');
    await store.setColor(a.id, undefined);
    expect(store.get(a.id)).not.toHaveProperty('color');
    await expect(store.setColor('missing', 'red')).rejects.toMatchObject({ code: 'not-found' });
  });

  it('takes the folder from the form, creating it, trimmed', async () => {
    const a = await store.add(input('a', '  New one '));
    expect(a.folder).toBe('New one');
    expect(store.folders()).toEqual(['New one']);
    const updated = await store.update(a.id, input('a', ''));
    expect(updated.folder).toBeUndefined();
    expect(store.folders()).toEqual(['New one']);
  });
});

describe('ConnectionStore nested folders (V13.8)', () => {
  let state: FakeMemento;
  let secrets: FakeSecretStorage;
  let store: ConnectionStore;
  const input = (name: string, folder?: string): ConnectionInput => ({
    name,
    driver: 'mysql',
    host: 'h',
    ...(folder === undefined ? {} : { folder }),
  });
  const where = () => store.list().map((config) => `${config.folder ?? '-'}:${config.name}`);
  const reopen = () => new ConnectionStore({ state, secrets, logger: new RecordingLogger() });

  beforeEach(() => {
    state = new FakeMemento();
    secrets = new FakeSecretStorage();
    store = reopen();
  });

  describe('creating', () => {
    it('makes a folder inside a folder, and the folders around it when they are missing', async () => {
      await store.createFolder('Work/Prod/EU');
      expect(store.folders()).toEqual(['Work', 'Work/Prod', 'Work/Prod/EU']);
    });

    it('does not make a folder twice, whatever way it was reached', async () => {
      await store.createFolder('Work/Prod');
      await expect(store.createFolder('Work/Prod')).rejects.toThrow('already exists');
      await expect(store.createFolder('Work')).rejects.toThrow('already exists');
      await store.createFolder('Work/Dev');
      expect(store.folders()).toEqual(['Work', 'Work/Prod', 'Work/Dev']);
    });

    it('trims every name of the path and refuses an empty or too long one', async () => {
      await store.createFolder(' Work / Prod ');
      expect(store.folders()).toEqual(['Work', 'Work/Prod']);
      await expect(store.createFolder('Work//Prod')).rejects.toThrow('name');
      await expect(store.createFolder('Work/')).rejects.toThrow('name');
      await expect(store.createFolder(`Work/${'x'.repeat(201)}`)).rejects.toThrow('name');
    });

    it('allows eight levels and refuses a ninth', async () => {
      const eight = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].join('/');
      await store.createFolder(eight);
      expect(store.folders()).toHaveLength(8);
      await expect(store.createFolder(`${eight}/i`)).rejects.toThrow('8 levels');
    });

    it('keeps a one-level folder exactly as it was', async () => {
      await store.createFolder('Prod');
      expect(store.folders()).toEqual(['Prod']);
      expect(await store.createFolder('Dev')).toBe('Dev');
    });
  });

  describe('connections in nested folders', () => {
    it('takes the folder path from the form, tidied, and lists the folders around it', async () => {
      const config = await store.add(input('a', ' Work / / Prod /'));
      expect(config.folder).toBe('Work/Prod');
      expect(store.folders()).toEqual(['Work', 'Work/Prod']);
    });

    it('refuses a path nested too deep', async () => {
      await expect(store.add(input('a', 'a/b/c/d/e/f/g/h/i'))).rejects.toThrow('levels');
    });

    it('treats a blank folder as none', async () => {
      const config = await store.add(input('a', '  /  '));
      expect(JSON.parse(JSON.stringify(config))).not.toHaveProperty('folder');
    });

    it('moves connections into a nested folder', async () => {
      await store.createFolder('Work/Prod');
      const a = await store.add(input('a'));
      await store.moveConnections([a.id], { folder: 'Work/Prod' });
      expect(where()).toEqual(['Work/Prod:a']);
      await expect(store.moveConnections([a.id], { folder: 'Work/Nope' })).rejects.toMatchObject({
        code: 'not-found',
      });
    });
  });

  describe('renaming', () => {
    it('renames a folder with the folders and connections inside it', async () => {
      await store.createFolder('Work/Prod');
      await store.add(input('a', 'Work'));
      await store.add(input('b', 'Work/Prod'));
      await store.add(input('c', 'Other'));
      expect(await store.renameFolder('Work', 'Job')).toBe('Job');
      expect(store.folders()).toEqual(['Job', 'Job/Prod', 'Other']);
      expect(where()).toEqual(['Job:a', 'Job/Prod:b', 'Other:c']);
    });

    it('renames a folder inside a folder without touching its neighbours', async () => {
      await store.createFolder('Work/Prod');
      await store.createFolder('Work/Dev');
      await store.renameFolder('Work/Prod', 'Work/Live');
      expect(store.folders()).toEqual(['Work', 'Work/Live', 'Work/Dev']);
    });

    it('moves a folder when the new path is somewhere else', async () => {
      await store.createFolder('A/X');
      await store.createFolder('B');
      await store.add(input('a', 'A/X'));
      await store.renameFolder('A/X', 'B/X');
      expect(store.folders()).toEqual(['A', 'B', 'B/X']);
      expect(where()).toEqual(['B/X:a']);
    });

    it('refuses a name that is taken, one that goes into itself and a missing folder', async () => {
      await store.createFolder('A/X');
      await store.createFolder('A/Y');
      await expect(store.renameFolder('A/X', 'A/Y')).rejects.toThrow('already exists');
      await expect(store.renameFolder('A', 'A/X/Z')).rejects.toThrow('into itself');
      await expect(store.renameFolder('A', 'A/B')).rejects.toThrow('into itself');
      await expect(store.renameFolder('Nope', 'N')).rejects.toMatchObject({ code: 'not-found' });
    });

    it('does not take a name that is only a prefix of another for a clash', async () => {
      await store.createFolder('Prod');
      await store.createFolder('Production');
      await store.add(input('a', 'Production'));
      await store.renameFolder('Prod', 'Live');
      expect(store.folders()).toEqual(['Live', 'Production']);
      expect(where()).toEqual(['Production:a']);
    });

    it('refuses a rename that would nest the contents too deep', async () => {
      await store.createFolder('a/b/c/d/e/f');
      await store.createFolder('x/y/z');
      await expect(store.renameFolder('a', 'x/y/z/a')).rejects.toThrow('levels');
      expect(store.folders()).toContain('a/b/c/d/e/f');
    });
  });

  describe('removing', () => {
    it('lifts what the folder held one level up, none is deleted', async () => {
      await store.createFolder('Work/Prod/EU');
      await store.add(input('a', 'Work/Prod'));
      await store.add(input('b', 'Work/Prod/EU'));
      await store.add(input('c', 'Work'));
      await store.removeFolder('Work/Prod');
      expect(store.folders()).toEqual(['Work', 'Work/EU']);
      expect(where()).toEqual(['Work:a', 'Work/EU:b', 'Work:c']);
    });

    it('lifts a top-level folder’s contents to the top level', async () => {
      await store.createFolder('Work/Prod');
      await store.add(input('a', 'Work'));
      await store.add(input('b', 'Work/Prod'));
      await store.removeFolder('Work');
      expect(store.folders()).toEqual(['Prod']);
      expect(where()).toEqual(['-:a', 'Prod:b']);
    });

    it('merges a lifted folder with a folder of the same name', async () => {
      await store.createFolder('A/Dev');
      await store.createFolder('Dev');
      await store.add(input('x', 'A/Dev'));
      await store.add(input('y', 'Dev'));
      await store.removeFolder('A');
      expect(store.folders()).toEqual(['Dev']);
      expect(where()).toEqual(['Dev:x', 'Dev:y']);
    });

    it('leaves a folder with a similar name alone', async () => {
      await store.createFolder('Prod');
      await store.createFolder('Prod2');
      await store.add(input('a', 'Prod2'));
      await store.removeFolder('Prod');
      expect(store.folders()).toEqual(['Prod2']);
      expect(where()).toEqual(['Prod2:a']);
    });
  });

  describe('moving', () => {
    beforeEach(async () => {
      for (const path of ['A', 'B', 'C', 'A/X', 'A/Y']) {
        await store.createFolder(path);
      }
    });

    it('moves a folder with its contents into another folder, last', async () => {
      await store.add(input('a', 'A/X'));
      await store.moveFolder('A', { parent: 'B' });
      expect(store.folders()).toEqual(['B', 'B/A', 'B/A/X', 'B/A/Y', 'C']);
      expect(where()).toEqual(['B/A/X:a']);
    });

    it('moves a folder to the top level', async () => {
      await store.moveFolder('A/X', {});
      expect(store.folders()).toEqual(['A', 'B', 'C', 'A/Y', 'X']);
    });

    it('puts a folder in front of a sibling in the destination', async () => {
      await store.moveFolder('C', { before: 'A' });
      expect(store.folders()).toEqual(['C', 'A', 'B', 'A/X', 'A/Y']);
      await store.moveFolder('B', { parent: 'A', before: 'A/X' });
      expect(store.folders()).toEqual(['C', 'A', 'A/B', 'A/X', 'A/Y']);
    });

    it('puts a folder after the last one inside the destination when no sibling is named', async () => {
      await store.moveFolder('C', { parent: 'A' });
      expect(store.folders()).toEqual(['A', 'B', 'A/X', 'A/Y', 'A/C']);
    });

    it('ignores a "before" that is not in the destination', async () => {
      await store.moveFolder('C', { parent: 'A', before: 'B' });
      expect(store.folders().at(-1)).toBe('A/C');
      await store.moveFolder('B', { before: 'missing' });
      expect(store.folders().at(-1)).toBe('B');
    });

    it('reorders inside the same parent', async () => {
      await store.moveFolder('A/Y', { parent: 'A', before: 'A/X' });
      expect(store.folders()).toEqual(['A', 'B', 'C', 'A/Y', 'A/X']);
    });

    it('does nothing when dropped in front of itself', async () => {
      await store.moveFolder('A', { before: 'A' });
      expect(store.folders()).toEqual(['A', 'B', 'C', 'A/X', 'A/Y']);
    });

    it('refuses a move into itself or into what the folder holds', async () => {
      await expect(store.moveFolder('A', { parent: 'A' })).rejects.toThrow('into itself');
      await expect(store.moveFolder('A', { parent: 'A/X' })).rejects.toThrow('into itself');
      expect(store.folders()).toEqual(['A', 'B', 'C', 'A/X', 'A/Y']);
    });

    it('allows a move into a folder whose name only begins like the folder', async () => {
      await store.createFolder('AB');
      await store.moveFolder('A', { parent: 'AB' });
      expect(store.folders()).toContain('AB/A/X');
    });

    it('refuses a name that is taken in the destination, and a missing folder', async () => {
      await store.createFolder('B/X');
      await expect(store.moveFolder('A/X', { parent: 'B' })).rejects.toThrow('already exists');
      await expect(store.moveFolder('Nope')).rejects.toMatchObject({ code: 'not-found' });
      await expect(store.moveFolder('A', { parent: 'Nope' })).rejects.toMatchObject({
        code: 'not-found',
      });
    });

    it('refuses a move that nests the contents too deep', async () => {
      await store.createFolder('p/q/r/s/t/u');
      await store.createFolder('A/X/1/2/3/4');
      await expect(store.moveFolder('A', { parent: 'p/q/r/s/t/u' })).rejects.toThrow('levels');
      expect(store.folders()).toContain('A/X/1/2/3/4');
    });

    it('keeps the order of the connections that are not inside', async () => {
      await store.add(input('first'));
      await store.add(input('inside', 'A/X'));
      await store.add(input('last', 'B'));
      await store.moveFolder('A', { parent: 'B' });
      expect(where()).toEqual(['-:first', 'B/A/X:inside', 'B:last']);
    });
  });

  describe('persistence and old data', () => {
    it('keeps nested folders over a restart', async () => {
      await store.createFolder('Work/Prod');
      await store.add(input('a', 'Work/Prod'));
      const reloaded = reopen();
      expect(reloaded.folders()).toEqual(['Work', 'Work/Prod']);
      expect(reloaded.list().map((config) => config.folder)).toEqual(['Work/Prod']);
    });

    it('reads state saved before nesting: one-level folders stay as they were', () => {
      state.data.set(CONNECTIONS_STATE_KEY, {
        version: 2,
        items: [{ id: '1', name: 'a', driver: 'mysql', host: 'h', folder: 'Prod' }],
        folders: ['Prod', 'Dev'],
      });
      const old = reopen();
      expect(old.folders()).toEqual(['Prod', 'Dev']);
      expect(old.get('1')?.folder).toBe('Prod');
    });

    it('adds the folders around a nested one that a saved list names alone', () => {
      state.data.set(CONNECTIONS_STATE_KEY, {
        version: 2,
        items: [{ id: '1', name: 'a', driver: 'mysql', host: 'h', folder: 'A/B/C' }],
        folders: ['Z', 'A/B/C'],
      });
      expect(reopen().folders()).toEqual(['Z', 'A', 'A/B', 'A/B/C']);
    });

    it('tidies stray separators in saved paths', () => {
      state.data.set(CONNECTIONS_STATE_KEY, {
        version: 2,
        items: [
          { id: '1', name: 'a', driver: 'mysql', host: 'h', folder: '/A//B/' },
          { id: '2', name: 'b', driver: 'mysql', host: 'h', folder: '/' },
        ],
        folders: ['/A//B/', '//'],
      });
      const tidy = reopen();
      expect(tidy.folders()).toEqual(['A', 'A/B']);
      expect(tidy.get('1')?.folder).toBe('A/B');
      expect(tidy.get('2')).not.toHaveProperty('folder');
    });

    it('tells the listeners about every change', async () => {
      let calls = 0;
      store.onDidChange(() => (calls += 1));
      await store.createFolder('A/B');
      await store.renameFolder('A/B', 'A/C');
      await store.moveFolder('A/C', {});
      await store.removeFolder('C');
      expect(calls).toBe(4);
    });
  });
});

describe('ConnectionStore production and read-only', () => {
  it('stores the flags only when they are set', async () => {
    const store = new ConnectionStore({
      state: new FakeMemento(),
      secrets: new FakeSecretStorage(),
      logger: new RecordingLogger(),
    });
    const guarded = await store.add({ ...mysqlInput, production: true, readOnly: true });
    expect(guarded).toMatchObject({ production: true, readOnly: true });
    const plain = await store.add({ ...mysqlInput, production: false, readOnly: false });
    expect(JSON.parse(JSON.stringify(plain))).not.toHaveProperty('production');
    expect(JSON.parse(JSON.stringify(plain))).not.toHaveProperty('readOnly');
  });
});

describe('ConnectionStore changes on the server (V13.33)', () => {
  const ssh = { id: 'main', host: 'b', user: 'u', auth: 'password' } as const;
  const remote = { name: 'r', driver: 'sqlite', file: '/srv/x.db', ssh } as const;

  function make() {
    return new ConnectionStore({
      state: new FakeMemento(),
      secrets: new FakeSecretStorage(),
      logger: new RecordingLogger(),
    });
  }

  it('keeps the switch for a SQLite file on a server', async () => {
    const stored = await make().add({ ...remote, remoteWrite: true }, undefined, {
      main: { password: 'pw' },
    });
    expect(stored.remoteWrite).toBe(true);
  });

  it('stores nothing when the switch is off', async () => {
    const stored = await make().add({ ...remote, remoteWrite: false }, undefined, {
      main: { password: 'pw' },
    });
    expect(JSON.parse(JSON.stringify(stored))).not.toHaveProperty('remoteWrite');
  });

  it('drops the switch where it means nothing', async () => {
    const store = make();
    const local = await store.add({
      name: 'l',
      driver: 'sqlite',
      file: '/a.db',
      remoteWrite: true,
    });
    expect(local.remoteWrite).toBeUndefined();
    const network = await store.add({ ...mysqlInput, remoteWrite: true });
    expect(network.remoteWrite).toBeUndefined();
  });

  it('drops it for a read-only connection, which nothing may change', async () => {
    const stored = await make().add({ ...remote, remoteWrite: true, readOnly: true }, undefined, {
      main: { password: 'pw' },
    });
    expect(stored.remoteWrite).toBeUndefined();
    expect(stored.readOnly).toBe(true);
  });
});

describe('ConnectionStore disabling (V13.1)', () => {
  function make() {
    const state = new FakeMemento();
    const secrets = new FakeSecretStorage();
    const logger = new RecordingLogger();
    const store = new ConnectionStore({ state, secrets, logger });
    return { state, secrets, logger, store };
  }

  it('switches a connection off and on, keeping everything else', async () => {
    const { store } = make();
    const config = await store.add({ ...mysqlInput, color: 'blue', folder: 'Work' }, 'pw');
    expect(config.disabled).toBeUndefined();
    await store.setDisabled(config.id, true);
    expect(store.get(config.id)).toEqual({ ...config, disabled: true });
    expect(await store.getPassword(config.id)).toBe('pw');
    await store.setDisabled(config.id, false);
    expect(store.get(config.id)).toEqual(config);
    expect(JSON.stringify(store.get(config.id))).not.toContain('disabled');
  });

  it('survives a restart', async () => {
    const { store, state, secrets, logger } = make();
    const config = await store.add(mysqlInput);
    await store.setDisabled(config.id, true);
    const reloaded = new ConnectionStore({ state, secrets, logger });
    expect(reloaded.get(config.id)?.disabled).toBe(true);
  });

  it('tells the listeners, but not when nothing changed', async () => {
    const { store } = make();
    const config = await store.add(mysqlInput);
    let calls = 0;
    store.onDidChange(() => (calls += 1));
    await store.setDisabled(config.id, false);
    expect(calls).toBe(0);
    await store.setDisabled(config.id, true);
    await store.setDisabled(config.id, true);
    expect(calls).toBe(1);
  });

  it('editing a disabled connection does not switch it back on', async () => {
    const { store } = make();
    const config = await store.add(mysqlInput);
    await store.setDisabled(config.id, true);
    const edited = await store.update(config.id, { ...mysqlInput, name: 'Renamed' });
    expect(edited).toMatchObject({ name: 'Renamed', disabled: true });
    expect(store.get(config.id)?.disabled).toBe(true);
  });

  it('a form cannot set the flag from outside', async () => {
    const { store } = make();
    const config = await store.add({ ...mysqlInput, disabled: true } as ConnectionInput);
    expect(config.disabled).toBeUndefined();
  });

  it('refuses a connection that does not exist', async () => {
    const { store } = make();
    await expect(store.setDisabled('nope', true)).rejects.toMatchObject({ code: 'not-found' });
  });

  it('refuses a project connection: its file is shared', async () => {
    const files = new Map<string, string>();
    const folder: ProjectFolder = { key: 'file:///shop', name: 'shop', root: '/shop' };
    files.set(
      folder.key,
      JSON.stringify({ connections: [{ id: 'dev', name: 'Dev', driver: 'postgres', host: 'db' }] }),
    );
    const logger = new RecordingLogger();
    const projects = new ProjectConnections({
      files: {
        read: (f) => Promise.resolve(files.get(f.key)),
        write: (f, text) => Promise.resolve(void files.set(f.key, text)),
      },
      logger,
    });
    await projects.load([folder], true);
    const store = new ConnectionStore({
      state: new FakeMemento(),
      secrets: new FakeSecretStorage(),
      logger,
      projects,
    });
    const id = projectConnectionId(folder.key, 'dev');
    await expect(store.setDisabled(id, true)).rejects.toBeInstanceOf(DbError);
    await expect(store.setDisabled(id, true)).rejects.toMatchObject({ code: 'unsupported' });
    expect(files.get(folder.key)).not.toContain('disabled');
  });
});

describe('ConnectionStore project connections', () => {
  const SHOP: ProjectFolder = { key: 'file:///shop', name: 'shop', root: '/shop' };

  class MemoryFiles implements ProjectFiles {
    readonly texts = new Map<string, string>();

    read(folder: ProjectFolder): Promise<string | undefined> {
      return Promise.resolve(this.texts.get(folder.key));
    }

    write(folder: ProjectFolder, text: string): Promise<void> {
      this.texts.set(folder.key, text);
      return Promise.resolve();
    }
  }

  async function setup(text?: string) {
    const files = new MemoryFiles();
    if (text !== undefined) {
      files.texts.set(SHOP.key, text);
    }
    const logger = new RecordingLogger();
    const projects = new ProjectConnections({ files, logger });
    await projects.load([SHOP], true);
    const secrets = new FakeSecretStorage();
    const state = new FakeMemento();
    const store = new ConnectionStore({ state, secrets, logger, projects });
    return { files, projects, secrets, state, store };
  }

  const shared = JSON.stringify({
    connections: [
      {
        id: 'dev',
        name: 'Dev',
        driver: 'postgres',
        host: 'db',
        ssh: { id: 'b', host: 'bastion', user: 'u', auth: 'password' },
      },
    ],
  });
  const devId = projectConnectionId(SHOP.key, 'dev');

  it('lists the user connections first, then the project ones, and finds both', async () => {
    const { store } = await setup(shared);
    const own = await store.add(mysqlInput);
    expect(store.list().map((config) => config.id)).toEqual([own.id, devId]);
    expect(store.get(devId)?.name).toBe('Dev');
    expect(store.projectOf(devId)).toEqual(SHOP);
    expect(store.projectOf(own.id)).toBeUndefined();
    expect(store.projectFolders()).toEqual([SHOP]);
  });

  it('never writes project connections into the user state', async () => {
    const { state, store } = await setup(shared);
    await store.add(mysqlInput);
    expect(JSON.stringify(state.data.get(CONNECTIONS_STATE_KEY))).not.toContain('Dev');
  });

  it('adds a new connection to the project file, its password to the secrets only', async () => {
    const { files, secrets, store } = await setup();
    const added = await store.add(mysqlInput, 'hunter2', {}, { project: SHOP.key });
    expect(store.projectOf(added.id)).toEqual(SHOP);
    expect(files.texts.get(SHOP.key)).toContain('"local-mysql"');
    expect(files.texts.get(SHOP.key)).not.toContain('hunter2');
    expect(secrets.data.get(passwordSecretKey(added.id))).toBe('hunter2');
  });

  it('updates a project connection in its file and keeps or replaces its secrets', async () => {
    const { files, secrets, store } = await setup(shared);
    await secrets.store(sshSecretKey(devId, 'b', 'password'), 'ssh-pw');
    const updated = await store.update(
      devId,
      { name: 'Dev', driver: 'postgres', host: 'db2', ssh: store.get(devId)?.ssh },
      { kind: 'set', value: 'db-pw' },
    );
    expect(updated.host).toBe('db2');
    expect(files.texts.get(SHOP.key)).toContain('db2');
    expect(await store.getPassword(devId)).toBe('db-pw');
    expect(secrets.data.get(sshSecretKey(devId, 'b', 'password'))).toBe('ssh-pw');
  });

  it('removes a project connection from its file together with its secrets', async () => {
    const { files, secrets, store } = await setup(shared);
    await secrets.store(passwordSecretKey(devId), 'pw');
    await secrets.store(sshSecretKey(devId, 'b', 'password'), 'ssh-pw');
    await store.remove(devId);
    expect(store.get(devId)).toBeUndefined();
    expect(JSON.parse(files.texts.get(SHOP.key) ?? '{}')).toMatchObject({ connections: [] });
    expect(secrets.data.size).toBe(0);
  });

  it('sets and clears the color of a project connection in the file', async () => {
    const { files, store } = await setup(shared);
    await store.setColor(devId, 'red');
    expect(store.get(devId)?.color).toBe('red');
    await store.setColor(devId, undefined);
    expect(store.get(devId)).not.toHaveProperty('color');
    expect(files.texts.get(SHOP.key)).not.toContain('color');
  });

  it('duplicates a project connection into the user list, with its secrets', async () => {
    const { secrets, store } = await setup(shared);
    await secrets.store(passwordSecretKey(devId), 'pw');
    const copy = await store.duplicate(devId);
    expect(store.projectOf(copy.id)).toBeUndefined();
    expect(copy.name).toBe('Dev (copy)');
    expect(await store.getPassword(copy.id)).toBe('pw');
  });

  it('moves a user connection into the project with its secrets, dropping its folder', async () => {
    const { files, secrets, store } = await setup();
    await store.createFolder('Work');
    const own = await store.add(
      {
        ...mysqlInput,
        folder: 'Work',
        ssh: { id: 'h', host: 'b', user: 'u', auth: 'key', keyFile: '/k' },
      },
      'pw',
      { h: { passphrase: 'phrase' } },
    );
    const moved = await store.moveToProject(own.id, SHOP.key);
    expect(store.get(own.id)).toBeUndefined();
    expect(store.projectOf(moved.id)).toEqual(SHOP);
    expect(moved).not.toHaveProperty('folder');
    expect(await store.getPassword(moved.id)).toBe('pw');
    expect(secrets.data.get(sshSecretKey(moved.id, 'h', 'passphrase'))).toBe('phrase');
    expect(secrets.data.has(passwordSecretKey(own.id))).toBe(false);
    expect(files.texts.get(SHOP.key)).not.toContain('pw"');
  });

  it('moves a project connection to the user list with its secrets', async () => {
    const { files, secrets, store } = await setup(shared);
    await secrets.store(passwordSecretKey(devId), 'pw');
    const moved = await store.moveToUser(devId);
    expect(store.projectOf(moved.id)).toBeUndefined();
    expect(store.get(devId)).toBeUndefined();
    expect(await store.getPassword(moved.id)).toBe('pw');
    expect(secrets.data.has(passwordSecretKey(devId))).toBe(false);
    expect(JSON.parse(files.texts.get(SHOP.key) ?? '{}')).toMatchObject({ connections: [] });
  });

  it('refuses to move the wrong kind of connection', async () => {
    const { store } = await setup(shared);
    const own = await store.add(mysqlInput);
    await expect(store.moveToProject(devId, SHOP.key)).rejects.toMatchObject({ code: 'not-found' });
    await expect(store.moveToUser(own.id)).rejects.toMatchObject({ code: 'not-found' });
  });

  it('tells listeners when the project file changes', async () => {
    const { files, projects, store } = await setup(shared);
    let calls = 0;
    store.onDidChange(() => {
      calls++;
    });
    files.texts.set(SHOP.key, JSON.stringify({ connections: [] }));
    await projects.reload(SHOP.key);
    expect(calls).toBe(1);
    expect(store.list()).toEqual([]);
  });

  it('works without project support: adding to a project is refused', async () => {
    const store = new ConnectionStore({
      state: new FakeMemento(),
      secrets: new FakeSecretStorage(),
      logger: new RecordingLogger(),
    });
    expect(store.projectFolders()).toEqual([]);
    await expect(store.add(mysqlInput, undefined, {}, { project: SHOP.key })).rejects.toMatchObject(
      { code: 'unsupported' },
    );
  });
});

describe('ConnectionStore session options (V4.9)', () => {
  const make = () =>
    new ConnectionStore({
      state: new FakeMemento(),
      secrets: new FakeSecretStorage(),
      logger: new RecordingLogger(),
    });

  it('keeps the options the driver honours, trimmed', async () => {
    const config = await make().add({
      ...mysqlInput,
      options: {
        connectTimeout: 5,
        queryTimeout: 0,
        keepAlive: 30,
        timeZone: ' UTC ',
        charset: ' latin1 ',
        initSql: '  SET a = 1;  ',
      },
    });
    expect(config.options).toEqual({
      connectTimeout: 5,
      queryTimeout: 0,
      keepAlive: 30,
      timeZone: 'UTC',
      charset: 'latin1',
      initSql: 'SET a = 1;',
    });
  });

  it('drops empty options, a keep-alive of 0, and what the driver does not use', async () => {
    const store = make();
    expect(
      (await store.add({ ...mysqlInput, options: { keepAlive: 0, timeZone: ' ', initSql: '' } }))
        .options,
    ).toBeUndefined();
    const lite = await store.add({
      name: 'Lite',
      driver: 'sqlite',
      file: '/a.db',
      options: {
        connectTimeout: 5,
        keepAlive: 30,
        timeZone: 'UTC',
        charset: 'x',
        initSql: 'PRAGMA foreign_keys = ON',
      },
    });
    expect(lite.options).toEqual({ initSql: 'PRAGMA foreign_keys = ON' });
    const pg = await store.add({
      name: 'Pg',
      driver: 'postgres',
      host: 'h',
      options: { charset: 'latin1', timeZone: 'UTC' },
    });
    expect(pg.options).toEqual({ timeZone: 'UTC' });
  });

  it('keeps the session timeout of a ZooKeeper connection and no other (V13.27)', async () => {
    const store = make();
    const zk = await store.add({
      name: 'Zk',
      driver: 'zookeeper',
      host: 'h',
      options: { sessionTimeout: 20 },
    });
    expect(zk.options).toEqual({ sessionTimeout: 20 });
    const etcd = await store.add({
      name: 'Etcd',
      driver: 'etcd',
      host: 'h',
      options: { sessionTimeout: 20 },
    });
    expect(etcd.options).toBeUndefined();
    await expect(
      make().add({ name: 'Zk', driver: 'zookeeper', host: 'h', options: { sessionTimeout: 1 } }),
    ).rejects.toThrow('session-timeout-invalid');
  });

  it('refuses options that are out of range', async () => {
    await expect(make().add({ ...mysqlInput, options: { connectTimeout: 0 } })).rejects.toThrow(
      'connect-timeout-invalid',
    );
  });
});

describe('ConnectionStore visibility filter (V4.10)', () => {
  const make = () =>
    new ConnectionStore({
      state: new FakeMemento(),
      secrets: new FakeSecretStorage(),
      logger: new RecordingLogger(),
    });

  it('keeps trimmed patterns without blanks or repeats, and only the lists the driver has', async () => {
    const store = make();
    const pg = await store.add({
      name: 'Pg',
      driver: 'postgres',
      host: 'h',
      filter: { databases: [' app_* ', 'app_*', ''], schemas: ['public'] },
    });
    expect(pg.filter).toEqual({ databases: ['app_*'], schemas: ['public'] });
    const my = await store.add({ ...mysqlInput, filter: { schemas: ['public'] } });
    expect(my.filter).toBeUndefined();
  });

  it('sets and clears the filter, keeping the rest of the connection and its password', async () => {
    const store = make();
    const config = await store.add(mysqlInput, 'pw');
    await store.setFilter(config.id, { databases: ['shop'] });
    expect(store.get(config.id)).toMatchObject({ ...mysqlInput, filter: { databases: ['shop'] } });
    await store.setFilter(config.id, undefined);
    expect(store.get(config.id)?.filter).toBeUndefined();
    expect(await store.getPassword(config.id)).toBe('pw');
    await expect(store.setFilter('nope', undefined)).rejects.toMatchObject({ code: 'not-found' });
  });
});

describe('ConnectionStore Redis (V7.1)', () => {
  const sentinelInput: ConnectionInput = {
    name: 'Cache',
    driver: 'redis',
    host: ' s1 ',
    redis: {
      mode: 'sentinel',
      masterName: ' mymaster ',
      nodes: [{ host: ' s2 ', port: 26_380 }, { host: '  ' }],
      sentinelUser: ' ',
    },
  };

  function setup() {
    const state = new FakeMemento();
    const secrets = new FakeSecretStorage();
    const logger = new RecordingLogger();
    return { state, secrets, store: new ConnectionStore({ state, secrets, logger }) };
  }

  it('stores the Sentinel settings trimmed, and their password only in secrets', async () => {
    const { state, secrets, store } = setup();
    const added = await store.add(sentinelInput, 'pw', {}, { sentinelPassword: 'spw' });
    expect(added.redis).toEqual({
      mode: 'sentinel',
      masterName: 'mymaster',
      nodes: [{ host: 's2', port: 26_380 }],
    });
    expect(added.host).toBe('s1');
    expect(await store.getSentinelPassword(added.id)).toBe('spw');
    expect(secrets.data.get(sentinelSecretKey(added.id))).toBe('spw');
    expect(JSON.stringify(state.data.get(CONNECTIONS_STATE_KEY))).not.toContain('spw');
  });

  it('keeps no Redis settings for one server, nor for another driver', async () => {
    const { store } = setup();
    const single = await store.add({
      name: 'R',
      driver: 'redis',
      host: 'h',
      redis: { mode: 'standalone' },
    });
    expect(single.redis).toBeUndefined();
    const sql = await store.add({ ...mysqlInput, redis: { mode: 'cluster' } });
    expect(sql.redis).toBeUndefined();
  });

  it('drops the master name and Sentinel user of a cluster', async () => {
    const { store } = setup();
    const added = await store.add({
      name: 'C',
      driver: 'redis',
      host: 'n1',
      redis: { mode: 'cluster', masterName: 'm', sentinelUser: 'u' },
    });
    expect(added.redis).toEqual({ mode: 'cluster' });
  });

  it('ignores a Sentinel password for a connection that does not use Sentinels', async () => {
    const { secrets, store } = setup();
    const added = await store.add(
      { name: 'R', driver: 'redis', host: 'h' },
      undefined,
      {},
      {
        sentinelPassword: 'spw',
      },
    );
    expect(secrets.data.has(sentinelSecretKey(added.id))).toBe(false);
  });

  it('refuses invalid Redis settings', async () => {
    const { store } = setup();
    await expect(
      store.add({ name: 'R', driver: 'redis', host: 'h', redis: { mode: 'sentinel' } }),
    ).rejects.toMatchObject({
      code: 'unsupported',
      message: expect.stringContaining('redis-master-empty') as unknown,
    });
    await expect(
      store.add({ name: 'R', driver: 'redis', host: 'h', database: 'x' }),
    ).rejects.toMatchObject({
      message: expect.stringContaining('redis-database-invalid') as unknown,
    });
  });

  it('keeps, replaces and clears the Sentinel password on update', async () => {
    const { store } = setup();
    const added = await store.add(sentinelInput, undefined, {}, { sentinelPassword: 'one' });
    await store.update(added.id, sentinelInput);
    expect(await store.getSentinelPassword(added.id)).toBe('one');
    await store.update(
      added.id,
      sentinelInput,
      { kind: 'keep' },
      {},
      { kind: 'set', value: 'two' },
    );
    expect(await store.getSentinelPassword(added.id)).toBe('two');
    await store.update(added.id, sentinelInput, { kind: 'keep' }, {}, { kind: 'clear' });
    expect(await store.getSentinelPassword(added.id)).toBeUndefined();
  });

  it('erases the Sentinel password when the connection stops using Sentinels', async () => {
    const { store } = setup();
    const added = await store.add(sentinelInput, undefined, {}, { sentinelPassword: 'one' });
    await store.update(
      added.id,
      { name: 'Cache', driver: 'redis', host: 'n1', redis: { mode: 'cluster' } },
      { kind: 'keep' },
      {},
      { kind: 'set', value: 'ignored' },
    );
    expect(await store.getSentinelPassword(added.id)).toBeUndefined();
  });

  it('copies the Sentinel password with a duplicate and deletes it with the connection', async () => {
    const { secrets, store } = setup();
    const added = await store.add(sentinelInput, undefined, {}, { sentinelPassword: 'spw' });
    const copy = await store.duplicate(added.id);
    expect(await store.getSentinelPassword(copy.id)).toBe('spw');
    await store.remove(added.id);
    expect(secrets.data.has(sentinelSecretKey(added.id))).toBe(false);
    expect(await store.getSentinelPassword(copy.id)).toBe('spw');
  });
});

describe('ConnectionStore MongoDB (V7.5)', () => {
  function setup() {
    const state = new FakeMemento();
    const secrets = new FakeSecretStorage();
    return { store: new ConnectionStore({ state, secrets, logger: new RecordingLogger() }) };
  }

  it('stores replica set settings trimmed, without blank members', async () => {
    const { store } = setup();
    const added = await store.add({
      name: 'Shop',
      driver: 'mongodb',
      host: 'db1',
      mongo: {
        mode: 'replicaSet',
        replicaSet: ' rs0 ',
        nodes: [{ host: ' db2 ', port: 27_018 }, { host: ' ' }],
        authSource: ' admin ',
        authMechanism: 'SCRAM-SHA-256',
      },
    });
    expect(added.mongo).toEqual({
      mode: 'replicaSet',
      replicaSet: 'rs0',
      nodes: [{ host: 'db2', port: 27_018 }],
      authSource: 'admin',
      authMechanism: 'SCRAM-SHA-256',
    });
  });

  it('keeps no settings for a plain direct connection, and drops what other modes do not use', async () => {
    const { store } = setup();
    const plain = await store.add({
      name: 'A',
      driver: 'mongodb',
      host: 'h',
      mongo: { mode: 'direct', authSource: ' ', nodes: [{ host: 'x' }], replicaSet: 'rs0' },
    });
    expect(plain.mongo).toBeUndefined();
    const srv = await store.add({
      name: 'B',
      driver: 'mongodb',
      host: 'cluster0.x.net',
      mongo: { mode: 'srv', replicaSet: 'rs0' },
    });
    expect(srv.mongo).toEqual({ mode: 'srv' });
  });

  it('drops MongoDB settings from other drivers', async () => {
    const { store } = setup();
    const sql = await store.add({
      name: 'C',
      driver: 'mysql',
      host: 'h',
      mongo: { mode: 'srv' },
    });
    expect(sql.mongo).toBeUndefined();
  });

  it('refuses settings with problems', async () => {
    const { store } = setup();
    await expect(
      store.add({ name: 'D', driver: 'mongodb', host: 'h', port: 1, mongo: { mode: 'srv' } }),
    ).rejects.toThrow();
  });
});

describe('ConnectionStore Elasticsearch (V7.8)', () => {
  function store() {
    return new ConnectionStore({
      state: new FakeMemento(),
      secrets: new FakeSecretStorage(),
      logger: new RecordingLogger(),
    });
  }

  it('keeps an API key sign-in and a trimmed path, and drops the defaults', async () => {
    const one = store();
    const key = await one.add(
      {
        name: 'K',
        driver: 'elasticsearch',
        host: 'h',
        elastic: { auth: 'apiKey', pathPrefix: ' /es/ ' },
      },
      'key',
    );
    expect(key.elastic).toEqual({ auth: 'apiKey', pathPrefix: '/es' });
    const plain = await one.add({
      name: 'P',
      driver: 'elasticsearch',
      host: 'h',
      elastic: { auth: 'basic', pathPrefix: '' },
    });
    expect(plain.elastic).toBeUndefined();
    const sql = await one.add({
      name: 'S',
      driver: 'mysql',
      host: 'h',
      elastic: { auth: 'apiKey' },
    });
    expect(sql.elastic).toBeUndefined();
  });

  it('keeps a Kafka schema registry, trimmed, even with no sign-in, and drops the defaults (V13.34)', async () => {
    const one = store();
    const withRegistry = await one.add({
      name: 'R',
      driver: 'kafka',
      host: 'b:9092',
      kafka: { sasl: 'none', registry: ' http://r:8081 ' },
    });
    expect(withRegistry.kafka).toEqual({ sasl: 'none', registry: 'http://r:8081' });
    const both = await one.add({
      name: 'B',
      driver: 'kafka',
      host: 'b:9092',
      kafka: { sasl: 'plain', registry: 'https://r' },
    });
    expect(both.kafka).toEqual({ sasl: 'plain', registry: 'https://r' });
    const nothing = await one.add({
      name: 'N',
      driver: 'kafka',
      host: 'b:9092',
      kafka: { sasl: 'none', registry: '  ' },
    });
    expect(nothing.kafka).toBeUndefined();
    const other = await one.add({
      name: 'O',
      driver: 'mysql',
      host: 'h',
      kafka: { sasl: 'none', registry: 'http://r' },
    });
    expect(other.kafka).toBeUndefined();
  });
});

describe('ConnectionStore: the registry sign-in of a Kafka connection (V13.41)', () => {
  function setup(): { secrets: FakeSecretStorage; store: ConnectionStore } {
    const secrets = new FakeSecretStorage();
    const store = new ConnectionStore({
      state: new FakeMemento(),
      secrets,
      logger: new RecordingLogger(),
    });
    return { secrets, store };
  }
  const kafka = (extra: object, registry = 'https://r'): ConnectionInput => ({
    name: 'K',
    driver: 'kafka',
    host: 'b:9092',
    kafka: { sasl: 'plain', registry, ...extra } as never,
  });
  const basic = kafka({ registryAuth: 'basic', registryUser: ' reg ' });
  const bearer = kafka({ registryAuth: 'bearer' });

  it('keeps the settings of a sign-in of its own, trimmed, and the default of the connection out', async () => {
    const { store } = setup();
    expect((await store.add(basic)).kafka).toEqual({
      sasl: 'plain',
      registry: 'https://r',
      registryAuth: 'basic',
      registryUser: 'reg',
    });
    expect((await store.add(bearer)).kafka).toEqual({
      sasl: 'plain',
      registry: 'https://r',
      registryAuth: 'bearer',
    });
    expect(
      (await store.add(kafka({ registryAuth: 'connection', registryUser: 'x' }))).kafka,
    ).toEqual({ sasl: 'plain', registry: 'https://r' });
  });

  it('forgets a sign-in of its own when there is no registry, and a user that is not Basic', async () => {
    const { store } = setup();
    expect((await store.add(kafka({ registryAuth: 'bearer' }, ''))).kafka).toEqual({
      sasl: 'plain',
    });
    expect((await store.add(kafka({ registryAuth: 'bearer', registryUser: 'u' }))).kafka).toEqual({
      sasl: 'plain',
      registry: 'https://r',
      registryAuth: 'bearer',
    });
  });

  it('keeps the password or token only in secrets', async () => {
    const { secrets, store } = setup();
    const added = await store.add(basic, undefined, {}, { registrySecret: 'p4ss' });
    expect(await store.getRegistrySecret(added.id)).toBe('p4ss');
    expect(secrets.data.get(registrySecretKey(added.id))).toBe('p4ss');
    expect(JSON.stringify(added)).not.toContain('p4ss');
    const token = await store.add(bearer, undefined, {}, { registrySecret: 'tok' });
    expect(await store.getRegistrySecret(token.id)).toBe('tok');
  });

  it('ignores a secret for a registry that follows the connection or a connection of another family', async () => {
    const { secrets, store } = setup();
    const follows = await store.add(kafka({}), undefined, {}, { registrySecret: 'x' });
    expect(secrets.data.has(registrySecretKey(follows.id))).toBe(false);
    const none = await store.add(
      kafka({ registryAuth: 'bearer' }, ''),
      undefined,
      {},
      {
        registrySecret: 'x',
      },
    );
    expect(secrets.data.has(registrySecretKey(none.id))).toBe(false);
    const sql = await store.add(
      { name: 'S', driver: 'mysql', host: 'h' },
      undefined,
      {},
      { registrySecret: 'x' },
    );
    expect(secrets.data.has(registrySecretKey(sql.id))).toBe(false);
  });

  it('does not store an empty secret', async () => {
    const { secrets, store } = setup();
    const added = await store.add(basic, undefined, {}, { registrySecret: '' });
    expect(secrets.data.has(registrySecretKey(added.id))).toBe(false);
  });

  it('keeps, replaces and clears the secret on update', async () => {
    const { store } = setup();
    const added = await store.add(basic, undefined, {}, { registrySecret: 'one' });
    await store.update(added.id, basic);
    expect(await store.getRegistrySecret(added.id)).toBe('one');
    await store.update(
      added.id,
      basic,
      { kind: 'keep' },
      {},
      { kind: 'keep' },
      { kind: 'keep' },
      {
        kind: 'set',
        value: 'two',
      },
    );
    expect(await store.getRegistrySecret(added.id)).toBe('two');
    await store.update(
      added.id,
      basic,
      { kind: 'keep' },
      {},
      { kind: 'keep' },
      { kind: 'keep' },
      {
        kind: 'clear',
      },
    );
    expect(await store.getRegistrySecret(added.id)).toBeUndefined();
  });

  it('erases the secret when the registry goes back to the connection login, or is removed', async () => {
    const { store } = setup();
    const added = await store.add(basic, undefined, {}, { registrySecret: 'one' });
    await store.update(
      added.id,
      kafka({}),
      { kind: 'keep' },
      {},
      { kind: 'keep' },
      { kind: 'keep' },
      {
        kind: 'set',
        value: 'ignored',
      },
    );
    expect(await store.getRegistrySecret(added.id)).toBeUndefined();
    const other = await store.add(bearer, undefined, {}, { registrySecret: 'tok' });
    await store.update(other.id, kafka({ registryAuth: 'bearer' }, ''));
    expect(await store.getRegistrySecret(other.id)).toBeUndefined();
  });

  it('copies the secret with a duplicate and deletes it with the connection', async () => {
    const { secrets, store } = setup();
    const added = await store.add(basic, undefined, {}, { registrySecret: 'p4ss' });
    const copy = await store.duplicate(added.id);
    expect(await store.getRegistrySecret(copy.id)).toBe('p4ss');
    await store.remove(added.id);
    expect(secrets.data.has(registrySecretKey(added.id))).toBe(false);
    expect(await store.getRegistrySecret(copy.id)).toBe('p4ss');
  });
});

describe('ConnectionStore: sockets and proxies (V10.2.5)', () => {
  let state: FakeMemento;
  let secrets: FakeSecretStorage;
  let store: ConnectionStore;

  beforeEach(() => {
    state = new FakeMemento();
    secrets = new FakeSecretStorage();
    store = new ConnectionStore({ state, secrets, logger: new RecordingLogger() });
  });

  const proxied: ConnectionInput = {
    ...mysqlInput,
    proxy: { kind: 'socks5', host: ' proxy.corp ', user: ' me ' },
  };

  it('keeps a trimmed socket and drops it where the driver has none', async () => {
    const mysql = await store.add({ ...mysqlInput, host: undefined, socket: ' /run/my.sock ' });
    expect(mysql.socket).toBe('/run/my.sock');
    const mssql = await store.add({
      name: 'ms',
      driver: 'mssql',
      host: 'h',
      socket: '/run/x.sock',
    });
    expect(mssql.socket).toBeUndefined();
    const sqlite = await store.add({ name: 'f', driver: 'sqlite', file: '/a.db', socket: '/s' });
    expect(sqlite.socket).toBeUndefined();
  });

  it('refuses a socket with a proxy', async () => {
    await expect(store.add({ ...proxied, socket: '/run/my.sock' })).rejects.toMatchObject({
      message: expect.stringContaining('socket-with-tunnel') as unknown,
    });
  });

  it('keeps the proxy trimmed and its password in the secrets', async () => {
    const config = await store.add(proxied, 'db-pw', {}, { proxyPassword: 'proxy-pw' });
    expect(config.proxy).toEqual({ kind: 'socks5', host: 'proxy.corp', user: 'me' });
    expect(await store.getProxyPassword(config.id)).toBe('proxy-pw');
    expect(JSON.stringify(state.data.get(CONNECTIONS_STATE_KEY))).not.toContain('proxy-pw');
    expect(secrets.data.get(proxySecretKey(config.id))).toBe('proxy-pw');
  });

  it('changes, keeps and clears the proxy password, and drops it with the proxy', async () => {
    const config = await store.add(proxied, undefined, {}, { proxyPassword: 'one' });
    await store.update(
      config.id,
      proxied,
      { kind: 'keep' },
      {},
      { kind: 'keep' },
      { kind: 'set', value: 'two' },
    );
    expect(await store.getProxyPassword(config.id)).toBe('two');
    await store.update(config.id, proxied);
    expect(await store.getProxyPassword(config.id)).toBe('two');
    await store.update(
      config.id,
      proxied,
      { kind: 'keep' },
      {},
      { kind: 'keep' },
      { kind: 'clear' },
    );
    expect(await store.getProxyPassword(config.id)).toBeUndefined();
    await store.update(
      config.id,
      proxied,
      { kind: 'keep' },
      {},
      { kind: 'keep' },
      { kind: 'set', value: 'three' },
    );
    await store.update(config.id, mysqlInput);
    expect(await store.getProxyPassword(config.id)).toBeUndefined();
  });

  it('copies the proxy password with a duplicate and deletes it with the connection', async () => {
    const config = await store.add(proxied, undefined, {}, { proxyPassword: 'pw' });
    const copy = await store.duplicate(config.id);
    expect(await store.getProxyPassword(copy.id)).toBe('pw');
    await store.remove(config.id);
    expect(await store.getProxyPassword(config.id)).toBeUndefined();
    expect(await store.getProxyPassword(copy.id)).toBe('pw');
  });

  it('reloads a list that changed underneath, as Settings Sync does, and says so', async () => {
    await store.add(mysqlInput);
    let changes = 0;
    store.onDidChange(() => {
      changes++;
    });
    expect(store.reload()).toBe(false);
    expect(changes).toBe(0);
    const other = new ConnectionStore({ state, secrets, logger: new RecordingLogger() });
    await other.add({ ...mysqlInput, name: 'From the other machine' });
    expect(store.list()).toHaveLength(1);
    expect(store.reload()).toBe(true);
    expect(store.list().map((config) => config.name)).toEqual([
      'Local MySQL',
      'From the other machine',
    ]);
    expect(changes).toBe(1);
  });

  describe('plugin connections (V12.7)', () => {
    const plugin: ConnectionInput = {
      name: 'DuckDB',
      driver: 'plugin',
      plugin: 'acme.duckdb',
      host: ' h ',
      port: 4000,
      user: 'u',
      database: 'd',
      file: ' /data/x.duckdb ',
    };

    it('keeps the driver id and the fields the driver asked for, trimmed', async () => {
      const config = await store.add(plugin, 'secret');
      expect(config).toMatchObject({
        driver: 'plugin',
        plugin: 'acme.duckdb',
        host: 'h',
        port: 4000,
        user: 'u',
        database: 'd',
        file: '/data/x.duckdb',
      });
      expect(await store.getPassword(config.id)).toBe('secret');
    });

    it('survives a reload from storage', async () => {
      const config = await store.add(plugin);
      const other = new ConnectionStore({
        state,
        secrets,
        logger: new RecordingLogger(),
      });
      expect(other.get(config.id)).toMatchObject({ driver: 'plugin', plugin: 'acme.duckdb' });
    });

    it('does not store a plugin id on a built-in connection', async () => {
      const config = await store.add({ ...mysqlInput, plugin: 'acme.duckdb' });
      expect(config.plugin).toBeUndefined();
    });

    it('does not keep a file on a network connection', async () => {
      const config = await store.add({ ...mysqlInput, file: '/x' });
      expect(config.file).toBeUndefined();
    });

    it('refuses a plugin connection without a valid driver id', async () => {
      await expect(store.add({ name: 'x', driver: 'plugin' })).rejects.toThrow('plugin-invalid');
      await expect(store.add({ name: 'x', driver: 'plugin', plugin: 'Bad Id' })).rejects.toThrow(
        'plugin-invalid',
      );
    });

    it('needs no host: the driver says what it needs when it connects', async () => {
      const config = await store.add({ name: 'x', driver: 'plugin', plugin: 'acme.x' });
      expect(config.host).toBeUndefined();
    });

    it('updates the fields and keeps the password unless told otherwise', async () => {
      const config = await store.add(plugin, 'secret');
      const { id: _id, ...input } = config;
      const updated = await store.update(config.id, { ...input, host: 'other' });
      expect(updated).toMatchObject({ plugin: 'acme.duckdb', host: 'other' });
      expect(await store.getPassword(config.id)).toBe('secret');
    });
  });

  describe('SQLite file on a server (V12.8)', () => {
    const ssh = { id: 'main', host: 'bastion', user: 'deploy', auth: 'password' } as const;

    it('keeps the SSH server of a SQLite file, and its secrets', async () => {
      const config = await store.add(
        { name: 'R', driver: 'sqlite', file: ' /srv/app/data.db ', ssh },
        undefined,
        { main: { password: 'pw' } },
      );
      expect(config).toMatchObject({ file: '/srv/app/data.db', ssh: { host: 'bastion' } });
      expect(await store.getSshSecrets(config.id)).toEqual({ main: { password: 'pw' } });
    });

    it('still drops what a file cannot use: proxy and TLS', async () => {
      const config = await store.add({
        name: 'R',
        driver: 'sqlite',
        file: '/f.db',
        ssh,
        proxy: { kind: 'socks5', host: 'p', port: 1080 },
        ssl: { mode: 'require' },
      });
      expect(config.ssh).toBeDefined();
      expect(config.proxy).toBeUndefined();
      expect(config.ssl).toBeUndefined();
    });

    it('refuses an SSH server that is not whole', async () => {
      await expect(
        store.add({ name: 'R', driver: 'sqlite', file: '/f.db', ssh: { ...ssh, host: '' } }),
      ).rejects.toThrow('ssh-host-empty');
    });

    it('can turn the SSH server off again', async () => {
      const config = await store.add({ name: 'R', driver: 'sqlite', file: '/f.db', ssh });
      const { id: _id, ssh: _ssh, ...input } = config;
      const local = await store.update(config.id, input);
      expect(local.ssh).toBeUndefined();
    });
  });
});

describe('ConnectionStore etcd (V13.19)', () => {
  function store() {
    return new ConnectionStore({
      state: new FakeMemento(),
      secrets: new FakeSecretStorage(),
      logger: new RecordingLogger(),
    });
  }

  it('keeps the host, the port, the user and TLS, and the password in the secrets', async () => {
    const one = store();
    const config = await one.add(
      {
        name: 'Cluster',
        driver: 'etcd',
        host: ' etcd.local ',
        port: 12_379,
        user: 'root',
        ssl: { mode: 'verify-full' },
      },
      'secret',
    );
    expect(config).toMatchObject({
      driver: 'etcd',
      host: 'etcd.local',
      port: 12_379,
      user: 'root',
      ssl: { mode: 'verify-full' },
    });
    expect(await one.getPassword(config.id)).toBe('secret');
    expect(JSON.stringify(one.list())).not.toContain('secret');
  });

  it('has no database to pick, even if the form sent one', async () => {
    const config = await store().add({ name: 'Cluster', driver: 'etcd', host: 'h', database: 'x' });
    expect(config.database).toBeUndefined();
  });

  it('can be switched off and kept apart from the other families', async () => {
    const one = store();
    const config = await one.add({ name: 'Cluster', driver: 'etcd', host: 'h' });
    await one.setDisabled(config.id, true);
    expect(one.get(config.id)?.disabled).toBe(true);
    expect(one.get(config.id)?.redis).toBeUndefined();
    expect(one.get(config.id)?.elastic).toBeUndefined();
  });

  it('can be exported and read back as an etcd connection', async () => {
    const one = store();
    await one.add({ name: 'Cluster', driver: 'etcd', host: 'h', user: 'root' });
    const copy = store();
    await copy.add(one.list()[0] as never);
    expect(copy.list()[0]).toMatchObject({ driver: 'etcd', host: 'h', user: 'root' });
  });
});

describe('secretRevision', () => {
  it('grows when a stored secret really changes, and only then', async () => {
    const store = new ConnectionStore({
      state: new FakeMemento(),
      secrets: new FakeSecretStorage(),
      logger: new RecordingLogger(),
    });
    const { id } = await store.add(mysqlInput, 'one');
    expect(store.secretRevision(id)).toBe(0);
    await store.update(id, mysqlInput, { kind: 'keep' });
    await store.update(id, mysqlInput, { kind: 'set', value: 'one' });
    expect(store.secretRevision(id)).toBe(0);
    await store.update(id, mysqlInput, { kind: 'set', value: 'two' });
    expect(store.secretRevision(id)).toBe(1);
    await store.update(id, mysqlInput, { kind: 'clear' });
    await store.update(id, mysqlInput, { kind: 'set', value: '' });
    expect(store.secretRevision(id)).toBe(2);
    expect(await store.getPassword(id)).toBeUndefined();
  });

  it('counts the secrets of SSH servers and proxies too', async () => {
    const store = new ConnectionStore({
      state: new FakeMemento(),
      secrets: new FakeSecretStorage(),
      logger: new RecordingLogger(),
    });
    const input: ConnectionInput = {
      ...mysqlInput,
      ssh: { id: 'ssh', host: 'bastion', user: 'u', auth: 'password' },
      proxy: { kind: 'socks5', host: 'proxy' },
    };
    const { id } = await store.add(input);
    await store.update(
      id,
      input,
      { kind: 'keep' },
      { ssh: { password: { kind: 'set', value: 'a' } } },
      { kind: 'keep' },
      { kind: 'set', value: 'b' },
    );
    expect(store.secretRevision(id)).toBe(2);
    expect(store.secretRevision('other')).toBe(0);
  });
});
