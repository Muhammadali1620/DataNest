// The command-line client of a connection (V10.2.6): `mysql`, `psql`, `sqlite3`,
// `sqlcmd`, `clickhouse client`, `sql` (SQLcl), `redis-cli` or `mongosh`, with the
// arguments that reach the same server. A password goes in an environment variable the
// client reads — never on the command line, which other users of the machine can see —
// or the client asks for it itself.

import { existsSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import {
  type ConnectionConfig,
  DEFAULT_PORTS,
  effectivePort,
  redisModeOf,
  mongoModeOf,
} from '../shared/connection';

export interface CliCommand {
  /** The program, as found on the PATH. */
  readonly program: string;
  readonly args: readonly string[];
  /** Variables for the client's process only; the password among them when it reads one. */
  readonly env: Readonly<Record<string, string>>;
  /** True when the client asks for the password itself. */
  readonly asksPassword: boolean;
}

/** Where the client should connect: the server, or a local tunnel port in front of it. */
export interface CliEndpoint {
  readonly host: string;
  readonly port: number;
}

/** Programs to look for, in order: the first one on the PATH is used. */
export const CLI_PROGRAMS: Readonly<Record<ConnectionConfig['driver'], readonly string[]>> = {
  mysql: ['mysql', 'mariadb'],
  postgres: ['psql'],
  sqlite: ['sqlite3'],
  // Reached over HTTP; sqlite3 cannot open a remote database.
  libsql: [],
  // Flux and InfluxQL go through the HTTP API; the `influx` CLI wants its own config.
  influxdb: [],
  // Neo4j's cypher-shell speaks Bolt, not the HTTP port we use.
  neo4j: [],
  // cqlsh takes the password only as an argument or from a file of its own; neither is safe here.
  cassandra: [],
  // Loki's `logcli` takes its settings from the environment, not from arguments we could pass safely.
  loki: [],
  mssql: ['sqlcmd'],
  clickhouse: ['clickhouse-client', 'clickhouse'],
  oracle: ['sql', 'sqlplus'],
  plugin: [],
  redis: ['redis-cli', 'valkey-cli'],
  mongodb: ['mongosh'],
  elasticsearch: [],
  // Reached over HTTP; `etcdctl` speaks gRPC and has other options.
  etcd: [],
  // Reached through the client protocol; the console tools take other options.
  kafka: [],
  // Reached over the management HTTP API; `rabbitmqadmin` takes other options.
  rabbitmq: [],
  // Reached with its own binary protocol; `zkCli.sh` is a script of the server's package.
  zookeeper: [],
};

/** The program's path, looked up like a shell would; undefined when it is not installed. */
export function findOnPath(
  program: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
): string | undefined {
  const path = env.PATH ?? env.Path ?? '';
  const extensions =
    platform === 'win32'
      ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter((ext) => ext !== '')
      : [''];
  // The platform's own rules, not the host's: tests check Windows lookups on Linux.
  const paths = platform === 'win32' ? win32 : posix;
  for (const dir of path.split(paths.delimiter)) {
    if (dir === '') {
      continue;
    }
    for (const extension of extensions) {
      const candidate = paths.join(dir, `${program}${extension}`);
      if (exists(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

/**
 * The command for a connection, given the program to run, where to reach the server and
 * its password. Undefined for a kind of database that has no such client.
 */
export function cliCommand(
  config: ConnectionConfig,
  program: string,
  endpoint: CliEndpoint | undefined,
  password: string | undefined,
): CliCommand | undefined {
  const host = endpoint?.host ?? config.host ?? 'localhost';
  const port = endpoint?.port ?? effectivePort(config) ?? DEFAULT_PORTS[config.driver];
  const socket = endpoint === undefined ? (config.socket?.trim() ?? '') : '';
  const user = config.user?.trim() ?? '';
  const database = config.database?.trim() ?? '';
  const has = (value: string | undefined): value is string => value !== undefined && value !== '';
  const secret = (name: string): Record<string, string> =>
    has(password) ? { [name]: password } : {};
  switch (config.driver) {
    case 'mysql':
      return {
        program,
        args: [
          ...(socket === '' ? ['--host', host, '--port', String(port)] : ['--socket', socket]),
          ...(user === '' ? [] : ['--user', user]),
          ...(config.ssl === undefined
            ? []
            : [
                '--ssl-mode',
                config.ssl.mode === 'require'
                  ? 'REQUIRED'
                  : config.ssl.mode === 'verify-ca'
                    ? 'VERIFY_CA'
                    : 'VERIFY_IDENTITY',
              ]),
          ...(has(config.ssl?.ca) ? ['--ssl-ca', config.ssl.ca] : []),
          ...(database === '' ? [] : [database]),
        ],
        env: secret('MYSQL_PWD'),
        asksPassword: false,
      };
    case 'postgres':
      return {
        program,
        args: [
          '--host',
          socket === '' ? host : socket,
          '--port',
          String(port),
          ...(user === '' ? [] : ['--username', user]),
          '--dbname',
          database === '' ? 'postgres' : database,
        ],
        env: {
          ...secret('PGPASSWORD'),
          ...(config.ssl === undefined ? {} : { PGSSLMODE: config.ssl.mode }),
          ...(has(config.ssl?.ca) ? { PGSSLROOTCERT: config.ssl.ca } : {}),
        },
        asksPassword: false,
      };
    case 'sqlite':
      return { program, args: [config.file ?? ''], env: {}, asksPassword: false };
    case 'mssql': {
      // `srv\SQLEXPRESS`, as the driver takes it: a port wins over the instance name.
      const slash = host.indexOf('\\');
      const server = slash < 0 ? host : host.slice(0, slash);
      const named = slash >= 0 && endpoint === undefined && config.port === undefined;
      return {
        program,
        args: [
          '-S',
          named ? host : `${server},${port}`,
          ...(user === '' ? [] : ['-U', user]),
          ...(database === '' ? [] : ['-d', database]),
          ...(config.ssl === undefined ? [] : ['-N']),
          ...(config.ssl !== undefined && config.ssl.mode !== 'verify-full' ? ['-C'] : []),
        ],
        env: secret('SQLCMDPASSWORD'),
        asksPassword: false,
      };
    }
    case 'clickhouse':
      // The client speaks the native protocol, not HTTP: its port is the server's default. A
      // tunnel or proxy leads to the HTTP port only, and without it the client would end up at
      // whatever ClickHouse runs on this machine.
      if (endpoint !== undefined) {
        return undefined;
      }
      return {
        program,
        args: [
          ...(program.endsWith('clickhouse') || program.endsWith('clickhouse.exe')
            ? ['client']
            : []),
          '--host',
          host,
          ...(user === '' ? [] : ['--user', user]),
          ...(database === '' ? [] : ['--database', database]),
          ...(config.ssl === undefined ? [] : ['--secure']),
        ],
        env: secret('CLICKHOUSE_PASSWORD'),
        asksPassword: false,
      };
    case 'oracle':
      // SQLcl and SQL*Plus take no password from the environment: they ask.
      return {
        program,
        args: [`${user}@//${host}:${port}${database === '' ? '' : `/${database}`}`],
        env: {},
        asksPassword: true,
      };
    case 'redis':
      if (redisModeOf(config) !== 'standalone') {
        return undefined;
      }
      return {
        program,
        args: [
          ...(socket === '' ? ['-h', host, '-p', String(port)] : ['-s', socket]),
          ...(user === '' ? [] : ['--user', user]),
          ...(database === '' || database === '0' ? [] : ['-n', database]),
          ...(config.ssl === undefined ? [] : ['--tls']),
          ...(has(config.ssl?.ca) ? ['--cacert', config.ssl.ca] : []),
        ],
        env: secret('REDISCLI_AUTH'),
        asksPassword: false,
      };
    case 'mongodb': {
      if (mongoModeOf(config) !== 'direct') {
        return undefined;
      }
      const path = database === '' ? '' : `/${encodeURIComponent(database)}`;
      return {
        program,
        args: [
          `mongodb://${host}:${port}${path}`,
          ...(user === '' ? [] : ['--username', user]),
          ...(has(config.mongo?.authSource)
            ? ['--authenticationDatabase', config.mongo.authSource]
            : []),
          ...(config.ssl === undefined ? [] : ['--tls']),
        ],
        env: {},
        // mongosh asks for the password when a user is given without one.
        asksPassword: user !== '',
      };
    }
    case 'plugin':
    case 'libsql':
    case 'influxdb':
    case 'neo4j':
    case 'cassandra':
    case 'loki':
    case 'elasticsearch':
    case 'etcd':
    case 'kafka':
    case 'rabbitmq':
    case 'zookeeper':
      return undefined;
  }
}
