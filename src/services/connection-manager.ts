// Owns live connections: who is connected, which editor holds which session, and
// what happens when a link drops (ARCHITECTURE.md §3). Knows nothing about vscode.

import { type Disposable, toDisposable } from '../core/disposable';
import { DbError, errorMessage, toDbError } from '../core/errors';
import type { Logger } from '../core/logging/logger';
import type {
  ConnectionConfig,
  ConnectionInput,
  ResolvedConnectionConfig,
  SshHopSecrets,
} from '../shared/connection';
import {
  type DriverFamily,
  driverFamily,
  isRemoteFile,
  isSqlDriver,
  optionSupport,
  sshHopsOf,
  type BuiltInSqlDriverId,
  type SqlDriverId,
} from '../shared/connection';
import { setUpSession, setupStatements } from './session-setup';
import type { Driver, Session, TransactionState } from '../drivers/driver';
import type { ElasticDriver, ElasticSession } from '../drivers/elastic-driver';
import type { EtcdDriver, EtcdSession } from '../drivers/etcd-driver';
import type { KafkaDriver, KafkaSession } from '../drivers/kafka-driver';
import type { ZookeeperDriver, ZookeeperSession } from '../drivers/zookeeper-driver';
import type { RabbitDriver, RabbitSession } from '../drivers/rabbitmq-driver';
import type { MongoDriver, MongoSession } from '../drivers/mongo-driver';
import type { RedisDriver, RedisSession } from '../drivers/redis-driver';
import type { ConnectionStore } from './connection-store';
import { linkKeyOf, serverKeyOf } from './connection-link';
import { ManagedSession } from './managed-session';
import { ManagedElasticSession } from './elasticsearch/managed-elastic-session';
import { ManagedEtcdSession } from './etcd/managed-etcd-session';
import { ManagedKafkaSession } from './kafka/managed-kafka-session';
import { ManagedZookeeperSession } from './zookeeper/managed-zookeeper-session';
import { ManagedRabbitSession } from './rabbitmq/managed-rabbit-session';
import { ManagedMongoSession } from './mongodb/managed-mongo-session';
import { ManagedRedisSession } from './redis/managed-redis-session';
import { setUpRedisSession } from './redis/redis-setup';
import {
  type HostKeyCheck,
  type Tunnel,
  type TunnelLease,
  remoteFileSpecOf,
  tunnelKeyOf,
  type TunnelSpec,
  tunnelSpecOf,
} from './tunnels';
import { msg } from '../core/user-message';
import type { SnapshotLease, SnapshotProvider } from './remote-snapshots';
import { checkRemoteWritable, writableFileSession } from './remote-sqlite-open';
import type { ExecOpener } from './shell-types';

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

export interface ConnectionState {
  readonly status: ConnectionStatus;
  /** Short message of the last failure; only with status `error`. */
  readonly error?: string;
}

/** Which connection (and database) a session should talk to. */
export interface SessionTarget {
  readonly connectionId: string;
  /** Overrides the connection's own database, e.g. after switching it in the editor. */
  readonly database?: string;
}

/** The slice of DriverRegistry the manager needs (`DriverRegistry` satisfies it). */
export interface DriverProvider {
  get(id: BuiltInSqlDriverId): Promise<Driver>;
  /** A driver another extension registered (V12.7); needed only by `plugin` connections. */
  getPlugin?(id: string): Promise<Driver>;
  /** Needed only by Redis connections. */
  getRedis?(): Promise<RedisDriver>;
  /** Needed only by MongoDB connections. */
  getMongo?(): Promise<MongoDriver>;
  /** Needed only by Elasticsearch connections. */
  getElastic?(): Promise<ElasticDriver>;
  /** Needed only by etcd connections (V13.19). */
  getEtcd?(): Promise<EtcdDriver>;
  /** Needed only by Kafka connections (V13.23). */
  getKafka?(): Promise<KafkaDriver>;
  /** Needed only by ZooKeeper connections (V13.24). */
  getZookeeper?(): Promise<ZookeeperDriver>;
  /** Needed only by RabbitMQ connections (V13.26). */
  getRabbit?(): Promise<RabbitDriver>;
}

/** The slice of TunnelPool the manager needs. */
export interface TunnelProvider {
  acquire(key: string, spec: TunnelSpec): Promise<TunnelLease>;
  openPrivate(spec: TunnelSpec): Promise<Tunnel>;
}

export interface ConnectionManagerDeps {
  readonly store: ConnectionStore;
  readonly drivers: DriverProvider;
  readonly logger: Logger;
  /** Needed only by connections that go through SSH. */
  readonly tunnels?: TunnelProvider;
  /** Asked before trusting an SSH server's key; without it every key is refused. */
  readonly checkHostKey?: HostKeyCheck;
  /** Copies of SQLite files that live on a server (V12.8); needed only by those connections. */
  readonly snapshots?: SnapshotProvider;
  /** The most a copied file may weigh, asked at connect time so a setting change counts. */
  readonly remoteMaxBytes?: () => number;
  /** Runs the helper that changes a SQLite file on a server (V13.33); needs SSH. */
  readonly execs?: ExecOpener;
}

const REFUSE_HOST_KEY: HostKeyCheck = () => Promise.resolve(false);

/** The most a copy of a remote SQLite file may weigh when nothing says otherwise. */
export const DEFAULT_REMOTE_MAX_BYTES = 512 * 1_048_576;

/** Where a driver should connect instead of the saved host: a local tunnel port. */
interface Endpoint {
  readonly port: number;
}

/** A live session of an owner: SQL, Redis (D81) or MongoDB (D88). */
type Holder =
  | { readonly family: 'sql'; readonly target: SessionTarget; readonly session: ManagedSession }
  | { readonly family: 'redis'; readonly target: SessionTarget; readonly session: RedisSession }
  | { readonly family: 'mongodb'; readonly target: SessionTarget; readonly session: MongoSession }
  | {
      readonly family: 'elasticsearch';
      readonly target: SessionTarget;
      readonly session: ElasticSession;
    }
  | { readonly family: 'etcd'; readonly target: SessionTarget; readonly session: EtcdSession }
  | { readonly family: 'kafka'; readonly target: SessionTarget; readonly session: KafkaSession }
  | {
      readonly family: 'zookeeper';
      readonly target: SessionTarget;
      readonly session: ZookeeperSession;
    }
  | {
      readonly family: 'rabbitmq';
      readonly target: SessionTarget;
      readonly session: RabbitSession;
    };

const DISCONNECTED: ConnectionState = { status: 'disconnected' };

/** A session's transaction changed: a statement opened or ended it, or the session went. */
export interface TransactionChange {
  readonly owner: string;
  readonly connectionId: string;
  readonly state: TransactionState;
  /**
   * Set when the session closed (`closed`) or its link dropped (`lost`) while a
   * transaction was open: the server rolled it back.
   */
  readonly ended?: 'closed' | 'lost';
}

