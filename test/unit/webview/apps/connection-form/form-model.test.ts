import { describe, expect, it } from 'vitest';
import {
  fieldsFrom,
  type FormFields,
  parsePort,
  passwordChange,
  PROBLEM_MESSAGES,
  portOffered,
  problemMessage,
  problemsOf,
  toDraft,
  toInput,
  newHopFields,
  hopFieldsFrom,
  hopProblemsOf,
  hopSecretChanges,
  secretChange,
  toHop,
  moveJump,
  toSsl,
  applyUrl,
  URL_PROBLEM_MESSAGES,
  toOptions,
  toFilter,
  applyPreset,
  changeRedisMode,
  emptySecret,
  nodeText,
  parseNodes,
  sshAllowed,
  toRedis,
  toMongo,
  changeMongoMode,
  toElastic,
  toKafka,
  toProxy,
  applyServer,
  applyServerToJump,
  proxyPortAfterKind,
  serverStoredFor,
  availableServers,
  type ServerLinks,
} from '../../../../../webview/src/apps/connection-form/form-model';
import { serverPreset } from '../../../../../src/shared/server-presets';
import { parseConnectionUrl } from '../../../../../src/shared/connection-url';
import { en } from '../../../../../webview/src/l10n/en';
import { ru } from '../../../../../webview/src/l10n/ru';

function fields(overrides: Partial<FormFields> = {}): FormFields {
  return {
    name: 'Local',
    driver: 'mysql',
    host: '127.0.0.1',
    port: '7306',
    user: 'root',
    database: 'app',
    file: '',
    password: '',
    passwordTouched: false,
    erasePassword: false,
    useSsh: false,
    ssh: newHopFields('hop1'),
    jumps: [],
    sslMode: 'off',
    sslCa: '',
    sslCert: '',
    sslKey: '',
    folder: '',
    color: '',
    production: false,
    readOnly: false,
    remoteWrite: false,
    project: '',
    connectTimeout: '',
    queryTimeout: '',
    keepAlive: '',
    sessionTimeout: '',
    timeZone: '',
    charset: '',
    initSql: '',
    filterDatabases: '',
    filterSchemas: '',
    redisMode: 'standalone',
    masterName: '',
    redisNodes: '',
    sentinelUser: '',
    sentinelPassword: emptySecret(),
    mongoMode: 'direct',
    replicaSet: '',
    mongoNodes: '',
    authSource: '',
    authMechanism: '',
    elasticAuth: 'basic',
    elasticPrefix: '',
    kafkaSasl: 'none',
    kafkaRegistry: '',
    kafkaRegistryAuth: 'connection',
    kafkaRegistryUser: '',
    kafkaRegistrySecret: emptySecret(),
    socket: '',
    useProxy: false,
    proxyKind: 'socks5',
    proxyHost: '',
    proxyPort: '',
    proxyUser: '',
    proxyPassword: { value: '', touched: false, erase: false },
    ...overrides,
  };
}

describe('fieldsFrom', () => {
  it('fills the form from the host state and never pre-fills a password', () => {
    const result = fieldsFrom({
      connectionId: 'c1',
      input: {
        name: 'Local',
        driver: 'postgres',
        host: 'db',
        port: 7432,
        user: 'u',
        database: 'd',
      },
      hasStoredPassword: true,
      storedSsh: [],
      drivers: [],
    });
    expect(result).toEqual({
      name: 'Local',
      driver: 'postgres',
      host: 'db',
      port: '7432',
      user: 'u',
      database: 'd',
      file: '',
      password: '',
      passwordTouched: false,
      erasePassword: false,
      useSsh: false,
      ssh: expect.objectContaining({ host: '', auth: 'password' }) as unknown,
      jumps: [],
      sslMode: 'off',
      sslCa: '',
      sslCert: '',
      sslKey: '',
      folder: '',
      color: '',
      production: false,
      readOnly: false,
      remoteWrite: false,
      project: '',
      connectTimeout: '',
      queryTimeout: '',
      keepAlive: '',
      sessionTimeout: '',
      timeZone: '',
      charset: '',
      initSql: '',
      filterDatabases: '',
      filterSchemas: '',
      redisMode: 'standalone',
      masterName: '',
      redisNodes: '',
      sentinelUser: '',
      sentinelPassword: { value: '', touched: false, erase: false },
      mongoMode: 'direct',
      replicaSet: '',
      mongoNodes: '',
      authSource: '',
      authMechanism: '',
      elasticAuth: 'basic',
      elasticPrefix: '',
      kafkaSasl: 'none',
      kafkaRegistry: '',
      kafkaRegistryAuth: 'connection',
      kafkaRegistryUser: '',
      kafkaRegistrySecret: emptySecret(),
      socket: '',
      useProxy: false,
      proxyKind: 'socks5',
      proxyHost: '',
      proxyPort: '1080',
      proxyUser: '',
      proxyPassword: { value: '', touched: false, erase: false },
    });
  });

  it('leaves missing fields empty, with no port text', () => {
    const result = fieldsFrom({
      input: { name: '', driver: 'sqlite', file: '/tmp/a.db' },
      hasStoredPassword: false,
      storedSsh: [],
      drivers: [],
    });
    expect(result.port).toBe('');
    expect(result.host).toBe('');
    expect(result.file).toBe('/tmp/a.db');
  });
});

describe('parsePort', () => {
  it('accepts plain digits and trims spaces', () => {
    expect(parsePort('7306')).toBe(7306);
    expect(parsePort('  7306 ')).toBe(7306);
  });

  it('rejects anything that is not a plain number', () => {
    for (const text of ['', ' ', 'abc', '70a', '-1', '1.5', '0x10', '1e3']) {
      expect(parsePort(text)).toBeUndefined();
    }
  });
});

describe('toInput', () => {
  it('trims text and keeps the network fields', () => {
    expect(toInput(fields({ name: '  Local  ', host: ' db ', user: ' root ' }))).toEqual({
      name: 'Local',
      driver: 'mysql',
      host: 'db',
      port: 7306,
      user: 'root',
      database: 'app',
    });
  });

  it('drops blank optional fields', () => {
    expect(toInput(fields({ user: '  ', database: '', port: '' }))).toEqual({
      name: 'Local',
      driver: 'mysql',
      host: '127.0.0.1',
    });
  });

  it('keeps only the file for a file driver, ignoring network fields', () => {
    expect(toInput(fields({ driver: 'sqlite', file: ' /tmp/a.db ' }))).toEqual({
      name: 'Local',
      driver: 'sqlite',
      file: '/tmp/a.db',
    });
  });

  it('omits an empty file so the problem is reported', () => {
    expect(toInput(fields({ driver: 'sqlite', file: '   ' }))).toEqual({
      name: 'Local',
      driver: 'sqlite',
    });
  });

  it('omits a port that is not a plain number', () => {
    expect(toInput(fields({ port: 'abc' }))).not.toHaveProperty('port');
  });
});

describe('passwordChange', () => {
  it('keeps the stored password while the box is untouched', () => {
    expect(passwordChange(fields())).toEqual({ kind: 'keep' });
  });

  it('sets what the user typed', () => {
    expect(passwordChange(fields({ password: 'pw', passwordTouched: true }))).toEqual({
      kind: 'set',
      value: 'pw',
    });
  });

  it('clears when the user empties a touched box', () => {
    expect(passwordChange(fields({ password: '', passwordTouched: true }))).toEqual({
      kind: 'clear',
    });
  });

  it('clears when the erase box is ticked, whatever was typed', () => {
    expect(
      passwordChange(fields({ password: 'pw', passwordTouched: true, erasePassword: true })),
    ).toEqual({ kind: 'clear' });
  });
});

describe('toDraft', () => {
  it('bundles the input and the password decision', () => {
    expect(toDraft(fields({ password: 'pw', passwordTouched: true }))).toEqual({
      input: {
        name: 'Local',
        driver: 'mysql',
        host: '127.0.0.1',
        port: 7306,
        user: 'root',
        database: 'app',
      },
      password: { kind: 'set', value: 'pw' },
    });
  });
});

