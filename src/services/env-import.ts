// Finding connections in .env files: URLs (`DATABASE_URL=postgres://…`) and groups of
// separate variables (`DB_HOST`, `DB_PORT`, … or libpq's `PGHOST`, …). Pure: the
// editor integration reads the files and asks which candidates to add.

import { type ConnectionInput, type DriverId, isFileDriver } from '../shared/connection';
import { parseConnectionUrl, suggestedName, urlDriver } from '../shared/connection-url';
import { parseElasticHttpUrl } from '../shared/elastic-url';

const KEY = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

/** Replaces `${NAME}`, `${NAME:-fallback}` and `$NAME` with values defined in the file. */
function expand(value: string, vars: ReadonlyMap<string, string>, depth = 0): string {
  if (depth > 10) {
    return value;
  }
  return value.replace(
    /\\\$|\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?-([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (match, braced: string | undefined, fallback: string | undefined, bare: string | undefined) => {
      if (match === '\\$') {
        return '$';
      }
      const name = braced ?? bare ?? '';
      const found = vars.get(name);
      if (found !== undefined && found !== '') {
        return expand(found, vars, depth + 1);
      }
      return fallback === undefined ? '' : expand(fallback, vars, depth + 1);
    },
  );
}

const DOUBLE_ESCAPES: Readonly<Record<string, string>> = {
  n: '\n',
  r: '\r',
  t: '\t',
  '"': '"',
  '\\': '\\',
};

/**
 * Reads a .env file the way the common loaders do: `KEY=value`, `export KEY=…`,
 * comments, single, double and backtick quotes (which may span lines), escapes in
 * double quotes, and `${VAR}` expansion everywhere but in single quotes.
 */
export function parseDotenv(text: string): Map<string, string> {
  const raw = new Map<string, { value: string; expand: boolean }>();
  const source = text.replace(/\r\n?/g, '\n');
  let index = 0;
  while (index < source.length) {
    const lineEnd = source.indexOf('\n', index);
    const line = source.slice(index, lineEnd === -1 ? source.length : lineEnd);
    const next = lineEnd === -1 ? source.length : lineEnd + 1;
    const match = /^\s*(?:export\s+)?([^=\s#]+)\s*=\s*/.exec(line);
    if (match === null || !KEY.test(match[1] ?? '')) {
      index = next;
      continue;
    }
    const key = match[1] ?? '';
    const valueStart = index + match[0].length;
    const quote = source[valueStart];
    if (quote === '"' || quote === "'" || quote === '`') {
      let end = valueStart + 1;
      let value = '';
      while (end < source.length && source[end] !== quote) {
        const char = source[end] ?? '';
        if (quote === '"' && char === '\\' && end + 1 < source.length) {
          const escaped = source[end + 1] ?? '';
          value += DOUBLE_ESCAPES[escaped] ?? `\\${escaped}`;
          end += 2;
          continue;
        }
        value += char;
        end += 1;
      }
      raw.set(key, { value, expand: quote !== "'" });
      const after = source.indexOf('\n', end);
      index = after === -1 ? source.length : after + 1;
      continue;
    }
    const rest = line.slice(match[0].length);
    // An unquoted value ends at a comment that follows whitespace.
    const comment = rest.search(/\s#/);
    const value = (comment === -1 ? rest : rest.slice(0, comment)).trim();
    raw.set(key, { value: value.startsWith('#') ? '' : value, expand: true });
    index = next;
  }
  const plain = new Map([...raw].map(([key, entry]) => [key, entry.value]));
  return new Map(
    [...raw].map(([key, entry]) => [key, entry.expand ? expand(entry.value, plain) : entry.value]),
  );
}

export interface EnvCandidate {
  readonly input: ConnectionInput;
  readonly password?: string;
  /** The variable (or group, like `DB_*`) it came from. */
  readonly source: string;
}

const SUFFIXES = {
  host: ['HOST', 'HOSTNAME', 'SERVER'],
  port: ['PORT'],
  user: ['USER', 'USERNAME', 'LOGIN'],
  password: ['PASSWORD', 'PASS', 'PWD'],
  database: ['NAME', 'DATABASE', 'DB', 'DBNAME'],
  driver: ['CONNECTION', 'DRIVER', 'ENGINE', 'TYPE', 'DIALECT', 'CLIENT'],
} as const;

function driverFromWord(word: string): DriverId | undefined {
  const text = word.toLowerCase();
  if (text.includes('sqlite')) {
    return 'sqlite';
  }
  // CockroachDB and YugabyteDB speak PostgreSQL's protocol, TiDB MySQL's (V6.5).
  if (/postgres|pgsql|cockroach|yugabyte|(^|[^a-z])pg([^a-z]|$)/.test(text)) {
    return 'postgres';
  }
  if (/mysql|maria|tidb/.test(text)) {
    return 'mysql';
  }
  // Laravel says `sqlsrv`, Prisma and JDBC `sqlserver`.
  if (/sqlsrv|sqlserver|mssql/.test(text)) {
    return 'mssql';
  }
  if (text.includes('clickhouse')) {
    return 'clickhouse';
  }
  // Laravel's Oracle package says `oracle`, PHP's extension `oci8`.
  if (/oracle|oci8/.test(text)) {
    return 'oracle';
  }
  // Laravel's REDIS_CLIENT says `phpredis` or `predis`; Valkey is a Redis fork (V7.1).
  if (/redis|valkey/.test(text)) {
    return 'redis';
  }
  // Laravel's MongoDB package says `mongodb`; Node apps name their variables MONGO_* (V7.5).
  if (text.includes('mongo')) {
    return 'mongodb';
  }
  if (/elastic|opensearch/.test(text)) {
    return 'elasticsearch';
  }
  return undefined;
}

/** A group of separate variables sharing a prefix: `DB_HOST`, `DB_PORT`, `DB_USER`, … */
function fromGroup(prefix: string, vars: ReadonlyMap<string, string>): EnvCandidate | undefined {
  const get = (kind: keyof typeof SUFFIXES): string | undefined => {
    for (const suffix of SUFFIXES[kind]) {
      const value = vars.get(`${prefix}${suffix}`)?.trim();
      if (value !== undefined && value !== '') {
        return value;
      }
    }
    return undefined;
  };
  const host = get('host');
  const portText = get('port');
  const port = portText !== undefined && /^\d+$/.test(portText) ? Number(portText) : undefined;
  const named = get('driver');
  const driver =
    (named === undefined ? undefined : driverFromWord(named)) ??
    driverFromWord(prefix) ??
    (port === 5432 || port === 26257 || port === 5433
      ? 'postgres'
      : port === 3306 || port === 4000
        ? 'mysql'
        : port === 1433
          ? 'mssql'
          : port === 8123
            ? 'clickhouse'
            : port === 1521
              ? 'oracle'
              : port === 6379
                ? 'redis'
                : port === 27_017
                  ? 'mongodb'
                  : port === 9200
                    ? 'elasticsearch'
                    : undefined);
  if (driver === undefined) {
    return undefined;
  }
  const database = get('database');
  const source = `${prefix}*`;
  if (isFileDriver(driver)) {
    // Laravel: DB_CONNECTION=sqlite with the file in DB_DATABASE.
    if (database === undefined) {
      return undefined;
    }
    const input: ConnectionInput = { name: '', driver, file: database };
    return { input: { ...input, name: suggestedName(input) }, source };
  }
  if (host === undefined) {
    return undefined;
  }
  const user = get('user');
  // Laravel writes REDIS_PASSWORD=null for "no password".
  const typed = get('password');
  const password = driver === 'redis' && typed === 'null' ? undefined : typed;
  const input: ConnectionInput = {
    name: '',
    driver,
    host,
    ...(port === undefined || port < 1 || port > 65_535 ? {} : { port }),
    ...(user === undefined ? {} : { user }),
    ...(database === undefined ? {} : { database }),
  };
  return {
    input: { ...input, name: suggestedName(input) },
    ...(password === undefined ? {} : { password }),
    source,
  };
}

/** Two candidates for the same place are one: a URL and the variables it was built from. */
function identity(input: ConnectionInput): string {
  return JSON.stringify([
    input.driver,
    input.host?.toLowerCase(),
    input.port,
    input.user,
    input.database,
    input.file,
  ]);
}

/**
 * Laravel Sail's database services and the variable each one's published port is read
 * from on the host (`'${FORWARD_DB_PORT:-3306}:3306'` in Sail's compose file).
 */
const SAIL_FORWARDS: Readonly<Record<string, string>> = {
  mysql: 'FORWARD_DB_PORT',
  mariadb: 'FORWARD_DB_PORT',
  pgsql: 'FORWARD_DB_PORT',
  redis: 'FORWARD_REDIS_PORT',
  valkey: 'FORWARD_VALKEY_PORT',
  mongodb: 'FORWARD_MONGODB_PORT',
};

const SAIL_FORWARD_KEYS = new Set(Object.values(SAIL_FORWARDS));

/**
 * True when a .env belongs to a Laravel Sail project: it sets one of Sail's forwarded
 * ports, or a compose file next to it builds Sail's runtime (`vendor/laravel/sail`, or
 * the `sail-8.x/app` image after `sail:publish`).
 */
export function isSailProject(
  vars: ReadonlyMap<string, string>,
  composeFiles: readonly string[] = [],
): boolean {
  for (const key of vars.keys()) {
    if (SAIL_FORWARD_KEYS.has(key.toUpperCase())) {
      return true;
    }
  }
  return composeFiles.some((text) => /laravel\/sail|\bsail-[\d.]+\/app\b/.test(text));
}

/**
 * True when the editor's extension host runs in a container, where Docker's service
 * names resolve: a dev container, an attached container, or Sail's own app container
 * (which sets `LARAVEL_SAIL=1`).
 */
export function runsInsideContainer(
  remoteName: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return (
    remoteName === 'dev-container' ||
    remoteName === 'attached-container' ||
    env.LARAVEL_SAIL === '1'
  );
}

/** `3307` or `127.0.0.1:3307`, as a compose port mapping takes a forwarded port. */
function forwardedAddress(value: string | undefined): { host: string; port: number } | undefined {
  const match = /^\s*(?:(\d{1,3}(?:\.\d{1,3}){3}):)?(\d{1,5})\s*$/.exec(value ?? '');
  if (match === null) {
    return undefined;
  }
  const port = Number(match[2]);
  if (port < 1 || port > 65_535) {
    return undefined;
  }
  const bound = match[1];
  // Published on every address, the port is reached on the loopback one.
  return { host: bound === undefined || bound === '0.0.0.0' ? '127.0.0.1' : bound, port };
}

/**
 * A connection to one of Sail's services as the host reaches it: `DB_HOST=mysql` only
 * resolves inside Docker's network, so it becomes `127.0.0.1` on the forwarded port, or
 * on the port the .env names (Sail publishes the service's own port by default).
 */
function fromHost(candidate: EnvCandidate, vars: ReadonlyMap<string, string>): EnvCandidate {
  const { input } = candidate;
  const service = input.host?.toLowerCase();
  const forward = service === undefined ? undefined : SAIL_FORWARDS[service];
  if (
    forward === undefined ||
    input.ssh !== undefined ||
    input.mongo?.mode === 'srv' ||
    (input.mongo?.nodes?.length ?? 0) > 0 ||
    (input.redis?.nodes?.length ?? 0) > 0
  ) {
    return candidate;
  }
  const forwarded = forwardedAddress(vars.get(forward));
  const { port: own, ...rest } = input;
  const port = forwarded?.port ?? own;
  return {
    ...candidate,
    // The name stays the one the service gave ("redis", not "127.0.0.1").
    input: {
      ...rest,
      host: forwarded?.host ?? '127.0.0.1',
      ...(port === undefined ? {} : { port }),
    },
    source: `${candidate.source}${forwarded === undefined ? '' : `, ${forward}`} (Laravel Sail)`,
  };
}

export interface EnvImportOptions {
  /**
   * The .env is a Laravel Sail project's and the editor runs on the host: connections
   * to Sail's services go to the ports Docker publishes (V16.1, GitHub issue #1).
   */
  readonly sail?: boolean;
}

/** Every connection a .env file describes, URLs first, in file order. */
export function connectionsFromEnv(
  vars: ReadonlyMap<string, string>,
  options: EnvImportOptions = {},
): EnvCandidate[] {
  const found: EnvCandidate[] = [];
  const seen = new Set<string>();
  const add = (described: EnvCandidate | undefined): void => {
    if (described === undefined) {
      return;
    }
    const candidate = options.sail === true ? fromHost(described, vars) : described;
    const key = identity(candidate.input);
    if (!seen.has(key)) {
      seen.add(key);
      found.push(candidate);
    }
  };
  for (const [key, value] of vars) {
    // ELASTICSEARCH_URL=https://…: the variable's name says what the plain URL is (V7.8).
    if (/ELASTIC|OPENSEARCH/i.test(key) && /^\s*https?:\/\//i.test(value)) {
      const elastic = parseElasticHttpUrl(value);
      if (elastic.ok) {
        add({ ...elastic.value, source: key });
      }
      continue;
    }
    if (urlDriver(value) === undefined) {
      continue;
    }
    const parsed = parseConnectionUrl(value);
    if (parsed.ok) {
      add({ ...parsed.value, source: key });
    }
  }
  const prefixes = new Set<string>();
  for (const key of vars.keys()) {
    const upper = key.toUpperCase();
    for (const suffix of [...SUFFIXES.host, ...SUFFIXES.driver]) {
      if (upper.endsWith(suffix) && upper.length > suffix.length) {
        prefixes.add(key.slice(0, key.length - suffix.length));
      }
    }
  }
  for (const prefix of prefixes) {
    add(fromGroup(prefix, vars));
  }
  return found;
}

/** .env files worth reading: not the templates that hold placeholders. */
export function isEnvFileName(name: string): boolean {
  if (!/^\.env(\..+)?$/.test(name)) {
    return false;
  }
  return !/\.(example|sample|template|dist|defaults|schema)$/i.test(name);
}

/** True when a saved connection already points at the same place. */
export function sameTarget(a: ConnectionInput, b: ConnectionInput): boolean {
  return identity(a) === identity(b);
}