/** The settings a session was opened with, as keys to compare (see connection-link.ts). */
interface OpenedWith {
  readonly link: string;
  readonly server: string;
}

/** An owner whose session was opened before the settings of its connection changed. */
export interface StaleOwner {
  readonly owner: string;
  /** It has a transaction open or failed: closing the session loses its changes. */
  readonly inTransaction: boolean;
  /** Names the settings as they are now, to tell one change of them from the next. */
  readonly settings: string;
}

/** A session on its way: who asked for what, and whether it is still wanted. */
interface Opening {
  readonly target: SessionTarget;
  dropped: boolean;
  session: Promise<Holder> | undefined;
}

/**
 * Sessions are per owner: each SQL editor gets its own, so a slow query in one tab
 * never blocks another. The tree shares one session per connection (owner `tree:<id>`).
 */
export class ConnectionManager implements Disposable {
  private readonly store: ConnectionStore;
  private readonly drivers: DriverProvider;
  private readonly logger: Logger;
  private readonly tunnels: TunnelProvider | undefined;
  private readonly checkHostKey: HostKeyCheck;
  private readonly snapshots: SnapshotProvider | undefined;
  private readonly remoteMaxBytes: () => number;
  private readonly execs: ExecOpener | undefined;
  private readonly holders = new Map<string, Holder>();
  private readonly opening = new Map<string, Opening>();
  private readonly openedWith = new WeakMap<object, OpenedWith>();
  /** Owners in the middle of something that must end on the session it began on. */
  private readonly pins = new Map<string, number>();
  private readonly states = new Map<string, ConnectionState>();
  private readonly listeners = new Set<(connectionId: string) => void>();
  private readonly transactionListeners = new Set<(change: TransactionChange) => void>();
  private disposed = false;

  constructor(deps: ConnectionManagerDeps) {
    this.store = deps.store;
    this.drivers = deps.drivers;
    this.logger = deps.logger.child('connections');
    this.tunnels = deps.tunnels;
    this.checkHostKey = deps.checkHostKey ?? REFUSE_HOST_KEY;
    this.snapshots = deps.snapshots;
    this.remoteMaxBytes = deps.remoteMaxBytes ?? (() => DEFAULT_REMOTE_MAX_BYTES);
    this.execs = deps.execs;
  }

  /**
   * Owner key of the session the tree and completion share. Drivers whose session
   * sees only its own database get one session per database, so browsing does not
   * reconnect on every switch; `disconnect` still closes all of them together.
   */
  static treeOwner(connectionId: string, database?: string): string {
    return database === undefined ? `tree:${connectionId}` : `tree:${connectionId}:${database}`;
  }

  /**
   * Owner key of a session a long task keeps to itself (running a file, a dump),
   * so the task never waits for an editor and an editor never waits for it.
   */
  static taskOwner(name: string): string {
    return `task:${name}`;
  }

  /** Owner key of the session belonging to one SQL editor. */
  static editorOwner(documentUri: string): string {
    return `editor:${documentUri}`;
  }

  getState(connectionId: string): ConnectionState {
    return this.states.get(connectionId) ?? DISCONNECTED;
  }

  /** Fires with the connection id whose state changed. */
  onDidChangeState(listener: (connectionId: string) => void): Disposable {
    this.listeners.add(listener);
    return toDisposable(() => this.listeners.delete(listener));
  }

  /** Fires when the transaction of a session changes (V4.8). */
  onDidChangeTransaction(listener: (change: TransactionChange) => void): Disposable {
    this.transactionListeners.add(listener);
    return toDisposable(() => this.transactionListeners.delete(listener));
  }

  /**
   * The transaction state of an owner's session as the server last reported it;
   * undefined when it holds no session or the driver cannot tell.
   */
  transactionState(owner: string): TransactionState | undefined {
    return transactionOf(this.holders.get(owner));
  }

  /** Owners of a connection whose session has a transaction open or failed. */
  ownersInTransaction(connectionId: string): string[] {
    return [...this.holders.entries()]
      .filter(([, held]) => held.target.connectionId === connectionId)
      .filter(([, held]) => hasTransaction(held))
      .map(([owner]) => owner);
  }

  /** True when the owner's session stands at this very target, so `acquire` parts with nothing. */
  holds(owner: string, target: SessionTarget): boolean {
    const held = this.holders.get(owner);
    return held !== undefined && sameTarget(held.target, target);
  }

  /** The live SQL session of an owner, or undefined when it holds none. */
  sessionOf(owner: string): Session | undefined {
    const held = this.holders.get(owner);
    return held?.family === 'sql' ? held.session : undefined;
  }

  /** The live Redis session of an owner, or undefined when it holds none. */
  redisSessionOf(owner: string): RedisSession | undefined {
    const held = this.holders.get(owner);
    return held?.family === 'redis' ? held.session : undefined;
  }

  /** The live MongoDB session of an owner, or undefined when it holds none. */
  mongoSessionOf(owner: string): MongoSession | undefined {
    const held = this.holders.get(owner);
    return held?.family === 'mongodb' ? held.session : undefined;
  }

  /** The live Elasticsearch session of an owner, or undefined when it holds none. */
  elasticSessionOf(owner: string): ElasticSession | undefined {
    const held = this.holders.get(owner);
    return held?.family === 'elasticsearch' ? held.session : undefined;
  }

  /** The live etcd session of an owner, or undefined when it holds none. */
  etcdSessionOf(owner: string): EtcdSession | undefined {
    const held = this.holders.get(owner);
    return held?.family === 'etcd' ? held.session : undefined;
  }

  /** The live Kafka session of an owner, or undefined when it holds none. */
  kafkaSessionOf(owner: string): KafkaSession | undefined {
    const held = this.holders.get(owner);
    return held?.family === 'kafka' ? held.session : undefined;
  }

  /** The live ZooKeeper session of an owner, or undefined when it holds none. */
  zookeeperSessionOf(owner: string): ZookeeperSession | undefined {
    const held = this.holders.get(owner);
    return held?.family === 'zookeeper' ? held.session : undefined;
  }

  /** The live RabbitMQ session of an owner, or undefined when it holds none. */
  rabbitSessionOf(owner: string): RabbitSession | undefined {
    const held = this.holders.get(owner);
    return held?.family === 'rabbitmq' ? held.session : undefined;
  }

  /** Connection ids that currently hold at least one live session. */
  connectedIds(): string[] {
    return [...new Set([...this.holders.values()].map((held) => held.target.connectionId))];
  }

  /**
   * The session of `owner`, opening it on first use. When the owner already holds a
   * session for a different target, that one is closed first. A session whose link
   * dropped is replaced here, before the next statement — a failed statement is
   * never retried silently, because repeating a write is not safe. So is a session
   * opened before the connection was edited, unless there is work on it to lose.
   */
  async acquire(owner: string, target: SessionTarget): Promise<Session> {
    const held = await this.acquireHolder(owner, target, 'sql');
    if (held.family !== 'sql') {
      throw new DbError('internal', msg('Expected a SQL session'));
    }
    return held.session;
  }