describe('problemsOf', () => {
  it('is empty for a valid network form', () => {
    expect(problemsOf(fields())).toEqual([]);
  });

  it('is empty for a valid file form', () => {
    expect(problemsOf(fields({ driver: 'sqlite', file: '/tmp/a.db' }))).toEqual([]);
  });

  it('reports a missing name, host and file', () => {
    expect(problemsOf(fields({ name: ' ' }))).toContain('name-empty');
    expect(problemsOf(fields({ host: '' }))).toContain('host-empty');
    expect(problemsOf(fields({ driver: 'sqlite', file: '' }))).toContain('file-empty');
  });

  it('reports a port that is not a number, without duplicates', () => {
    expect(problemsOf(fields({ port: 'abc' }))).toEqual(['port-invalid']);
    expect(problemsOf(fields({ port: '70000' }))).toEqual(['port-invalid']);
  });

  it('accepts an empty port, which means the driver default', () => {
    expect(problemsOf(fields({ port: '' }))).toEqual([]);
  });

  it('ignores port text for a file driver', () => {
    expect(problemsOf(fields({ driver: 'sqlite', file: '/db', port: 'nonsense' }))).toEqual([]);
  });
});

describe('problem messages', () => {
  it('has a translated message for every problem', () => {
    for (const key of Object.values(PROBLEM_MESSAGES)) {
      expect(en[key]).toBeTypeOf('string');
    }
  });

  it('returns a key only for problems that are present', () => {
    const problems = problemsOf(fields({ name: '' }));
    expect(problemMessage(problems, 'name-empty')).toBe('form.error.nameEmpty');
    expect(problemMessage(problems, 'host-empty')).toBeUndefined();
  });
});

describe('SSH fields', () => {
  it('starts a hop empty with a password login and a fresh id', () => {
    const a = newHopFields();
    const b = newHopFields();
    expect(a).toMatchObject({ host: '', port: '22', user: '', auth: 'password' });
    expect(a.id).not.toBe(b.id);
  });

  it('round-trips a saved hop without secrets', () => {
    const hop = {
      id: 'main',
      host: 'b',
      port: 2222,
      user: 'u',
      auth: 'key' as const,
      keyFile: '/k',
    };
    const fields = hopFieldsFrom(hop);
    expect(fields.port).toBe('2222');
    expect(fields.password).toEqual({ value: '', touched: false, erase: false });
    expect(toHop(fields)).toEqual(hop);
  });

  it('keeps the SSH algorithm rules through the form and back (V13.10)', () => {
    const hop = {
      id: 'h',
      host: 'old',
      user: 'u',
      auth: 'agent' as const,
      algorithms: { kex: '+diffie-hellman-group1-sha1', cipher: 'aes128-cbc' },
    };
    const fields = hopFieldsFrom(hop);
    expect(fields.algorithms).toEqual({
      kex: '+diffie-hellman-group1-sha1',
      serverHostKey: '',
      cipher: 'aes128-cbc',
      hmac: '',
      compress: '',
    });
    expect(toHop(fields)).toEqual(hop);
    expect(newHopFields('x').algorithms).toEqual({
      kex: '',
      serverHostKey: '',
      cipher: '',
      hmac: '',
      compress: '',
    });
  });

  it('sends no algorithms when every rule is blank, and trims the others (V13.10)', () => {
    const blank = { ...newHopFields('h'), host: 'b', user: 'u' };
    expect(toHop(blank)).not.toHaveProperty('algorithms');
    const fields = {
      ...blank,
      algorithms: { ...blank.algorithms, hmac: '  hmac-md5 ', compress: ' ' },
    };
    expect(toHop(fields).algorithms).toEqual({ hmac: 'hmac-md5' });
  });

  it('flags a rule that names an unknown algorithm (V13.10)', () => {
    const hop = { ...newHopFields('h'), host: 'b', user: 'u' };
    expect(hopProblemsOf(hop)).toEqual([]);
    const bad = { ...hop, algorithms: { ...hop.algorithms, kex: '+nonsense' } };
    expect(hopProblemsOf(bad)).toEqual(['ssh-algorithms-invalid']);
  });

  it('sends only the fields of the chosen method, trimmed', () => {
    const hop = {
      ...newHopFields('h'),
      host: ' b ',
      user: ' u ',
      port: ' ',
      keyFile: ' /k ',
      agentSocket: '/s',
    };
    expect(toHop({ ...hop, auth: 'key' })).toEqual({
      id: 'h',
      host: 'b',
      user: 'u',
      auth: 'key',
      keyFile: '/k',
    });
    expect(toHop({ ...hop, auth: 'agent' })).toEqual({
      id: 'h',
      host: 'b',
      user: 'u',
      auth: 'agent',
      agentSocket: '/s',
    });
    expect(toHop({ ...hop, auth: 'password' })).not.toHaveProperty('keyFile');
  });

  it('turns a secret box into keep, set or clear', () => {
    expect(secretChange({ value: '', touched: false, erase: false })).toEqual({ kind: 'keep' });
    expect(secretChange({ value: 'x', touched: true, erase: false })).toEqual({
      kind: 'set',
      value: 'x',
    });
    expect(secretChange({ value: '', touched: true, erase: false })).toEqual({ kind: 'clear' });
    expect(secretChange({ value: 'x', touched: true, erase: true })).toEqual({ kind: 'clear' });
  });

  it('erases the secret the chosen method does not use', () => {
    const hop = {
      ...newHopFields('h'),
      password: { value: 'p', touched: true, erase: false },
      passphrase: { value: 'q', touched: true, erase: false },
    };
    expect(hopSecretChanges({ ...hop, auth: 'password' })).toEqual({
      hopId: 'h',
      password: { kind: 'set', value: 'p' },
      passphrase: { kind: 'clear' },
    });
    expect(hopSecretChanges({ ...hop, auth: 'key' }).password).toEqual({ kind: 'clear' });
    expect(hopSecretChanges({ ...hop, auth: 'agent' })).toMatchObject({
      password: { kind: 'clear' },
      passphrase: { kind: 'clear' },
    });
  });

  it('flags a port that is not a plain number', () => {
    const hop = { ...newHopFields('h'), host: 'b', user: 'u' };
    expect(hopProblemsOf(hop)).toEqual([]);
    expect(hopProblemsOf({ ...hop, port: '22a' })).toEqual(['ssh-port-invalid']);
    expect(hopProblemsOf({ ...hop, port: '0' })).toEqual(['ssh-port-invalid']);
  });

  it('puts the hop into the input and draft only while SSH is on', () => {
    const ssh = { ...newHopFields('h'), host: 'b', user: 'u' };
    expect(toInput(fields({ ssh })).ssh).toBeUndefined();
    expect(toDraft(fields({ ssh })).ssh).toBeUndefined();
    expect(toInput(fields({ ssh, useSsh: true })).ssh).toMatchObject({ host: 'b' });
    expect(toDraft(fields({ ssh, useSsh: true })).ssh).toHaveLength(1);
    // A SQLite file may be on that server (V12.8).
    expect(toInput(fields({ ssh, useSsh: true, driver: 'sqlite', file: '/f' })).ssh).toMatchObject({
      host: 'b',
    });
  });

  it('sends the switch to change a file on a server only for SQLite behind SSH, and never read-only', () => {
    const ssh = { ...newHopFields('h'), host: 'b', user: 'u' };
    const remote = { ssh, useSsh: true, driver: 'sqlite' as const, file: '/srv/x.db' };
    expect(toInput(fields({ ...remote, remoteWrite: true })).remoteWrite).toBe(true);
    expect(toInput(fields({ ...remote })).remoteWrite).toBeUndefined();
    // Off: the file is local, whatever the box says.
    expect(
      toInput(fields({ ssh, driver: 'sqlite', file: '/f', remoteWrite: true })).remoteWrite,
    ).toBeUndefined();
    // A read-only connection cannot be changed on the server either.
    expect(
      toInput(fields({ ...remote, remoteWrite: true, readOnly: true })).remoteWrite,
    ).toBeUndefined();
    // A network database has no such switch.
    expect(toInput(fields({ ssh, useSsh: true, remoteWrite: true })).remoteWrite).toBeUndefined();
  });

  it('reads the switch back from a saved connection', () => {
    const state = {
      input: {
        name: 'r',
        driver: 'sqlite' as const,
        file: '/srv/x.db',
        ssh: { id: 'main', host: 'b', user: 'u', auth: 'password' as const },
        remoteWrite: true,
      },
      hasStoredPassword: false,
      storedSsh: [],
      drivers: [],
    };
    expect(fieldsFrom(state).remoteWrite).toBe(true);
    expect(
      fieldsFrom({ ...state, input: { ...state.input, remoteWrite: undefined } }).remoteWrite,
    ).toBe(false);
  });

  it('keeps a SQLite file local while SSH is off, and a proxy never goes with a file', () => {
    const ssh = { ...newHopFields('h'), host: 'b', user: 'u' };
    const local = toInput(fields({ ssh, driver: 'sqlite', file: '/f' }));
    expect(local.ssh).toBeUndefined();
    const remote = toInput(
      fields({ ssh, useSsh: true, useProxy: true, proxyHost: 'p', driver: 'sqlite', file: '/f' }),
    );
    expect(remote.proxy).toBeUndefined();
    expect(remote.file).toBe('/f');
  });

  it('carries the jump hosts of a SQLite file on a server', () => {
    const ssh = { ...newHopFields('main'), host: 'inner', user: 'deploy' };
    const jump = { ...newHopFields('edge'), host: 'edge', user: 'j' };
    const input = toInput(
      fields({ ssh, jumps: [jump], useSsh: true, driver: 'sqlite', file: '/srv/x.db' }),
    );
    expect(input.ssh?.jumps).toHaveLength(1);
    expect(input.ssh?.jumps?.[0]).toMatchObject({ host: 'edge' });
  });

  it('blocks saving a SQLite file on a server when its SSH settings are not whole', () => {
    const ssh = newHopFields('h');
    expect(problemsOf(fields({ ssh, useSsh: true, driver: 'sqlite', file: '/f' }))).toEqual([
      'ssh-host-empty',
      'ssh-user-empty',
    ]);
    expect(problemsOf(fields({ ssh, driver: 'sqlite', file: '/f' }))).toEqual([]);
    expect(
      problemsOf(
        fields({ ssh: { ...ssh, host: 'b', user: 'u' }, useSsh: true, driver: 'sqlite', file: '' }),
      ),
    ).toEqual(['file-empty']);
  });

  it('blocks saving on SSH problems only while SSH is on', () => {
    const ssh = newHopFields('h');
    expect(problemsOf(fields({ ssh }))).toEqual([]);
    expect(problemsOf(fields({ ssh, useSsh: true }))).toEqual(['ssh-host-empty', 'ssh-user-empty']);
  });

  it('has a message for every SSH problem', () => {
    for (const problem of [
      'ssh-host-empty',
      'ssh-port-invalid',
      'ssh-user-empty',
      'ssh-key-empty',
    ] as const) {
      expect(en[PROBLEM_MESSAGES[problem]]).toBeTruthy();
    }
  });
});

