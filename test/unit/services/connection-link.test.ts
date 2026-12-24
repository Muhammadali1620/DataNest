import { describe, expect, it } from 'vitest';
import { linkKeyOf, serverKeyOf } from '../../../src/services/connection-link';
import type { ConnectionConfig } from '../../../src/shared/connection';

const config: ConnectionConfig = {
  id: 'c',
  name: 'Shop',
  driver: 'mysql',
  host: 'db.example',
  user: 'app',
  database: 'shop',
  options: { connectTimeout: 5, queryTimeout: 30 },
};

describe('linkKeyOf', () => {
  const key = linkKeyOf(config, 0);

  it('does not mind how the connection looks or what is asked before a run', () => {
    const looks: Partial<ConnectionConfig>[] = [
      { name: 'Other' },
      { folder: 'Work/EU' },
      { color: 'red' },
      { production: true },
      { filter: { databases: ['a*'] } },
      { disabled: true },
      { options: { connectTimeout: 5 } },
      { options: { connectTimeout: 5, queryTimeout: 60 } },
    ];
    for (const look of looks) {
      expect(linkKeyOf({ ...config, ...look }, 0)).toBe(key);
    }
  });

  it('changes with everything a session is opened with', () => {
    const changes: Partial<ConnectionConfig>[] = [
      { host: 'other' },
      { port: 3307 },
      { user: 'root' },
      { database: 'archive' },
      { readOnly: true },
      { ssl: { mode: 'require' } },
      { socket: '/run/mysqld.sock' },
      { ssh: { id: 'ssh', host: 'bastion', user: 'u', auth: 'agent' } },
      { options: { connectTimeout: 5, initSql: 'SET @a = 1' } },
    ];
    const keys = changes.map((change) => linkKeyOf({ ...config, ...change }, 0));
    expect(new Set([key, ...keys]).size).toBe(changes.length + 1);
  });

  it('changes with a saved password, which it never holds', () => {
    expect(linkKeyOf(config, 1)).not.toBe(key);
  });

  it('is the same whatever order the fields were written in', () => {
    const turned = Object.fromEntries(Object.entries(config).reverse()) as unknown;
    expect(linkKeyOf(turned as ConnectionConfig, 0)).toBe(key);
  });

  it('reads settings that have no options at all', () => {
    const { options: _options, ...bare } = config;
    expect(linkKeyOf(bare, 0)).toBe(linkKeyOf({ ...bare, options: {} }, 0));
  });
});

describe('serverKeyOf', () => {
  it('is about the place, not about how one signs in there', () => {
    const key = serverKeyOf(config);
    expect(serverKeyOf({ ...config, user: 'root', ssl: { mode: 'require' } })).toBe(key);
    expect(serverKeyOf({ ...config, port: 3306, host: 'DB.example' })).toBe(key);
    expect(serverKeyOf({ ...config, readOnly: true, options: {} })).toBe(key);
    expect(serverKeyOf({ ...config, host: 'other' })).not.toBe(key);
    expect(serverKeyOf({ ...config, port: 3307 })).not.toBe(key);
    expect(serverKeyOf({ ...config, database: 'archive' })).not.toBe(key);
  });

  it('tells the same address behind different SSH servers apart', () => {
    const via = (host: string, port?: number) =>
      serverKeyOf({
        ...config,
        ssh: { id: 'ssh', host, user: 'u', auth: 'agent', ...(port === undefined ? {} : { port }) },
      });
    expect(via('eu')).not.toBe(via('us'));
    expect(via('eu')).toBe(via('eu', 22));
  });
});