  /** Like `acquire`, for a Redis connection (D81). */
  async acquireRedis(owner: string, target: SessionTarget): Promise<RedisSession> {
    const held = await this.acquireHolder(owner, target, 'redis');
    if (held.family !== 'redis') {
      throw new DbError('internal', msg('Expected a Redis session'));
    }
    return held.session;
  }

  /** Like `acquire`, for a MongoDB connection (D88). */
  async acquireMongo(owner: string, target: SessionTarget): Promise<MongoSession> {
    const held = await this.acquireHolder(owner, target, 'mongodb');
    if (held.family !== 'mongodb') {
      throw new DbError('internal', msg('Expected a MongoDB session'));
    }
    return held.session;
  }

  /** Like `acquire`, for an Elasticsearch connection (V7.8). */
  async acquireElastic(owner: string, target: SessionTarget): Promise<ElasticSession> {
    const held = await this.acquireHolder(owner, target, 'elasticsearch');
    if (held.family !== 'elasticsearch') {
      throw new DbError('internal', msg('Expected an Elasticsearch session'));
    }
    return held.session;
  }

  /** Like `acquire`, for an etcd connection (V13.19). */
  async acquireEtcd(owner: string, target: SessionTarget): Promise<EtcdSession> {
    const held = await this.acquireHolder(owner, target, 'etcd');
    if (held.family !== 'etcd') {
      throw new DbError('internal', msg('Expected an etcd session'));
    }
    return held.session;
  }

  /** Like `acquire`, for a Kafka connection (V13.23). */
  async acquireKafka(owner: string, target: SessionTarget): Promise<KafkaSession> {
    const held = await this.acquireHolder(owner, target, 'kafka');
    if (held.family !== 'kafka') {
      throw new DbError('internal', msg('Expected a Kafka session'));
    }
    return held.session;
  }

  /** Like `acquire`, for a ZooKeeper connection (V13.24). */
  async acquireZookeeper(owner: string, target: SessionTarget): Promise<ZookeeperSession> {
    const held = await this.acquireHolder(owner, target, 'zookeeper');
    if (held.family !== 'zookeeper') {
      throw new DbError('internal', msg('Expected a ZooKeeper session'));
    }
    return held.session;
  }

  /** Like `acquire`, for a RabbitMQ connection (V13.26). */
  async acquireRabbit(owner: string, target: SessionTarget): Promise<RabbitSession> {
    const held = await this.acquireHolder(owner, target, 'rabbitmq');
    if (held.family !== 'rabbitmq') {
      throw new DbError('internal', msg('Expected a RabbitMQ session'));
    }
    return held.session;
  }

  /** What the connection speaks; a SQL command never gets a Redis session, nor the reverse. */
  familyOf(connectionId: string): DriverFamily {
    return driverFamily(this.configOf(connectionId).driver);
  }

  private async acquireHolder(
    owner: string,
    target: SessionTarget,
    family: DriverFamily,
  ): Promise<Holder> {
    if (this.disposed) {
      throw new DbError('internal', msg('The connection manager is disposed'));
    }
    const config = this.configOf(target.connectionId);
    if (config.disabled === true) {
      throw new DbError('permission-denied', msg('Connection "{0}" is disabled', config.name));
    }
    if (driverFamily(config.driver) !== family) {
      throw new DbError('unsupported', familyMismatch(config, family));
    }
    const held = this.holders.get(owner);
    if (held) {
      if (sameTarget(held.target, target) && (!this.isStale(owner) || this.hasWork(owner, held))) {
        return held;
      }
      await this.release(owner);
      // Another caller may have opened the owner's session while this one was closing.
      return await this.acquireHolder(owner, target, family);
    }
    let pending = this.opening.get(owner);
    if (!pending) {
      const started: Opening = { target, dropped: false, session: undefined };
      started.session = this.open(owner, target, () => started.dropped);
      started.session.catch(() => undefined);
      this.opening.set(owner, started);
      pending = started;
    }
    let holder: Holder | undefined;
    try {
      holder = await pending.session;
    } finally {
      if (this.opening.get(owner) === pending) {
        this.opening.delete(owner);
      }
    }
    // Someone else may have been opening the owner's session on another database.
    return holder !== undefined && sameTarget(holder.target, target)
      ? holder
      : await this.acquireHolder(owner, target, family);
  }

  /**
   * True when the owner's session was opened before the settings of its connection (or its
   * saved password) changed: it still talks to the old server, or with the old rights.
   */
  isStale(owner: string): boolean {
    const held = this.holders.get(owner);
    const config = held === undefined ? undefined : this.store.get(held.target.connectionId);
    return (
      held !== undefined &&
      config !== undefined &&
      this.openedWith.get(held.session)?.link !== this.linkOf(config)
    );
  }

  /** The owners of a connection to move to its new settings; those at work are left alone. */
  staleOwners(connectionId: string): StaleOwner[] {
    const config = this.store.get(connectionId);
    if (config === undefined) {
      return [];
    }
    const settings = this.linkOf(config);
    return [...this.holders].flatMap(([owner, held]) => {
      const { connectionId: own } = held.target;
      if (own !== connectionId || !this.isStale(owner) || this.isRunning(owner, held)) {
        return [];
      }
      return [{ owner, inTransaction: hasTransaction(held), settings }];
    });
  }

  /**
   * Which server the owner's session talks to, as a key to compare; undefined when it holds
   * none. Rows read from one server must never be saved to another.
   */
  serverOf(owner: string): string | undefined {
    const held = this.holders.get(owner);
    return held === undefined ? undefined : this.openedWith.get(held.session)?.server;
  }

  /**
   * Keeps the owner on the session it has until the returned function is called, even when
   * the connection is edited meanwhile: the statements of one run must not part ways between
   * two servers. Disconnect still closes it.
   */
  pin(owner: string): () => void {
    this.pins.set(owner, (this.pins.get(owner) ?? 0) + 1);
    let held = true;
    return () => {
      if (!held) {
        return;
      }
      held = false;
      const left = (this.pins.get(owner) ?? 1) - 1;
      if (left === 0) {
        this.pins.delete(owner);
      } else {
        this.pins.set(owner, left);
      }
    };
  }

  private linkOf(config: ConnectionConfig): string {
    return linkKeyOf(config, this.store.secretRevision(config.id));
  }

  private isRunning(owner: string, held: Holder): boolean {
    return this.pins.has(owner) || (held.family === 'sql' && held.session.isBusy);
  }

  private hasWork(owner: string, held: Holder): boolean {
    return this.isRunning(owner, held) || hasTransaction(held);
  }

  /** Gives up a session that is still being opened; it is closed as soon as it is there. */
  private dropOpening(owner: string): void {
    const pending = this.opening.get(owner);
    if (pending !== undefined) {
      pending.dropped = true;
      this.opening.delete(owner);
    }
  }