describe('jump hosts', () => {
  const server = { ...newHopFields('main'), host: 'inner', user: 'deploy' };
  const jump = (id: string) => ({ ...newHopFields(id), host: `${id}.example`, user: 'j' });

  it('reads the jumps of a saved tunnel in order', () => {
    const result = fieldsFrom({
      input: {
        name: 'p',
        driver: 'mysql',
        host: 'db',
        ssh: {
          id: 'main',
          host: 'inner',
          user: 'u',
          auth: 'agent',
          jumps: [
            { id: 'a', host: 'a.example', user: 'j', auth: 'password' },
            { id: 'b', host: 'b.example', port: 2200, user: 'j', auth: 'key', keyFile: '/k' },
          ],
        },
      },
      hasStoredPassword: false,
      storedSsh: [],
      drivers: [],
    });
    expect(result.jumps.map((hop) => [hop.id, hop.host, hop.port])).toEqual([
      ['a', 'a.example', '22'],
      ['b', 'b.example', '2200'],
    ]);
  });

  it('sends the jumps inside the tunnel, and none when the list is empty', () => {
    const withJumps = toInput(fields({ useSsh: true, ssh: server, jumps: [jump('a'), jump('b')] }));
    expect(withJumps.ssh?.jumps?.map((hop) => hop.id)).toEqual(['a', 'b']);
    expect(toInput(fields({ useSsh: true, ssh: server })).ssh).not.toHaveProperty('jumps');
  });

  it('sends secret decisions for every hop, jumps first', () => {
    const draft = toDraft(fields({ useSsh: true, ssh: server, jumps: [jump('a'), jump('b')] }));
    expect(draft.ssh?.map((change) => change.hopId)).toEqual(['a', 'b', 'main']);
  });

  it('blocks saving while a jump is incomplete', () => {
    const broken = { ...jump('a'), user: '' };
    expect(problemsOf(fields({ useSsh: true, ssh: server, jumps: [broken] }))).toEqual([
      'ssh-user-empty',
    ]);
  });

  it('moves a jump up and down within the list only', () => {
    const list = [jump('a'), jump('b'), jump('c')];
    moveJump(list, 0, 1);
    expect(list.map((hop) => hop.id)).toEqual(['b', 'a', 'c']);
    moveJump(list, 2, -1);
    expect(list.map((hop) => hop.id)).toEqual(['b', 'c', 'a']);
    moveJump(list, 0, -1);
    moveJump(list, 2, 1);
    expect(list.map((hop) => hop.id)).toEqual(['b', 'c', 'a']);
  });
});

describe('SSL fields', () => {
  it('reads saved TLS settings, off when there are none', () => {
    const state = {
      hasStoredPassword: false,
      storedSsh: [],
      drivers: [],
    };
    expect(
      fieldsFrom({ ...state, input: { name: 'a', driver: 'postgres', host: 'h' } }).sslMode,
    ).toBe('off');
    const result = fieldsFrom({
      ...state,
      input: {
        name: 'a',
        driver: 'postgres',
        host: 'h',
        ssl: { mode: 'verify-ca', ca: '/ca', cert: '/c', key: '/k' },
      },
    });
    expect([result.sslMode, result.sslCa, result.sslCert, result.sslKey]).toEqual([
      'verify-ca',
      '/ca',
      '/c',
      '/k',
    ]);
  });

  it('sends TLS only when it is on, with trimmed files', () => {
    expect(toSsl(fields({ sslCa: '/ca' }))).toBeUndefined();
    expect(toInput(fields())).not.toHaveProperty('ssl');
    expect(toSsl(fields({ sslMode: 'require', sslCa: ' /ca ', sslCert: ' ' }))).toEqual({
      mode: 'require',
      ca: '/ca',
    });
    expect(toInput(fields({ sslMode: 'verify-full' })).ssl).toEqual({ mode: 'verify-full' });
    expect(
      toInput(fields({ driver: 'sqlite', file: '/f', sslMode: 'require' })),
    ).not.toHaveProperty('ssl');
  });

  it('blocks saving with half a client certificate', () => {
    expect(problemsOf(fields({ sslMode: 'require', sslCert: '/c' }))).toEqual([
      'ssl-cert-without-key',
    ]);
    expect(en[PROBLEM_MESSAGES['ssl-cert-without-key']]).toBeTruthy();
    expect(en[PROBLEM_MESSAGES['ssl-key-without-cert']]).toBeTruthy();
  });
});

describe('TLS for Oracle (V6.4)', () => {
  const oracle = { driver: 'oracle', port: '1521', database: 'FREEPDB1' } as const;

  it('sends no TLS settings for Oracle, even when a mode is still set', () => {
    expect(toSsl(fields({ ...oracle, sslMode: 'require', sslCa: '/ca' }))).toBeUndefined();
    expect(toInput(fields({ ...oracle, sslMode: 'verify-full' }))).not.toHaveProperty('ssl');
  });

  it('still sends them for the drivers that use TLS', () => {
    expect(toSsl(fields({ driver: 'mssql', sslMode: 'require' }))).toEqual({ mode: 'require' });
    expect(toSsl(fields({ driver: 'clickhouse', sslMode: 'require' }))).toEqual({
      mode: 'require',
    });
  });

  it('sends schema patterns only, as the service is the one database', () => {
    expect(
      toInput(fields({ ...oracle, filterDatabases: 'a*', filterSchemas: 'APP, HR_*' })).filter,
    ).toEqual({ schemas: ['APP', 'HR_*'] });
  });

  it('builds the rest of an Oracle connection as usual', () => {
    expect(toInput(fields({ ...oracle, name: 'Ora', host: 'db', user: 'app' }))).toMatchObject({
      name: 'Ora',
      driver: 'oracle',
      host: 'db',
      port: 1521,
      user: 'app',
      database: 'FREEPDB1',
    });
  });
});

describe('applyUrl', () => {
  it('fills the target, TLS and password, and names a nameless connection', () => {
    const form = fields({
      name: '',
      user: 'old',
      database: 'old',
      sslMode: 'require',
      sslCa: '/x',
    });
    applyUrl(form, {
      input: {
        name: 'shop',
        driver: 'postgres',
        host: 'db',
        port: 6543,
        database: 'shop',
        ssl: { mode: 'verify-ca', ca: '/ca' },
      },
      password: 'pw',
    });
    expect(form).toMatchObject({
      name: 'shop',
      driver: 'postgres',
      host: 'db',
      port: '6543',
      user: '',
      database: 'shop',
      sslMode: 'verify-ca',
      sslCa: '/ca',
      password: 'pw',
      passwordTouched: true,
    });
  });

  it('keeps a name the user gave, the password without one in the URL, and SSH', () => {
    const ssh = { ...newHopFields('h'), host: 'bastion' };
    const form = fields({
      name: 'Mine',
      password: 'typed',
      passwordTouched: true,
      useSsh: true,
      ssh,
    });
    applyUrl(form, { input: { name: 'x', driver: 'mysql', host: 'h2' } });
    expect(form).toMatchObject({
      name: 'Mine',
      host: 'h2',
      port: '',
      sslMode: 'off',
      password: 'typed',
      useSsh: true,
    });
    expect(form.ssh.host).toBe('bastion');
  });

  it('switches to a file database', () => {
    const form = fields();
    applyUrl(form, { input: { name: 'a.db', driver: 'sqlite', file: '/a.db' } });
    expect(form).toMatchObject({ driver: 'sqlite', file: '/a.db', host: '' });
  });

  it('has a message for every URL problem', () => {
    for (const key of Object.values(URL_PROBLEM_MESSAGES)) {
      expect(en[key]).toBeTruthy();
    }
  });
});

describe('folder and color', () => {
  it('reads them from the saved connection and sends them back, for every driver', () => {
    const read = fieldsFrom({
      input: { name: 'a', driver: 'sqlite', file: '/f', folder: 'Local', color: 'green' },
      hasStoredPassword: false,
      storedSsh: [],
      drivers: [],
    });
    expect([read.folder, read.color]).toEqual(['Local', 'green']);
    expect(toInput(read)).toMatchObject({ folder: 'Local', color: 'green' });
    expect(toInput(fields({ folder: ' Prod ', color: 'red' }))).toMatchObject({
      folder: 'Prod',
      color: 'red',
    });
  });

  it('leaves out an empty folder and no color', () => {
    const input = toInput(fields({ folder: '  ', color: '' }));
    expect(input).not.toHaveProperty('folder');
    expect(input).not.toHaveProperty('color');
  });
});

describe('production and read-only', () => {
  it('reads and sends the flags only when set, for every driver', () => {
    const read = fieldsFrom({
      input: { name: 'a', driver: 'sqlite', file: '/f', production: true, readOnly: true },
      hasStoredPassword: false,
      storedSsh: [],
      drivers: [],
    });
    expect([read.production, read.readOnly]).toEqual([true, true]);
    expect(toInput(read)).toMatchObject({ production: true, readOnly: true });
    const plain = toInput(fields());
    expect(plain).not.toHaveProperty('production');
    expect(plain).not.toHaveProperty('readOnly');
  });
});

describe('project connections (V4.7)', () => {
  it('starts on the project that holds the connection', () => {
    expect(
      fieldsFrom({
        connectionId: 'p-1',
        input: { name: 'Dev', driver: 'mysql', host: 'h' },
        hasStoredPassword: false,
        storedSsh: [],
        drivers: [],
        project: { key: 'file:///shop', name: 'shop' },
      }).project,
    ).toBe('file:///shop');
  });

  it('sends the chosen project with the draft and no folder', () => {
    const draft = toDraft(fields({ folder: 'Work', project: 'file:///shop' }));
    expect(draft.project).toBe('file:///shop');
    expect(draft.input).not.toHaveProperty('folder');
  });

  it('sends no project for the user list and keeps the folder', () => {
    const draft = toDraft(fields({ folder: 'Work' }));
    expect(draft).not.toHaveProperty('project');
    expect(draft.input.folder).toBe('Work');
  });
});

describe('session options (V4.9)', () => {
  it('fills the option fields from the host state', () => {
    const result = fieldsFrom({
      input: {
        name: 'n',
        driver: 'mysql',
        host: 'h',
        options: {
          connectTimeout: 20,
          queryTimeout: 0,
          keepAlive: 60,
          timeZone: 'UTC',
          charset: 'latin1',
          initSql: 'SET a = 1',
        },
      },
      hasStoredPassword: false,
      storedSsh: [],
      drivers: [],
    });
    expect(result).toMatchObject({
      connectTimeout: '20',
      queryTimeout: '0',
      keepAlive: '60',
      timeZone: 'UTC',
      charset: 'latin1',
      initSql: 'SET a = 1',
    });
  });

  it('sends the options the driver honours, numbers as numbers, blanks left out', () => {
    expect(
      toOptions(
        fields({
          connectTimeout: '20',
          queryTimeout: '0',
          keepAlive: '',
          timeZone: ' +03:00 ',
          charset: 'latin1',
          initSql: 'SET a = 1;\nSET b = 2;',
        }),
      ),
    ).toEqual({
      connectTimeout: 20,
      queryTimeout: 0,
      timeZone: '+03:00',
      charset: 'latin1',
      initSql: 'SET a = 1;\nSET b = 2;',
    });
    expect(toOptions(fields())).toBeUndefined();
    expect(toInput(fields())).not.toHaveProperty('options');
  });

  it('keeps only what PostgreSQL and SQLite use', () => {
    const all = {
      connectTimeout: '5',
      queryTimeout: '9',
      keepAlive: '30',
      timeZone: 'UTC',
      charset: 'latin1',
      initSql: 'SELECT 1',
    };
    expect(toOptions(fields({ ...all, driver: 'postgres' }))).toEqual({
      connectTimeout: 5,
      queryTimeout: 9,
      keepAlive: 30,
      timeZone: 'UTC',
      initSql: 'SELECT 1',
    });
    expect(toInput(fields({ ...all, driver: 'sqlite', file: '/a.db' })).options).toEqual({
      queryTimeout: 9,
      initSql: 'SELECT 1',
    });
  });

  it('flags seconds that are not whole numbers or out of range, and a bad charset', () => {
    expect(problemsOf(fields({ connectTimeout: 'ten' }))).toContain('connect-timeout-invalid');
    expect(problemsOf(fields({ connectTimeout: '0' }))).toContain('connect-timeout-invalid');
    expect(problemsOf(fields({ queryTimeout: '1.5' }))).toContain('query-timeout-invalid');
    expect(problemsOf(fields({ keepAlive: '99999' }))).toContain('keep-alive-invalid');
    expect(problemsOf(fields({ charset: 'utf-8' }))).toContain('charset-invalid');
    expect(problemsOf(fields({ connectTimeout: '30', keepAlive: '0' }))).toEqual([]);
  });

  it('offers the session timeout to ZooKeeper only, flags it out of range (V13.27)', () => {
    expect(toOptions(fields({ driver: 'zookeeper', sessionTimeout: '30' }))).toEqual({
      sessionTimeout: 30,
    });
    expect(toOptions(fields({ driver: 'etcd', sessionTimeout: '30' }))).toBeUndefined();
    expect(problemsOf(fields({ driver: 'zookeeper', sessionTimeout: '1' }))).toContain(
      'session-timeout-invalid',
    );
    expect(problemsOf(fields({ driver: 'zookeeper', sessionTimeout: '601' }))).toContain(
      'session-timeout-invalid',
    );
    expect(problemsOf(fields({ driver: 'zookeeper', sessionTimeout: 'x' }))).toContain(
      'session-timeout-invalid',
    );
    expect(problemsOf(fields({ driver: 'zookeeper', sessionTimeout: '2' }))).toEqual([]);
  });

  it('has a message for every option problem', () => {
    for (const problem of [
      'connect-timeout-invalid',
      'query-timeout-invalid',
      'keep-alive-invalid',
      'session-timeout-invalid',
      'time-zone-invalid',
      'charset-invalid',
      'init-sql-too-long',
    ] as const) {
      expect(en[PROBLEM_MESSAGES[problem]]).toBeTruthy();
    }
  });
});