  /** Opens a session for the tree, so the UI can show a connection as connected. */
  async connect(connectionId: string): Promise<Session> {
    return await this.acquire(ConnectionManager.treeOwner(connectionId), { connectionId });
  }

  /**
   * Connects a connection of either kind, for the tree's Connect command; a Redis
   * connection opens its tree session on the database it names.
   */
  async connectAny(connectionId: string): Promise<void> {
    if (this.familyOf(connectionId) === 'mongodb') {
      await this.acquireMongo(ConnectionManager.treeOwner(connectionId), { connectionId });
      return;
    }
    if (this.familyOf(connectionId) === 'elasticsearch') {
      await this.acquireElastic(ConnectionManager.treeOwner(connectionId), { connectionId });
      return;
    }
    if (this.familyOf(connectionId) === 'etcd') {
      await this.acquireEtcd(ConnectionManager.treeOwner(connectionId), { connectionId });
      return;
    }
    if (this.familyOf(connectionId) === 'kafka') {
      await this.acquireKafka(ConnectionManager.treeOwner(connectionId), { connectionId });
      return;
    }
    if (this.familyOf(connectionId) === 'zookeeper') {
      await this.acquireZookeeper(ConnectionManager.treeOwner(connectionId), { connectionId });
      return;
    }
    if (this.familyOf(connectionId) === 'rabbitmq') {
      await this.acquireRabbit(ConnectionManager.treeOwner(connectionId), { connectionId });
      return;
    }
    if (this.familyOf(connectionId) === 'redis') {
      await this.acquireRedis(
        ConnectionManager.treeOwner(connectionId, redisDatabaseOf(this.configOf(connectionId))),
        {
          connectionId,
        },
      );
      return;
    }
    await this.connect(connectionId);
  }

  /** Closes every session of a connection. Disconnecting an idle connection is a no-op. */
  async disconnect(connectionId: string): Promise<void> {
    for (const [owner, pending] of [...this.opening]) {
      if (pending.target.connectionId === connectionId) {
        this.dropOpening(owner);
      }
    }
    const owners = [...this.holders.entries()]
      .filter(([, held]) => held.target.connectionId === connectionId)
      .map(([owner]) => owner);
    for (const owner of owners) {
      await this.release(owner);
    }
    this.setState(connectionId, DISCONNECTED);
  }

  /** Closes the session of one owner, e.g. when its editor is closed. */
  async release(owner: string): Promise<void> {
    this.dropOpening(owner);
    const held = this.holders.get(owner);
    if (!held) {
      return;
    }
    this.holders.delete(owner);
    const transaction = transactionOf(held);
    try {
      await held.session.close();
    } catch (error) {
      // A failed close must not stop the caller: the socket is gone either way.
      this.logger.warn(`Closing the session of "${owner}" failed`, error);
    }
    const { connectionId } = held.target;
    this.endTransaction(owner, connectionId, transaction, 'closed');
    if (!this.connectedIds().includes(connectionId)) {
      this.setState(connectionId, DISCONNECTED);
    }
  }

  /**
   * Opens a throwaway session to check settings the user has not saved yet
   * ("Test connection" in the form). Never touches stored state or statuses.
   */
  async test(
    input: ConnectionInput,
    password?: string,
    ssh: Readonly<Record<string, SshHopSecrets>> = {},
    sentinelPassword?: string,
    proxyPassword?: string,
    registrySecret?: string,
  ): Promise<void> {
    if (input.driver === 'redis') {
      await this.testRedis(input, password, ssh, sentinelPassword, proxyPassword);
      return;
    }
    if (input.driver === 'mongodb') {
      await this.testMongo(input, password, ssh, proxyPassword);
      return;
    }
    if (input.driver === 'elasticsearch') {
      await this.testElastic(input, password, ssh, proxyPassword);
      return;
    }
    if (input.driver === 'etcd') {
      await this.testEtcd(input, password, ssh, proxyPassword);
      return;
    }
    if (input.driver === 'kafka') {
      await this.testKafka(input, password, ssh, proxyPassword, registrySecret);
      return;
    }
    if (input.driver === 'zookeeper') {
      await this.testZookeeper(input, password, ssh, proxyPassword);
      return;
    }
    if (input.driver === 'rabbitmq') {
      await this.testRabbit(input, password, ssh, proxyPassword);
      return;
    }
    const driver = await this.sqlDriver(input.driver, input.plugin);
    const spec = tunnelSpecOf(input, ssh, this.checkHostKey, proxyPassword);
    const tunnel = spec === undefined ? undefined : await this.tunnelProvider().openPrivate(spec);
    // A file on a server is copied for the test and the copy thrown away (V12.8).
    const remote = await this.leaseRemoteFile(
      input,
      `test:${crypto.randomUUID()}`,
      ssh,
      proxyPassword,
    );
    try {
      const resolved = withCopy(resolve({ ...input, id: 'test' }, {}, password, tunnel), remote);
      let session: Session;
      try {
        session = await driver.openSession(resolved);
      } catch (error) {
        throw tunnel?.forwardError() ?? error;
      }
      try {
        // The time zone and init SQL are part of what "Test" checks.
        await setUpSession(session, input, driver.dialect);
        // Opening alone can succeed lazily; one statement proves the link works.
        await drain(session.execute('SELECT 1', { rowLimit: 1 }));
      } finally {
        await session.close().catch(() => undefined);
      }
      if (remote !== undefined && input.remoteWrite === true && input.readOnly !== true) {
        // Changing the file needs Python 3 and write access there: say so now, not at the first change.
        await this.checkRemoteWrite(input, ssh, proxyPassword);
      }
    } finally {
      await tunnel?.close();
      await remote?.release();
    }
  }

  private async testRedis(
    input: ConnectionInput,
    password: string | undefined,
    ssh: Readonly<Record<string, SshHopSecrets>>,
    sentinelPassword: string | undefined,
    proxyPassword: string | undefined,
  ): Promise<void> {
    const driver = await this.redisDriver();
    const spec = tunnelSpecOf(input, ssh, this.checkHostKey, proxyPassword);
    const tunnel = spec === undefined ? undefined : await this.tunnelProvider().openPrivate(spec);
    try {
      const resolved = {
        ...resolve({ ...input, id: 'test' }, {}, password, tunnel),
        ...(sentinelPassword === undefined || sentinelPassword === '' ? {} : { sentinelPassword }),
      };
      let session: RedisSession;
      try {
        session = await driver.openSession(resolved);
      } catch (error) {
        throw tunnel?.forwardError() ?? error;
      }
      try {
        // Init commands are part of what "Test" checks; PING proves the link answers.
        await setUpRedisSession(session, input);
        await session.call(['PING']);
      } finally {
        await session.close().catch(() => undefined);
      }
    } finally {
      await tunnel?.close();
    }
  }

  /**
   * Opens a session of a family that has no setup of its own, with the settings of the form,
   * and closes it again: opening reaches the server, signs in and asks who it is, which
   * proves that the address, the login and the tunnel work.
   */
  private async testSession(
    input: ConnectionInput,
    password: string | undefined,
    ssh: Readonly<Record<string, SshHopSecrets>>,
    proxyPassword: string | undefined,
    driver: {
      openSession(config: ResolvedConnectionConfig): Promise<{ close(): Promise<void> }>;
    },
    /** A secret of the family that the resolved config does not carry (V13.41). */
    extra: Readonly<Record<string, string>> = {},
  ): Promise<void> {
    const spec = tunnelSpecOf(input, ssh, this.checkHostKey, proxyPassword);
    const tunnel = spec === undefined ? undefined : await this.tunnelProvider().openPrivate(spec);
    try {
      let session: { close(): Promise<void> };
      try {
        session = await driver.openSession({
          ...resolve({ ...input, id: 'test' }, {}, password, tunnel),
          ...extra,
        });
      } catch (error) {
        throw tunnel?.forwardError() ?? error;
      }
      await session.close().catch(() => undefined);
    } finally {
      await tunnel?.close();
    }
  }

  private async testMongo(
    input: ConnectionInput,
    password: string | undefined,
    ssh: Readonly<Record<string, SshHopSecrets>>,
    proxyPassword: string | undefined,
  ): Promise<void> {
    await this.testSession(input, password, ssh, proxyPassword, await this.mongoDriver());
  }

  private async testElastic(
    input: ConnectionInput,
    password: string | undefined,
    ssh: Readonly<Record<string, SshHopSecrets>>,
    proxyPassword: string | undefined,
  ): Promise<void> {
    await this.testSession(input, password, ssh, proxyPassword, await this.elasticDriver());
  }

  private async testEtcd(
    input: ConnectionInput,
    password: string | undefined,
    ssh: Readonly<Record<string, SshHopSecrets>>,
    proxyPassword: string | undefined,
  ): Promise<void> {
    await this.testSession(input, password, ssh, proxyPassword, await this.etcdDriver());
  }

  private async testZookeeper(
    input: ConnectionInput,
    password: string | undefined,
    ssh: Readonly<Record<string, SshHopSecrets>>,
    proxyPassword: string | undefined,
  ): Promise<void> {
    // Opening a session reaches the servers: that proves the link works.
    await this.testSession(input, password, ssh, proxyPassword, await this.zookeeperDriver());
  }

  private async testKafka(
    input: ConnectionInput,
    password: string | undefined,
    ssh: Readonly<Record<string, SshHopSecrets>>,
    proxyPassword: string | undefined,
    registrySecret: string | undefined,
  ): Promise<void> {
    await this.testSession(
      input,
      password,
      ssh,
      proxyPassword,
      await this.kafkaDriver(),
      registrySecret === undefined || registrySecret === '' ? {} : { registrySecret },
    );
  }

  private async testRabbit(
    input: ConnectionInput,
    password: string | undefined,
    ssh: Readonly<Record<string, SshHopSecrets>>,
    proxyPassword: string | undefined,
  ): Promise<void> {
    await this.testSession(input, password, ssh, proxyPassword, await this.rabbitDriver());
  }

  /** True when the saved connection refuses every change (V4.6). */
  isReadOnly(connectionId: string): boolean {
    return this.store.get(connectionId)?.readOnly === true;
  }

  /** The built-in SQL driver, or the one another extension registered for a `plugin` connection. */
  private async sqlDriver(id: SqlDriverId, plugin: string | undefined): Promise<Driver> {
    if (id !== 'plugin') {
      return await this.drivers.get(id);
    }
    if (this.drivers.getPlugin === undefined || plugin === undefined) {
      throw new DbError('unsupported', msg('This connection needs a driver that is not installed'));
    }
    return await this.drivers.getPlugin(plugin);
  }

  /** The SQL driver of a saved connection, for its dialect and capabilities. */
  async driverOf(connectionId: string): Promise<Driver> {
    const config = this.configOf(connectionId);
    if (!isSqlDriver(config.driver)) {
      throw new DbError('unsupported', familyMismatch(config, 'sql'));
    }
    return await this.sqlDriver(config.driver, config.plugin);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    const holders = [...this.holders.values()];
    this.holders.clear();
    this.states.clear();
    this.listeners.clear();
    this.transactionListeners.clear();
    for (const held of holders) {
      // Fire and forget: dispose must not be async, and the host is going away.
      held.session.close().catch(() => undefined);
    }
  }

  private async open(
    owner: string,
    target: SessionTarget,
    dropped: () => boolean,
  ): Promise<Holder> {
    const { connectionId } = target;
    const config = this.configOf(connectionId);
    // Taken before anything is read: a change made meanwhile makes the session stale.
    const opened: OpenedWith = { link: this.linkOf(config), server: serverKeyOf(config) };
    this.setState(connectionId, { status: 'connecting' });
    try {
      const holder =
        config.driver === 'redis'
          ? await this.openRedis(owner, target, config)
          : config.driver === 'mongodb'
            ? await this.openMongo(owner, target, config)
            : config.driver === 'elasticsearch'
              ? await this.openElastic(owner, target, config)
              : config.driver === 'etcd'
                ? await this.openEtcd(owner, target, config)
                : config.driver === 'kafka'
                  ? await this.openKafka(owner, target, config)
                  : config.driver === 'rabbitmq'
                    ? await this.openRabbit(owner, target, config)
                    : config.driver === 'zookeeper'
                      ? await this.openZookeeper(owner, target, config)
                      : await this.openSql(owner, target, config, config.driver);
      if (this.disposed || dropped()) {
        // The editor was closed, or Disconnect was chosen, while the server was answering:
        // kept, the session would belong to nobody and stay open.
        await holder.session.close().catch(() => undefined);
        throw new DbError('cancelled', msg('The connection was closed while it was being opened'));
      }
      this.openedWith.set(holder.session, opened);
      this.holders.set(owner, holder);
      this.setState(connectionId, { status: 'connected' });
      this.logger.info(`Connected "${config.name}" for ${owner}`);
      return holder;
    } catch (error) {
      if (this.disposed || dropped()) {
        if (!this.disposed) {
          this.setState(
            connectionId,
            this.connectedIds().includes(connectionId) ? { status: 'connected' } : DISCONNECTED,
          );
        }
        throw toDbError(error, 'connection-failed');
      }
      const dbError = toDbError(error, 'connection-failed');
      this.logger.error(`Could not connect "${config.name}"`, dbError);
      this.setState(connectionId, { status: 'error', error: errorMessage(dbError) });
      throw dbError;
    }
  }