describe('visibility filter (V4.10)', () => {
  it('shows the patterns as one line each', () => {
    expect(
      fieldsFrom({
        input: {
          name: 'n',
          driver: 'postgres',
          host: 'h',
          filter: { databases: ['a*', '!a_t'], schemas: ['public'] },
        },
        hasStoredPassword: false,
        storedSsh: [],
        drivers: [],
      }),
    ).toMatchObject({ filterDatabases: 'a*, !a_t', filterSchemas: 'public' });
  });

  it('sends the lists the driver has, split on commas and lines', () => {
    expect(
      toFilter(
        fields({
          driver: 'postgres',
          filterDatabases: 'app_*,\n!app_test',
          filterSchemas: ' public ',
        }),
      ),
    ).toEqual({ databases: ['app_*', '!app_test'], schemas: ['public'] });
    expect(toFilter(fields({ filterDatabases: 'shop', filterSchemas: 'public' }))).toEqual({
      databases: ['shop'],
    });
    expect(toFilter(fields({ driver: 'sqlite', filterDatabases: 'x' }))).toBeUndefined();
    expect(toInput(fields())).not.toHaveProperty('filter');
  });

  it('flags a filter that is too long', () => {
    const many = Array.from({ length: 101 }, (_, index) => `db${index}`).join(',');
    expect(problemsOf(fields({ filterDatabases: many }))).toContain('filter-too-long');
    expect(en[PROBLEM_MESSAGES['filter-too-long']]).toBeTruthy();
  });
});

describe('applyPreset (V6.5)', () => {
  const preset = (id: string) => {
    const found = serverPreset(id);
    if (found === undefined) {
      throw new Error(id);
    }
    return found;
  };

  it("sets the server's driver and port, and fills the account and database left blank", () => {
    const form = fields({ user: '', database: '', port: '7306' });
    applyPreset(form, preset('yugabytedb'));
    expect(form).toMatchObject({
      driver: 'postgres',
      port: '5433',
      user: 'yugabyte',
      database: 'yugabyte',
      sslMode: 'off',
    });
  });

  it('keeps an account and database the user typed, and TLS already chosen', () => {
    const form = fields({ user: 'me', database: 'shop', sslMode: 'verify-full', sslCa: 'rds.pem' });
    applyPreset(form, preset('aurora-postgres'));
    expect(form).toMatchObject({
      driver: 'postgres',
      port: '5432',
      user: 'me',
      database: 'shop',
      sslMode: 'verify-full',
    });
  });

  it('turns TLS on for a hosted server, and leaves blanks blank when the server has none', () => {
    const form = fields({ user: '', database: '' });
    applyPreset(form, preset('aurora-mysql'));
    expect(form).toMatchObject({ driver: 'mysql', port: '3306', user: '', sslMode: 'require' });
    expect(toInput(form).ssl).toEqual({ mode: 'require' });
  });
});

describe('Redis fields (V7.1)', () => {
  const redis = (overrides: Partial<FormFields> = {}): FormFields =>
    fields({ driver: 'redis', port: '6379', user: '', database: '', ...overrides });

  it('sends nothing Redis-specific for one server', () => {
    expect(toInput(redis()).redis).toBeUndefined();
    expect(toDraft(redis()).sentinelPassword).toBeUndefined();
  });

  it('sends the Sentinel settings, nodes and password change', () => {
    const form = redis({
      redisMode: 'sentinel',
      port: '26379',
      masterName: ' mymaster ',
      redisNodes: 's2:26380, s3',
      sentinelUser: ' watcher ',
      sentinelPassword: { value: 'pw', touched: true, erase: false },
    });
    expect(toInput(form).redis).toEqual({
      mode: 'sentinel',
      masterName: 'mymaster',
      nodes: [{ host: 's2', port: 26380 }, { host: 's3' }],
      sentinelUser: 'watcher',
    });
    expect(toDraft(form).sentinelPassword).toEqual({ kind: 'set', value: 'pw' });
    expect(problemsOf(form)).toEqual([]);
  });

  it('keeps a stored Sentinel password untouched, and erases it on request', () => {
    const form = redis({ redisMode: 'sentinel', masterName: 'm' });
    expect(toDraft(form).sentinelPassword).toEqual({ kind: 'keep' });
    form.sentinelPassword.erase = true;
    expect(toDraft(form).sentinelPassword).toEqual({ kind: 'clear' });
  });

  it('drops the master name and the Sentinel user for a cluster', () => {
    const form = redis({
      redisMode: 'cluster',
      masterName: 'm',
      sentinelUser: 'u',
      redisNodes: 'n2:7001',
    });
    expect(toRedis(form)).toEqual({ mode: 'cluster', nodes: [{ host: 'n2', port: 7001 }] });
    expect(toDraft(form).sentinelPassword).toBeUndefined();
  });

  it('sends no Redis settings for another driver, whatever is left in the fields', () => {
    expect(toRedis(fields({ redisMode: 'cluster' }))).toBeUndefined();
    expect(sshAllowed(fields({ redisMode: 'cluster' }))).toBe(true);
  });

  it('reads extra nodes with IPv6 brackets and flags bad ones', () => {
    expect(parseNodes('[::1]:7000; a  b:1')).toEqual({
      nodes: [{ host: '::1', port: 7000 }, { host: 'a' }, { host: 'b', port: 1 }],
      invalid: false,
    });
    expect(parseNodes('a:x, b:70000, :5, c')).toEqual({ nodes: [{ host: 'c' }], invalid: true });
    expect(parseNodes('')).toEqual({ nodes: [], invalid: false });
    expect(nodeText({ host: '::1', port: 7000 })).toBe('[::1]:7000');
    expect(nodeText({ host: 'a' })).toBe('a');
  });

  it('reports bad nodes, a missing master name and a bad database', () => {
    const form = redis({ redisMode: 'sentinel', redisNodes: 'a:x', database: 'one' });
    const problems = problemsOf(form);
    expect(problems).toContain('redis-node-invalid');
    expect(problems).toContain('redis-master-empty');
    expect(problems).toContain('redis-database-invalid');
    expect(problemsOf(redis({ redisMode: 'cluster', database: '3' }))).toContain(
      'redis-cluster-database',
    );
    // Bad nodes do not matter for one server: the box is hidden.
    expect(problemsOf(redis({ redisNodes: 'a:x' }))).toEqual([]);
  });

  it('has a message for every Redis problem', () => {
    for (const problem of [
      'redis-master-empty',
      'redis-node-invalid',
      'redis-too-many-nodes',
      'redis-database-invalid',
      'redis-cluster-database',
      'redis-ssh-topology',
    ] as const) {
      expect(en[PROBLEM_MESSAGES[problem]]).toBeTruthy();
    }
  });

  it('leaves SSH out for Sentinels and clusters, and does not check its hop', () => {
    const tunnel = { useSsh: true, ssh: { ...newHopFields('h1'), host: '' } };
    expect(toInput(redis({ redisMode: 'cluster', ...tunnel })).ssh).toBeUndefined();
    expect(problemsOf(redis({ redisMode: 'cluster', ...tunnel }))).toEqual([]);
    expect(sshAllowed(redis({ redisMode: 'sentinel' }))).toBe(false);
    expect(problemsOf(redis(tunnel))).toContain('ssh-host-empty');
  });

  it('leaves the proxy and the socket out for Sentinels and clusters (V18)', () => {
    for (const redisMode of ['sentinel', 'cluster'] as const) {
      const form = redis({
        redisMode,
        masterName: 'm',
        useProxy: true,
        proxyHost: 'p',
        socket: '/run/redis.sock',
      });
      expect(toInput(form).proxy).toBeUndefined();
      expect(toInput(form).socket).toBeUndefined();
      expect(problemsOf(form)).toEqual([]);
      // Without the socket the address is needed again, and its box says so.
      expect(problemsOf({ ...form, host: '' })).toEqual(['host-empty']);
    }
    expect(toInput(redis({ socket: '/run/redis.sock' })).socket).toBe('/run/redis.sock');
  });

  it('moves a default port along with the mode, but keeps a typed one', () => {
    const form = redis();
    changeRedisMode(form, 'sentinel');
    expect(form.port).toBe('26379');
    changeRedisMode(form, 'cluster');
    expect(form.port).toBe('6379');
    form.port = '7000';
    changeRedisMode(form, 'sentinel');
    expect(form.port).toBe('7000');
    expect(form.redisMode).toBe('sentinel');
    form.port = '';
    changeRedisMode(form, 'sentinel');
    expect(form.port).toBe('26379');
  });

  it('fills the form from a saved Sentinel connection without its password', () => {
    const result = fieldsFrom({
      input: {
        name: 'r',
        driver: 'redis',
        host: 's1',
        redis: {
          mode: 'sentinel',
          masterName: 'm',
          nodes: [{ host: 's2', port: 1 }],
          sentinelUser: 'u',
        },
      },
      hasStoredPassword: false,
      hasStoredSentinelPassword: true,
      storedSsh: [],
      drivers: [],
    });
    expect(result).toMatchObject({
      redisMode: 'sentinel',
      masterName: 'm',
      redisNodes: 's2:1',
      sentinelUser: 'u',
      sentinelPassword: { value: '', touched: false, erase: false },
    });
  });

  it('turns a URL into one server', () => {
    const form = redis({ redisMode: 'cluster' });
    applyUrl(form, { input: { name: 'x', driver: 'redis', host: 'h' } });
    expect(form.redisMode).toBe('standalone');
  });
});