  private async openSql(
    owner: string,
    target: SessionTarget,
    config: ConnectionConfig,
    driverId: SqlDriverId,
  ): Promise<Holder> {
    const { connectionId } = target;
    const driver = await this.sqlDriver(driverId, config.plugin);
    const password = await this.store.getPassword(connectionId);
    // A SQLite file on a server comes over first; sessions of one connection share the copy.
    const sshSecrets = await this.store.getSshSecrets(config.id);
    const proxyPassword =
      config.proxy === undefined ? undefined : await this.store.getProxyPassword(config.id);
    const generation = this.snapshots?.generation(copyKeyOf(config.id, config)) ?? 0;
    const remote = await this.leaseRemoteFile(config, config.id, sshSecrets, proxyPassword);
    let lease: TunnelLease | undefined;
    try {
      lease = await this.leaseTunnel(config);
    } catch (error) {
      await remote?.release();
      throw error;
    }
    const releaseAll = async (): Promise<void> => {
      await lease?.release();
      await remote?.release();
    };
    let opened: Session;
    try {
      opened = await driver.openSession(withCopy(resolve(config, target, password, lease), remote));
    } catch (error) {
      await releaseAll();
      // "Connection reset" says little; the SSH server's reason says what is wrong.
      throw lease?.forwardError() ?? error;
    }
    try {
      await setUpSession(opened, config, driver.dialect);
    } catch (error) {
      await opened.close().catch(() => undefined);
      await releaseAll();
      throw error;
    }
    // A file on a server that may be changed there (V13.33): changes go to the server.
    const usable =
      remote !== undefined && config.remoteWrite === true && config.readOnly !== true
        ? this.writableSession(config, {
            local: opened,
            lease: remote,
            generation,
            sshSecrets,
            proxyPassword,
            open: async (path) =>
              await driver.openSession(
                withCopy(resolve(config, target, password, lease), { path }),
              ),
            init: setupStatements(config, driver.dialect)
              .filter((statement) => statement.origin === 'init')
              .map((statement) => statement.sql),
          })
        : opened;
    await this.closeIfDisposed(usable, { release: releaseAll });
    const session = new ManagedSession(usable, {
      onLinkLost: (error) => {
        this.forget(owner, error);
      },
      onClosed: releaseAll,
      onTransaction: (state) => {
        this.notifyTransaction({ owner, connectionId, state });
      },
      keepAliveMs: keepAliveMsOf(config),
    });
    session.scheduleKeepAlive();
    return { family: 'sql', target, session };
  }

  private async openRedis(
    owner: string,
    target: SessionTarget,
    config: ConnectionConfig,
  ): Promise<Holder> {
    const driver = await this.redisDriver();
    const password = await this.store.getPassword(config.id);
    const sentinelPassword = await this.store.getSentinelPassword(config.id);
    const lease = await this.leaseTunnel(config);
    let opened: RedisSession;
    try {
      opened = await driver.openSession({
        ...resolve(config, target, password, lease),
        ...(sentinelPassword === undefined || sentinelPassword === '' ? {} : { sentinelPassword }),
      });
    } catch (error) {
      await lease?.release();
      throw lease?.forwardError() ?? error;
    }
    try {
      await setUpRedisSession(opened, config);
    } catch (error) {
      await opened.close().catch(() => undefined);
      await lease?.release();
      throw error;
    }
    await this.closeIfDisposed(opened, lease);
    const session = new ManagedRedisSession(opened, {
      onLinkLost: (error) => {
        this.forget(owner, error);
      },
      onClosed: async () => {
        await lease?.release();
      },
      keepAliveMs: keepAliveMsOf(config),
    });
    session.scheduleKeepAlive();
    return { family: 'redis', target, session };
  }

  private async openMongo(
    owner: string,
    target: SessionTarget,
    config: ConnectionConfig,
  ): Promise<Holder> {
    const driver = await this.mongoDriver();
    const password = await this.store.getPassword(config.id);
    const lease = await this.leaseTunnel(config);
    let opened: MongoSession;
    try {
      opened = await driver.openSession(resolve(config, target, password, lease));
    } catch (error) {
      await lease?.release();
      throw lease?.forwardError() ?? error;
    }
    await this.closeIfDisposed(opened, lease);
    const session = new ManagedMongoSession(opened, {
      onLinkLost: (error) => {
        this.forget(owner, error);
      },
      onClosed: async () => {
        await lease?.release();
      },
      keepAliveMs: keepAliveMsOf(config),
    });
    session.scheduleKeepAlive();
    return { family: 'mongodb', target, session };
  }

  private async openElastic(
    owner: string,
    target: SessionTarget,
    config: ConnectionConfig,
  ): Promise<Holder> {
    const driver = await this.elasticDriver();
    const password = await this.store.getPassword(config.id);
    const lease = await this.leaseTunnel(config);
    let opened: ElasticSession;
    try {
      opened = await driver.openSession(resolve(config, target, password, lease));
    } catch (error) {
      await lease?.release();
      throw lease?.forwardError() ?? error;
    }
    await this.closeIfDisposed(opened, lease);
    const session = new ManagedElasticSession(opened, {
      onLinkLost: (error) => {
        this.forget(owner, error);
      },
      onClosed: async () => {
        await lease?.release();
      },
      keepAliveMs: keepAliveMsOf(config),
    });
    session.scheduleKeepAlive();
    return { family: 'elasticsearch', target, session };
  }

  private async openEtcd(
    owner: string,
    target: SessionTarget,
    config: ConnectionConfig,
  ): Promise<Holder> {
    const driver = await this.etcdDriver();
    const password = await this.store.getPassword(config.id);
    const lease = await this.leaseTunnel(config);
    let opened: EtcdSession;
    try {
      opened = await driver.openSession(resolve(config, target, password, lease));
    } catch (error) {
      await lease?.release();
      throw lease?.forwardError() ?? error;
    }
    await this.closeIfDisposed(opened, lease);
    const session = new ManagedEtcdSession(opened, {
      onLinkLost: (error) => {
        this.forget(owner, error);
      },
      onClosed: async () => {
        await lease?.release();
      },
      keepAliveMs: keepAliveMsOf(config),
    });
    session.scheduleKeepAlive();
    return { family: 'etcd', target, session };
  }

  private async openKafka(
    owner: string,
    target: SessionTarget,
    config: ConnectionConfig,
  ): Promise<Holder> {
    const driver = await this.kafkaDriver();
    const password = await this.store.getPassword(config.id);
    const registrySecret = await this.store.getRegistrySecret(config.id);
    const lease = await this.leaseTunnel(config);
    let opened: KafkaSession;
    try {
      opened = await driver.openSession({
        ...resolve(config, target, password, lease),
        ...(registrySecret === undefined || registrySecret === '' ? {} : { registrySecret }),
      });
    } catch (error) {
      await lease?.release();
      throw lease?.forwardError() ?? error;
    }
    await this.closeIfDisposed(opened, lease);
    const session = new ManagedKafkaSession(opened, {
      onLinkLost: (error) => {
        this.forget(owner, error);
      },
      onClosed: async () => {
        await lease?.release();
      },
      keepAliveMs: keepAliveMsOf(config),
    });
    session.scheduleKeepAlive();
    return { family: 'kafka', target, session };
  }

  private async openRabbit(
    owner: string,
    target: SessionTarget,
    config: ConnectionConfig,
  ): Promise<Holder> {
    const driver = await this.rabbitDriver();
    const password = await this.store.getPassword(config.id);
    const lease = await this.leaseTunnel(config);
    let opened: RabbitSession;
    try {
      opened = await driver.openSession(resolve(config, target, password, lease));
    } catch (error) {
      await lease?.release();
      throw lease?.forwardError() ?? error;
    }
    await this.closeIfDisposed(opened, lease);
    const session = new ManagedRabbitSession(opened, {
      onLinkLost: (error) => {
        this.forget(owner, error);
      },
      onClosed: async () => {
        await lease?.release();
      },
      keepAliveMs: keepAliveMsOf(config),
    });
    session.scheduleKeepAlive();
    return { family: 'rabbitmq', target, session };
  }

  private async openZookeeper(
    owner: string,
    target: SessionTarget,
    config: ConnectionConfig,
  ): Promise<Holder> {
    const driver = await this.zookeeperDriver();
    const password = await this.store.getPassword(config.id);
    const lease = await this.leaseTunnel(config);
    let opened: ZookeeperSession;
    try {
      opened = await driver.openSession(resolve(config, target, password, lease));
    } catch (error) {
      await lease?.release();
      throw lease?.forwardError() ?? error;
    }
    await this.closeIfDisposed(opened, lease);
    const session = new ManagedZookeeperSession(opened, {
      onLinkLost: (error) => {
        this.forget(owner, error);
      },
      onClosed: async () => {
        await lease?.release();
      },
    });
    return { family: 'zookeeper', target, session };
  }

  /** A connect that finished after dispose() must not leave a live link behind. */
  private async closeIfDisposed(
    opened: { close(): Promise<void> },
    lease: { release(): Promise<void> } | undefined,
  ): Promise<void> {
    if (this.disposed) {
      await opened.close().catch(() => undefined);
      await lease?.release();
      throw new DbError('internal', msg('The connection manager is disposed'));
    }
  }

  private async redisDriver(): Promise<RedisDriver> {
    if (this.drivers.getRedis === undefined) {
      throw new DbError('unsupported', msg('Redis is not available'));
    }
    return await this.drivers.getRedis();
  }

  private async elasticDriver(): Promise<ElasticDriver> {
    if (this.drivers.getElastic === undefined) {
      throw new DbError('unsupported', msg('Elasticsearch is not available'));
    }
    return await this.drivers.getElastic();
  }

  private async zookeeperDriver(): Promise<ZookeeperDriver> {
    if (this.drivers.getZookeeper === undefined) {
      throw new DbError('unsupported', msg('ZooKeeper is not available'));
    }
    return await this.drivers.getZookeeper();
  }

  private async rabbitDriver(): Promise<RabbitDriver> {
    if (this.drivers.getRabbit === undefined) {
      throw new DbError('unsupported', msg('RabbitMQ is not available'));
    }
    return await this.drivers.getRabbit();
  }

  private async kafkaDriver(): Promise<KafkaDriver> {
    if (this.drivers.getKafka === undefined) {
      throw new DbError('unsupported', msg('Kafka is not available'));
    }
    return await this.drivers.getKafka();
  }

  private async etcdDriver(): Promise<EtcdDriver> {
    if (this.drivers.getEtcd === undefined) {
      throw new DbError('unsupported', msg('etcd is not available'));
    }
    return await this.drivers.getEtcd();
  }

  private async mongoDriver(): Promise<MongoDriver> {
    if (this.drivers.getMongo === undefined) {
      throw new DbError('unsupported', msg('MongoDB is not available'));
    }
    return await this.drivers.getMongo();
  }

  /**
   * Drops a session whose link is gone. The statement that hit the broken link
   * still fails — repeating it could repeat a write — but the next acquire()
   * for this owner opens a fresh connection.
   */
  private forget(owner: string, error: unknown): void {
    const held = this.holders.get(owner);
    if (!held) {
      return;
    }
    this.holders.delete(owner);
    const { connectionId } = held.target;
    this.logger.warn(`The connection of "${owner}" was lost`, error);
    // The driver still remembers the last state it saw; the server rolled it back.
    this.endTransaction(owner, connectionId, transactionOf(held), 'lost');
    held.session.close().catch(() => undefined);
    if (!this.connectedIds().includes(connectionId)) {
      this.setState(connectionId, { status: 'error', error: errorMessage(error) });
    }
  }

  /**
   * Where a program outside the extension reaches the connection's server (V10.2.6): a
   * local port of its SSH tunnel or proxy, held until `release`; nothing for a direct one.
   */
  async leaseEndpoint(connectionId: string): Promise<{
    readonly endpoint?: { readonly host: string; readonly port: number };
    release(): Promise<void>;
  }> {
    const lease = await this.leaseTunnel(this.configOf(connectionId));
    return lease === undefined
      ? { release: () => Promise.resolve() }
      : { endpoint: { host: '127.0.0.1', port: lease.port }, release: () => lease.release() };
  }

  private async checkRemoteWrite(
    input: ConnectionInput,
    ssh: Readonly<Record<string, SshHopSecrets>>,
    proxyPassword: string | undefined,
  ): Promise<void> {
    const spec = remoteFileSpecOf(input, ssh, this.checkHostKey, proxyPassword);
    if (spec === undefined || input.file === undefined) {
      return;
    }
    if (this.execs === undefined) {
      throw new DbError('unsupported', msg('Changing files on a server is not available'));
    }
    await checkRemoteWritable(this.execs, spec, input.file, this.logger);
  }

  /** The session over a copy of a remote file, made able to change the file on the server. */
  private writableSession(
    config: ConnectionConfig,
    parts: {
      readonly local: Session;
      readonly lease: SnapshotLease;
      readonly generation: number;
      readonly sshSecrets: Readonly<Record<string, SshHopSecrets>>;
      readonly proxyPassword: string | undefined;
      readonly open: (path: string) => Promise<Session>;
      readonly init: readonly string[];
    },
  ): Session {
    const spec = remoteFileSpecOf(config, parts.sshSecrets, this.checkHostKey, parts.proxyPassword);
    if (spec === undefined || config.file === undefined || this.snapshots === undefined) {
      return parts.local;
    }
    return writableFileSession({
      key: copyKeyOf(config.id, config),
      spec,
      remotePath: config.file,
      maxBytes: this.remoteMaxBytes(),
      snapshots: this.snapshots,
      execs: this.execs,
      openLocal: parts.open,
      init: parts.init,
      logger: this.logger,
      local: parts.local,
      lease: parts.lease,
      generation: parts.generation,
    });
  }