describe('MongoDB fields (V7.5)', () => {
  const mongo = (overrides: Partial<FormFields> = {}): FormFields =>
    fields({ driver: 'mongodb', port: '27017', ...overrides });

  it('reads the settings of a saved connection into the fields', () => {
    const state = fieldsFrom({
      input: {
        name: 'S',
        driver: 'mongodb',
        host: 'a',
        mongo: {
          mode: 'replicaSet',
          replicaSet: 'rs0',
          nodes: [{ host: 'b', port: 27_018 }, { host: '::1' }],
          authSource: 'admin',
          authMechanism: 'PLAIN',
        },
      },
      drivers: [],
      folders: [],
      projects: [],
      hasStoredPassword: false,
      storedSsh: [],
    } as never);
    expect(state).toMatchObject({
      mongoMode: 'replicaSet',
      replicaSet: 'rs0',
      mongoNodes: 'b:27018, [::1]',
      authSource: 'admin',
      authMechanism: 'PLAIN',
    });
  });

  it('sends nothing for a plain direct connection, and only what the mode uses', () => {
    expect(toMongo(mongo())).toBeUndefined();
    expect(toMongo(mongo({ replicaSet: 'rs0', mongoNodes: 'b' }))).toBeUndefined();
    expect(toMongo(mongo({ authSource: ' admin ' }))).toEqual({
      mode: 'direct',
      authSource: 'admin',
    });
    expect(
      toMongo(mongo({ mongoMode: 'replicaSet', replicaSet: ' rs0 ', mongoNodes: 'b:27018, c' })),
    ).toEqual({
      mode: 'replicaSet',
      replicaSet: 'rs0',
      nodes: [{ host: 'b', port: 27_018 }, { host: 'c' }],
    });
    expect(toMongo(mongo({ mongoMode: 'srv', authMechanism: 'MONGODB-X509' }))).toEqual({
      mode: 'srv',
      authMechanism: 'MONGODB-X509',
    });
    expect(toMongo(fields({ mongoMode: 'srv' }))).toBeUndefined();
    expect(toInput(mongo({ mongoMode: 'srv', port: '' })).mongo).toEqual({ mode: 'srv' });
  });

  it('clears the port and checks TLS for SRV, and puts the port back after', () => {
    const state = mongo({ sslMode: 'off' });
    changeMongoMode(state, 'srv');
    expect(state).toMatchObject({ mongoMode: 'srv', port: '', sslMode: 'verify-full' });
    changeMongoMode(state, 'direct');
    expect(state).toMatchObject({ mongoMode: 'direct', port: '27017', sslMode: 'verify-full' });
    const typed = mongo({ sslMode: 'require', port: '7017' });
    changeMongoMode(typed, 'replicaSet');
    expect(typed).toMatchObject({ port: '7017', sslMode: 'require' });
  });

  it('sends no port with an SRV record, whatever the hidden box still holds (V18)', () => {
    for (const port of ['27017', 'abc', '99999']) {
      const srv = mongo({ mongoMode: 'srv', port });
      expect(portOffered(srv)).toBe(false);
      expect(toInput(srv)).not.toHaveProperty('port');
      expect(problemsOf(srv)).toEqual([]);
    }
    // The mode belongs to MongoDB: another driver keeps its port.
    const other = fields({ driver: 'mysql', mongoMode: 'srv', port: '3307' });
    expect(portOffered(other)).toBe(true);
    expect(toInput(other).port).toBe(3307);
  });

  it('sends no proxy where the form offers none, and does not check it (V18)', () => {
    const proxy = { useProxy: true, proxyHost: 'p', proxyPort: 'abc' };
    for (const mongoMode of ['replicaSet', 'srv'] as const) {
      expect(toInput(mongo({ mongoMode, ...proxy })).proxy).toBeUndefined();
      expect(problemsOf(mongo({ mongoMode, ...proxy }))).toEqual([]);
      expect(problemsOf(mongo({ mongoMode, useProxy: true }))).toEqual([]);
      expect(toDraft(mongo({ mongoMode, ...proxy }))).not.toHaveProperty('proxyPassword');
    }
    expect(toInput(mongo({ ...proxy, proxyPort: '1081' })).proxy).toMatchObject({ port: 1081 });
    expect(problemsOf(mongo(proxy))).toContain('proxy-port-invalid');
  });

  it('allows SSH only to one server', () => {
    expect(sshAllowed(mongo())).toBe(true);
    expect(sshAllowed(mongo({ mongoMode: 'replicaSet' }))).toBe(false);
    expect(sshAllowed(mongo({ mongoMode: 'srv' }))).toBe(false);
    expect(toInput(mongo({ mongoMode: 'srv', useSsh: true })).ssh).toBeUndefined();
  });

  it('blocks a member list that cannot be read', () => {
    expect(problemsOf(mongo({ mongoMode: 'replicaSet', mongoNodes: 'b:x' }))).toContain(
      'mongo-node-invalid',
    );
    expect(problemsOf(mongo({ mongoMode: 'direct', mongoNodes: 'b:x' }))).toEqual([]);
    for (const problem of [
      'mongo-node-invalid',
      'mongo-too-many-nodes',
      'mongo-srv-port',
      'mongo-name-invalid',
      'mongo-ssh-topology',
    ] as const) {
      expect(en[PROBLEM_MESSAGES[problem]]).toBeTruthy();
    }
  });

  it('fills the MongoDB fields from a URL, and resets them for another one', () => {
    const state = fields();
    const parsed = parseConnectionUrl('mongodb+srv://u:p@c.x.net/logs?authSource=admin');
    if (!parsed.ok) {
      throw new Error('URL');
    }
    applyUrl(state, parsed.value);
    expect(state).toMatchObject({
      driver: 'mongodb',
      host: 'c.x.net',
      port: '',
      mongoMode: 'srv',
      authSource: 'admin',
      sslMode: 'verify-full',
      password: 'p',
    });
    const plain = parseConnectionUrl('postgres://h/db');
    if (!plain.ok) {
      throw new Error('URL');
    }
    applyUrl(state, plain.value);
    expect(state).toMatchObject({ driver: 'postgres', mongoMode: 'direct', authSource: '' });
  });
});

describe('Kafka registry field (V13.34)', () => {
  const kafka = (overrides: Partial<FormFields> = {}): FormFields =>
    fields({ driver: 'kafka', host: 'b:9092', ...overrides });

  it('blocks an address that is not http(s), with a message in both languages', () => {
    expect(problemsOf(kafka({ kafkaRegistry: 'registry:8081' }))).toContain(
      'kafka-registry-invalid',
    );
    expect(problemsOf(kafka({ kafkaRegistry: 'http://registry:8081' }))).not.toContain(
      'kafka-registry-invalid',
    );
    expect(problemsOf(kafka())).not.toContain('kafka-registry-invalid');
    expect(en[PROBLEM_MESSAGES['kafka-registry-invalid']]).toBeTruthy();
    expect(ru[PROBLEM_MESSAGES['kafka-registry-invalid']]).toBeTruthy();
  });

  it('puts the saved registry into the fields and sends it back', () => {
    const state = fieldsFrom({
      input: {
        name: 'K',
        driver: 'kafka',
        host: 'b',
        kafka: { sasl: 'none', registry: 'http://r' },
      },
      hasStoredPassword: false,
      storedSsh: [],
      drivers: [],
    });
    expect(state.kafkaRegistry).toBe('http://r');
    expect(toInput({ ...state, name: 'K' })).toMatchObject({
      kafka: { sasl: 'none', registry: 'http://r' },
    });
  });
});

describe('Kafka registry sign-in fields (V13.41)', () => {
  const kafka = (overrides: Partial<FormFields> = {}): FormFields =>
    fields({ driver: 'kafka', host: 'b:9092', kafkaRegistry: 'https://r', ...overrides });

  it('sends nothing extra while the registry follows the connection', () => {
    expect(toKafka(kafka({ kafkaRegistryUser: 'ignored' }))).toEqual({
      sasl: 'none',
      registry: 'https://r',
    });
    expect(toDraft(kafka()).registrySecret).toBeUndefined();
  });

  it('sends a user of its own, trimmed, for Basic, and the token choice for Bearer', () => {
    expect(toKafka(kafka({ kafkaRegistryAuth: 'basic', kafkaRegistryUser: ' reg ' }))).toEqual({
      sasl: 'none',
      registry: 'https://r',
      registryAuth: 'basic',
      registryUser: 'reg',
    });
    expect(toKafka(kafka({ kafkaRegistryAuth: 'bearer', kafkaRegistryUser: 'ignored' }))).toEqual({
      sasl: 'none',
      registry: 'https://r',
      registryAuth: 'bearer',
    });
  });

  it('forgets the sign-in of its own when there is no registry', () => {
    expect(toKafka(kafka({ kafkaRegistry: '', kafkaRegistryAuth: 'bearer' }))).toBeUndefined();
    expect(
      toKafka(kafka({ kafkaRegistry: ' ', kafkaSasl: 'plain', kafkaRegistryAuth: 'basic' })),
    ).toEqual({ sasl: 'plain' });
  });

  it('asks for the user of Basic, in both languages', () => {
    expect(problemsOf(kafka({ kafkaRegistryAuth: 'basic' }))).toContain(
      'kafka-registry-user-missing',
    );
    expect(problemsOf(kafka({ kafkaRegistryAuth: 'basic', kafkaRegistryUser: ' ' }))).toContain(
      'kafka-registry-user-missing',
    );
    expect(problemsOf(kafka({ kafkaRegistryAuth: 'basic', kafkaRegistryUser: 'u' }))).not.toContain(
      'kafka-registry-user-missing',
    );
    expect(problemsOf(kafka({ kafkaRegistryAuth: 'bearer' }))).not.toContain(
      'kafka-registry-user-missing',
    );
    expect(en[PROBLEM_MESSAGES['kafka-registry-user-missing']]).toBeTruthy();
    expect(ru[PROBLEM_MESSAGES['kafka-registry-user-missing']]).toBeTruthy();
  });

  it('sends the secret in the draft only for a sign-in of its own', () => {
    const typed = { value: 's3', touched: true, erase: false };
    expect(
      toDraft(kafka({ kafkaRegistryAuth: 'bearer', kafkaRegistrySecret: typed })).registrySecret,
    ).toEqual({ kind: 'set', value: 's3' });
    expect(
      toDraft(
        kafka({
          kafkaRegistryAuth: 'basic',
          kafkaRegistryUser: 'u',
          kafkaRegistrySecret: { value: '', touched: false, erase: true },
        }),
      ).registrySecret,
    ).toEqual({ kind: 'clear' });
    expect(
      toDraft(kafka({ kafkaRegistryAuth: 'basic', kafkaRegistryUser: 'u' })).registrySecret,
    ).toEqual({ kind: 'keep' });
    expect(toDraft(kafka({ kafkaRegistry: '', kafkaRegistryAuth: 'bearer' })).registrySecret).toBe(
      undefined,
    );
  });

  it('puts the saved sign-in into the fields and never the secret', () => {
    const state = fieldsFrom({
      input: {
        name: 'K',
        driver: 'kafka',
        host: 'b',
        kafka: {
          sasl: 'none',
          registry: 'http://r',
          registryAuth: 'basic',
          registryUser: 'reg',
        },
      },
      hasStoredPassword: false,
      hasStoredRegistrySecret: true,
      storedSsh: [],
      drivers: [],
    });
    expect(state.kafkaRegistryAuth).toBe('basic');
    expect(state.kafkaRegistryUser).toBe('reg');
    expect(state.kafkaRegistrySecret).toEqual({ value: '', touched: false, erase: false });
    const plain = fieldsFrom({
      input: {
        name: 'K',
        driver: 'kafka',
        host: 'b',
        kafka: { sasl: 'none', registry: 'http://r' },
      },
      hasStoredPassword: false,
      storedSsh: [],
      drivers: [],
    });
    expect(plain.kafkaRegistryAuth).toBe('connection');
    expect(plain.kafkaRegistryUser).toBe('');
  });
});

describe('Elasticsearch fields (V7.8)', () => {
  const elastic = (overrides: Partial<FormFields> = {}): FormFields =>
    fields({
      driver: 'elasticsearch',
      port: '9200',
      user: 'elastic',
      database: 'ignored',
      ...overrides,
    });

  it('sends nothing for a user and password at the root', () => {
    expect(toElastic(elastic())).toBeUndefined();
    expect(toElastic(fields({ elasticAuth: 'apiKey' }))).toBeUndefined();
    expect(toInput(elastic())).toMatchObject({ user: 'elastic' });
    expect(toInput(elastic())).not.toHaveProperty('database');
  });

  it('sends an API key sign-in without the user, and a trimmed path', () => {
    expect(toElastic(elastic({ elasticAuth: 'apiKey', elasticPrefix: ' /es ' }))).toEqual({
      auth: 'apiKey',
      pathPrefix: '/es',
    });
    expect(toInput(elastic({ elasticAuth: 'apiKey' }))).not.toHaveProperty('user');
  });

  it('blocks a path that is not one, and fills the fields from a URL', () => {
    expect(problemsOf(elastic({ elasticPrefix: 'es' }))).toContain('elastic-prefix-invalid');
    expect(en[PROBLEM_MESSAGES['elastic-prefix-invalid']]).toBeTruthy();
    const state = fields();
    const parsed = parseConnectionUrl('elasticsearch+https://u:p@h/es');
    if (!parsed.ok) {
      throw new Error('URL');
    }
    applyUrl(state, parsed.value);
    expect(state).toMatchObject({
      driver: 'elasticsearch',
      elasticPrefix: '/es',
      sslMode: 'verify-full',
      port: '443',
    });
  });
});

describe('socket and proxy fields (V10.2.5)', () => {
  it('sends a socket for MySQL, PostgreSQL and Redis only', () => {
    expect(toInput(fields({ socket: ' /run/mysqld.sock ' })).socket).toBe('/run/mysqld.sock');
    expect(toInput(fields({ driver: 'postgres', socket: '/run/postgresql' })).socket).toBe(
      '/run/postgresql',
    );
    expect(toInput(fields({ driver: 'redis', socket: '/run/redis.sock' })).socket).toBe(
      '/run/redis.sock',
    );
    expect(toInput(fields({ driver: 'mssql', socket: '/run/x.sock' })).socket).toBeUndefined();
    expect(toInput(fields({ socket: '  ' })).socket).toBeUndefined();
  });

  it('lets a socket stand in for the host', () => {
    expect(problemsOf(fields({ host: '', socket: '/run/mysqld.sock' }))).toEqual([]);
    expect(problemsOf(fields({ host: '' }))).toContain('host-empty');
  });

  it('refuses a socket together with SSH or a proxy', () => {
    expect(
      problemsOf(fields({ socket: '/run/mysqld.sock', useProxy: true, proxyHost: 'p' })),
    ).toContain('socket-with-tunnel');
  });

  it('sends the proxy only while it is on, with its port and user when given', () => {
    expect(toInput(fields({ proxyHost: 'p' })).proxy).toBeUndefined();
    expect(
      toInput(fields({ useProxy: true, proxyKind: 'http', proxyHost: ' p ', proxyPort: '3128' }))
        .proxy,
    ).toEqual({ kind: 'http', host: 'p', port: 3128 });
    expect(toInput(fields({ useProxy: true, proxyHost: 'p', proxyUser: ' me ' })).proxy).toEqual({
      kind: 'socks5',
      host: 'p',
      user: 'me',
    });
    expect(toProxy(fields({ driver: 'sqlite', useProxy: true, proxyHost: 'p' }))).toBeUndefined();
  });

  it('checks the proxy host and the port text', () => {
    expect(problemsOf(fields({ useProxy: true }))).toContain('proxy-host-empty');
    expect(problemsOf(fields({ useProxy: true, proxyHost: 'p', proxyPort: 'abc' }))).toContain(
      'proxy-port-invalid',
    );
    expect(problemsOf(fields({ useProxy: true, proxyHost: 'p', proxyPort: '99999' }))).toContain(
      'proxy-port-invalid',
    );
    expect(problemsOf(fields({ useProxy: false, proxyPort: 'abc' }))).toEqual([]);
  });

  it('sends what to do with the proxy password only when there is a proxy', () => {
    const typed = fields({
      useProxy: true,
      proxyHost: 'p',
      proxyPassword: { value: 'secret', touched: true, erase: false },
    });
    expect(toDraft(typed).proxyPassword).toEqual({ kind: 'set', value: 'secret' });
    expect(toDraft(fields({ useProxy: true, proxyHost: 'p' })).proxyPassword).toEqual({
      kind: 'keep',
    });
    expect(toDraft(fields()).proxyPassword).toBeUndefined();
  });

  it('reads socket and proxy back from a stored connection', () => {
    const read = fieldsFrom({
      input: {
        name: 'x',
        driver: 'mysql',
        socket: '/run/mysqld.sock',
        proxy: { kind: 'http', host: 'p', port: 3128, user: 'me' },
      },
      hasStoredPassword: false,
      storedSsh: [],
      projects: [],
      folders: [],
      drivers: [],
    });
    expect(read).toMatchObject({
      socket: '/run/mysqld.sock',
      useProxy: true,
      proxyKind: 'http',
      proxyHost: 'p',
      proxyPort: '3128',
      proxyUser: 'me',
    });
  });
});