  /**
   * The local copy of a SQLite file that lives on a server, or undefined for every other
   * connection (V12.8). `key` names the copy: the connection id, so its sessions share one.
   */
  private async leaseRemoteFile(
    config: ConnectionInput,
    key: string,
    secrets: Readonly<Record<string, SshHopSecrets>>,
    proxyPassword: string | undefined,
  ): Promise<SnapshotLease | undefined> {
    if (!isRemoteFile(config)) {
      return undefined;
    }
    const spec = remoteFileSpecOf(config, secrets, this.checkHostKey, proxyPassword);
    if (spec === undefined || config.file === undefined) {
      return undefined;
    }
    if (this.snapshots === undefined) {
      throw new DbError('unsupported', msg('Files on a server are not available'));
    }
    return await this.snapshots.acquire(
      copyKeyOf(key, config),
      spec,
      config.file,
      this.remoteMaxBytes(),
    );
  }

  private async leaseTunnel(config: ConnectionConfig): Promise<TunnelLease | undefined> {
    const spec = tunnelSpecOf(
      config,
      config.ssh === undefined ? {} : await this.store.getSshSecrets(config.id),
      this.checkHostKey,
      config.proxy === undefined ? undefined : await this.store.getProxyPassword(config.id),
    );
    if (spec === undefined) {
      return undefined;
    }
    return await this.tunnelProvider().acquire(tunnelKeyOf(config.id, config), spec);
  }

  private tunnelProvider(): TunnelProvider {
    if (this.tunnels === undefined) {
      throw new DbError('unsupported', msg('SSH tunnels are not available'));
    }
    return this.tunnels;
  }

  private configOf(connectionId: string): ConnectionConfig {
    const config = this.store.get(connectionId);
    if (!config) {
      throw new DbError('not-found', msg('Connection "{0}" does not exist', connectionId));
    }
    return config;
  }

  private endTransaction(
    owner: string,
    connectionId: string,
    state: TransactionState | undefined,
    ended: 'closed' | 'lost',
  ): void {
    if (state === 'open' || state === 'failed') {
      this.logger.warn(`The open transaction of "${owner}" ended with its session (${ended})`);
      this.notifyTransaction({ owner, connectionId, state: 'idle', ended });
    }
  }

  private notifyTransaction(change: TransactionChange): void {
    for (const listener of [...this.transactionListeners]) {
      try {
        listener(change);
      } catch (error) {
        this.logger.warn('A transaction listener failed', error);
      }
    }
  }

  private setState(connectionId: string, state: ConnectionState): void {
    const previous = this.getState(connectionId);
    if (previous.status === state.status && previous.error === state.error) {
      return;
    }
    if (state.status === 'disconnected') {
      this.states.delete(connectionId);
    } else {
      this.states.set(connectionId, state);
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(connectionId);
      } catch (error) {
        this.logger.warn('A connection state listener failed', error);
      }
    }
  }
}

/** Why a connection cannot give the session a command asked for. */
function familyMismatch(config: ConnectionConfig, wanted: DriverFamily): string {
  const actual = driverFamily(config.driver);
  if (wanted === 'sql') {
    switch (actual) {
      case 'redis':
        return msg('"{0}" is a Redis connection: it runs Redis commands, not SQL', config.name);
      case 'mongodb':
        return msg(
          '"{0}" is a MongoDB connection: it has collections, not SQL tables',
          config.name,
        );
      case 'elasticsearch':
        return msg(
          '"{0}" is an Elasticsearch connection: it has indices, not SQL tables',
          config.name,
        );
      case 'etcd':
        return msg('"{0}" is an etcd connection: it has keys, not SQL tables', config.name);
      case 'kafka':
        return msg('"{0}" is a Kafka connection: it has topics, not SQL tables', config.name);
      case 'rabbitmq':
        return msg('"{0}" is a RabbitMQ connection: it has queues, not SQL tables', config.name);
      case 'zookeeper':
        return msg('"{0}" is a ZooKeeper connection: it has znodes, not SQL tables', config.name);
      case 'sql':
        return msg('"{0}" is a SQL connection', config.name);
    }
  }
  switch (wanted) {
    case 'redis':
      return msg('"{0}" is not a Redis connection', config.name);
    case 'mongodb':
      return msg('"{0}" is not a MongoDB connection', config.name);
    case 'elasticsearch':
      return msg('"{0}" is not an Elasticsearch connection', config.name);
    case 'etcd':
      return msg('"{0}" is not an etcd connection', config.name);
    case 'kafka':
      return msg('"{0}" is not a Kafka connection', config.name);
    case 'rabbitmq':
      return msg('"{0}" is not a RabbitMQ connection', config.name);
    case 'zookeeper':
      return msg('"{0}" is not a ZooKeeper connection', config.name);
  }
}

/** What the driver last said about the transaction; Redis has none to report. */
function transactionOf(held: Holder | undefined): TransactionState | undefined {
  return held?.family === 'sql' ? held.session.transactionState() : undefined;
}

function hasTransaction(held: Holder): boolean {
  const state = transactionOf(held);
  return state === 'open' || state === 'failed';
}

function keepAliveMsOf(config: ConnectionConfig): number {
  return optionSupport(config.driver).keepAlive ? (config.options?.keepAlive ?? 0) * 1000 : 0;
}

/** The database a Redis connection opens: the number it names, or 0. */
export function redisDatabaseOf(config: Pick<ConnectionInput, 'database'>): string {
  const database = (config.database ?? '').trim();
  return database === '' ? '0' : String(Number(database));
}

function sameTarget(a: SessionTarget, b: SessionTarget): boolean {
  return a.connectionId === b.connectionId && a.database === b.database;
}

/** Names the copy of a remote file: the connection, the path and the servers on the way. */
function copyKeyOf(key: string, config: ConnectionInput): string {
  return JSON.stringify([key, config.file, sshHopsOf(config)]);
}

/**
 * Points a SQLite connection at its local copy of a file from a server (V12.8). The copy is
 * a snapshot, so it opens read-only whatever the connection says: nothing written to it
 * would ever reach the server.
 */
function withCopy(
  resolved: ResolvedConnectionConfig,
  copy: Pick<SnapshotLease, 'path'> | undefined,
): ResolvedConnectionConfig {
  return copy === undefined ? resolved : { ...resolved, file: copy.path, readOnly: true };
}

function resolve(
  config: ConnectionConfig,
  target: Partial<SessionTarget>,
  password: string | undefined,
  endpoint: Endpoint | undefined,
): ResolvedConnectionConfig {
  return {
    ...config,
    ...(target.database === undefined ? {} : { database: target.database }),
    ...(password === undefined || password === '' ? {} : { password }),
    // Through a tunnel the driver talks to a local port, but TLS still checks the
    // certificate against the server's own name.
    ...(endpoint === undefined
      ? {}
      : {
          host: '127.0.0.1',
          port: endpoint.port,
          ...(config.host === undefined ? {} : { tlsServerName: config.host }),
        }),
  };
}

async function drain(events: AsyncIterable<unknown>): Promise<void> {
  for await (const _event of events) {
    // The values do not matter: reaching the end proves the session answers.
  }
}