describe('default ports (V15.1)', () => {
  it('leaves a hop on the usual SSH port without a port when saved, and shows 22 when read back', () => {
    const hop = { ...newHopFields('h'), host: 'srv', user: 'me' };
    expect(hop.port).toBe('22');
    expect(toHop(hop)).not.toHaveProperty('port');
    expect(toHop({ ...hop, port: '2222' })).toMatchObject({ port: 2222 });
    expect(hopFieldsFrom({ id: 'h', host: 'srv', user: 'me', auth: 'password' }).port).toBe('22');
  });

  it('keeps an emptied port blank and a wrong one a problem', () => {
    const hop = { ...newHopFields('h'), host: 'srv', user: 'me', port: '' };
    expect(toHop(hop)).not.toHaveProperty('port');
    expect(hopProblemsOf({ ...hop, port: 'x' })).toContain('ssh-port-invalid');
  });

  it('starts a proxy on the port of its kind and drops that port when saved', () => {
    expect(
      fieldsFrom({
        input: { name: '', driver: 'mysql', host: 'h', port: 1 },
        hasStoredPassword: false,
        storedSsh: [],
        drivers: [],
      }).proxyPort,
    ).toBe('1080');
    expect(
      toProxy(fields({ useProxy: true, proxyHost: 'p', proxyKind: 'socks5', proxyPort: '1080' })),
    ).not.toHaveProperty('port');
    expect(
      toProxy(fields({ useProxy: true, proxyHost: 'p', proxyKind: 'http', proxyPort: '1080' })),
    ).toMatchObject({ port: 1080 });
  });

  it('moves a default proxy port along with the kind, and leaves a typed one', () => {
    expect(proxyPortAfterKind('socks5', 'http', '1080')).toBe('8080');
    expect(proxyPortAfterKind('http', 'socks5', ' 8080 ')).toBe('1080');
    expect(proxyPortAfterKind('socks5', 'http', '')).toBe('8080');
    expect(proxyPortAfterKind('socks5', 'http', '3128')).toBe('3128');
  });
});

describe('filling a tunnel from a saved server (V15.1)', () => {
  const server = {
    id: 's1',
    name: 'Prod',
    ssh: {
      id: 'own',
      host: 'prod',
      port: 2200,
      user: 'deploy',
      auth: 'key' as const,
      keyFile: '/k',
      jumps: [{ id: 'j', host: 'gate', user: 'g', auth: 'agent' as const }],
    },
    proxy: { kind: 'http' as const, host: 'px', user: 'u' },
  };
  const choice = {
    server,
    storedSsh: [{ hopId: 'own', password: false, passphrase: true }],
    proxyPassword: true,
  };

  it('copies the server, its jumps and proxy under new ids and remembers where from', () => {
    const form = fields({ useSsh: true, ssh: newHopFields('old'), jumps: [newHopFields('oldj')] });
    const links: ServerLinks = { hops: { old: { serverId: 'x', hopId: 'y' } } };
    applyServer(form, links, choice, true);
    expect(form.ssh).toMatchObject({
      host: 'prod',
      port: '2200',
      user: 'deploy',
      auth: 'key',
      keyFile: '/k',
    });
    expect(form.ssh.id).not.toBe('own');
    expect(form.jumps.map((hop) => hop.host)).toEqual(['gate']);
    expect(links.hops).toEqual({
      [form.ssh.id]: { serverId: 's1', hopId: 'own' },
      [form.jumps[0]?.id ?? '']: { serverId: 's1', hopId: 'j' },
    });
    expect(form).toMatchObject({
      useProxy: true,
      proxyKind: 'http',
      proxyHost: 'px',
      proxyPort: '8080',
      proxyUser: 'u',
    });
    expect(links.proxy).toBe('s1');
  });

  it('leaves the proxy alone when asked to, or when the server has none', () => {
    const a = fields({ useProxy: false });
    applyServer(a, { hops: {} }, choice, false);
    expect(a.useProxy).toBe(false);
    const b = fields({ useProxy: true, proxyHost: 'mine' });
    const links: ServerLinks = { hops: {} };
    applyServer(b, links, { ...choice, server: { ...server, proxy: undefined } }, true);
    expect(b.proxyHost).toBe('mine');
    expect(links.proxy).toBeUndefined();
  });

  it('fills one jump with the server itself, not its jumps', () => {
    const form = fields({ jumps: [newHopFields('a'), newHopFields('b')] });
    const links: ServerLinks = { hops: { a: { serverId: 'x', hopId: 'y' } } };
    applyServerToJump(form, links, 0, choice);
    expect(form.jumps).toHaveLength(2);
    expect(form.jumps[0]).toMatchObject({ host: 'prod', user: 'deploy' });
    expect(form.jumps[1]?.id).toBe('b');
    expect(links.hops.a).toBeUndefined();
    expect(Object.values(links.hops)).toEqual([{ serverId: 's1', hopId: 'own' }]);
    applyServerToJump(form, links, 9, choice);
    expect(form.jumps).toHaveLength(2);
  });

  it('tells which secrets the server has, only for hops filled from it', () => {
    const links: ServerLinks = {
      hops: { h1: { serverId: 's1', hopId: 'own' }, h2: { serverId: 'gone', hopId: 'z' } },
    };
    expect(serverStoredFor(links, [choice], 'h1')).toEqual({ password: false, passphrase: true });
    expect(serverStoredFor(links, [choice], 'h2')).toEqual({ password: false, passphrase: false });
    expect(serverStoredFor(links, undefined, 'h1')).toEqual({ password: false, passphrase: false });
    expect(serverStoredFor(links, [choice], 'free')).toBeUndefined();
  });

  it('sends the links in the draft, and the proxy link only while a proxy is on', () => {
    const form = fields({
      useSsh: true,
      ssh: { ...newHopFields('h1'), host: 'prod', user: 'me' },
      useProxy: true,
      proxyHost: 'px',
    });
    const links: ServerLinks = { hops: { h1: { serverId: 's1', hopId: 'own' } }, proxy: 's1' };
    const draft = toDraft(form, links);
    expect(draft.ssh?.[0]?.fromServer).toEqual({ serverId: 's1', hopId: 'own' });
    expect(draft.proxyFromServer).toBe('s1');
    expect(toDraft({ ...form, useProxy: false }, links)).not.toHaveProperty('proxyFromServer');
    expect(toDraft(form).ssh?.[0]).not.toHaveProperty('fromServer');
  });
});

describe('which saved servers a hop may pick (V15.4)', () => {
  const choice = (id: string) => ({
    server: { id, name: id, ssh: { id: `${id}h`, host: id, user: 'u', auth: 'password' as const } },
    storedSsh: [],
    proxyPassword: false,
  });
  const all = [choice('a'), choice('b'), choice('c')];
  const ids = (list: { server: { id: string } }[]) => list.map((entry) => entry.server.id);

  it('leaves out what another hop already uses, and keeps the hop its own', () => {
    const links: ServerLinks = {
      hops: { h1: { serverId: 'a', hopId: 'x' }, h2: { serverId: 'b', hopId: 'y' } },
    };
    expect(ids(availableServers(all, links, 'h1'))).toEqual(['a', 'c']);
    expect(ids(availableServers(all, links, 'h3'))).toEqual(['c']);
  });

  it('never offers the server being edited', () => {
    expect(ids(availableServers(all, { hops: {} }, 'h1', 'b'))).toEqual(['a', 'c']);
  });

  it('keeps the server of a hop whose neighbours came from the same server', () => {
    const links: ServerLinks = {
      hops: { m: { serverId: 'a', hopId: 'x' }, j: { serverId: 'a', hopId: 'z' } },
    };
    expect(ids(availableServers(all, links, 'm'))).toEqual(['a', 'b', 'c']);
  });

  it('offers nothing without servers', () => {
    expect(availableServers(undefined, { hops: {} }, 'h1')).toEqual([]);
  });
});
