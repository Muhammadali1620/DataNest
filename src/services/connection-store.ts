// CRUD for saved connections. Configs live in globalState, passwords only in
// SecretStorage (CLAUDE.md, ARCHITECTURE.md §8). The service never imports vscode:
// it receives narrow interfaces over Memento and SecretStorage.

import { DbError } from '../core/errors';
import type { Logger } from '../core/logging/logger';
import { type Disposable, toDisposable } from '../core/disposable';
import {
  CONNECTION_LIMITS,
  type ConnectionConfig,
  type ConnectionInput,
  connectionProblems,
  isFileDriver,
  type SshHop,
  type SshHopSecrets,
  sshHopsOf,
  type ConnectionColor,
  type ConnectionOptions,
  type DriverId,
  type ElasticSettings,
  type KafkaSettings,
  type MongoSettings,
  type RedisSettings,
  filterSupport,
  optionSupport,
  type VisibilityFilter,
  type SshTunnelConfig,
  type ProxySettings,
  type SslSettings,
  supportsSocket,
  isRemoteFile,
} from '../shared/connection';
import { cleanAlgorithms } from '../shared/ssh-algorithms';
import { connectionInputShape } from '../shared/connection-schema';
import {
  cleanFolderPath,
  deepestFolder,
  folderBaseName,
  folderSegments,
  isInFolder,
  joinFolder,
  MAX_FOLDER_DEPTH,
  parentFolder,
  replaceFolderPrefix,
  withAncestors,
} from '../shared/folder-path';
import {
  array,
  boolean,
  literal,
  object,
  optional,
  type Schema,
  string,
  union,
} from '../shared/schema';
import type { ProjectConnections, ProjectFolder } from './project-connections';
import { msg } from '../core/user-message';

/** The slice of `vscode.Memento` the store needs. */
export interface KeyValueState {
  get(key: string): unknown;
  update(key: string, value: unknown): PromiseLike<void>;
}

/** The slice of `vscode.SecretStorage` the store needs. */
export interface SecretState {
  get(key: string): PromiseLike<string | undefined>;
  store(key: string, value: string): PromiseLike<void>;
  delete(key: string): PromiseLike<void>;
}

export const CONNECTIONS_STATE_KEY = 'connections';

/** Key of a connection's password in SecretStorage. */
export function passwordSecretKey(connectionId: string): string {
  return `connection.${connectionId}.password`;
}

/** Keys of an SSH hop's password and key passphrase in SecretStorage. */
export function sshSecretKey(
  connectionId: string,
  hopId: string,
  kind: keyof SshHopSecrets,
): string {
  return `connection.${connectionId}.ssh.${hopId}.${kind}`;
}

/** Key of the password of a connection's proxy (V10.2.5). */
export function proxySecretKey(connectionId: string): string {
  return `connection.${connectionId}.proxy.password`;
}

/** Key of the password of a Redis connection's Sentinels (V7.1). */
export function sentinelSecretKey(connectionId: string): string {
  return `connection.${connectionId}.sentinel.password`;
}

/** Key of the password or token of a Kafka connection's own registry sign-in (V13.41). */
export function registrySecretKey(connectionId: string): string {
  return `connection.${connectionId}.registry.secret`;
}

const SSH_SECRET_KINDS = ['password', 'passphrase'] as const satisfies (keyof SshHopSecrets)[];

const connectionConfigSchema: Schema<ConnectionConfig> = object({
  ...connectionInputShape,
  disabled: optional(boolean()),
  id: string({ minLength: 1, maxLength: 100 }),
  name: string({ minLength: 1, maxLength: CONNECTION_LIMITS.name }),
});

const folderSchema = string({ minLength: 1, maxLength: CONNECTION_LIMITS.folderPath });

/** Version 1 had no folders; it is read as is and written back as version 2. */
const stateSchema = union(
  object({
    version: literal(2),
    items: array(connectionConfigSchema, { maxLength: 10_000 }),
    folders: array(folderSchema, { maxLength: 10_000 }),
  }),
  object({
    version: literal(1),
    items: array(connectionConfigSchema, { maxLength: 10_000 }),
  }),
);

/** Where moved connections go: a folder (or the top level) and, optionally, before whom. */
export interface MoveDestination {
  readonly folder?: string;
  /** A connection in that folder to put them in front of; the end of it when absent. */
  readonly before?: string;
}

/** Where a moved folder goes (V13.8): into a folder (or the top level) and before a sibling. */
export interface FolderDestination {
  /** The folder to go into; absent means the top level. */
  readonly parent?: string;
  /** A folder in that parent to put it in front of; the end of the parent when absent. */
  readonly before?: string;
}

/** How a password changes on update: keep the stored one, replace it, or erase it. */
export type PasswordChange =
  | { readonly kind: 'keep' }
  | { readonly kind: 'set'; readonly value: string }
  | { readonly kind: 'clear' };

/** Secret changes per SSH hop id; hops left out keep what is stored. */
export type SshSecretChanges = Readonly<
  Record<string, { readonly password?: PasswordChange; readonly passphrase?: PasswordChange }>
>;

/** Secret values per SSH hop id, for a new connection. */
export type SshSecretValues = Readonly<Record<string, SshHopSecrets>>;

export interface ConnectionStoreDeps {
  readonly state: KeyValueState;
  readonly secrets: SecretState;
  readonly logger: Logger;
  /** Connections shared through the workspace's `.vscode/datanest.json` (V4.7). */
  readonly projects?: ProjectConnections;
}

/** Where a new connection is saved: the user's own list, or a project file. */
export interface AddOptions {
  /** Key of the workspace folder whose project file gets the connection. */
  readonly project?: string;
  /** The password of the Sentinels of a Redis connection, when they have one. */
  readonly sentinelPassword?: string;
  /** The password of the connection's proxy (V10.2.5). */
  readonly proxyPassword?: string;
  /** The password or token of the registry's own sign-in of a Kafka connection (V13.41). */
  readonly registrySecret?: string;
}

/**
 * Saved connections in the order the user keeps them, plus the connections of the
 * open project (V4.7). All writes go through this class, so `onDidChange` fires for
 * every mutation after it is persisted. Secrets of both kinds live in SecretStorage.
 */
export class ConnectionStore {
  private readonly state: KeyValueState;
  private readonly secrets: SecretState;
  private readonly logger: Logger;
  private readonly projects: ProjectConnections | undefined;
  private readonly listeners = new Set<() => void>();
  private items: ConnectionConfig[];
  /** Counts the changes of each connection's secrets, so a session can tell its own are old. */
  private readonly secretRevisions = new Map<string, number>();
  private folderList: string[];

  constructor(deps: ConnectionStoreDeps) {
    this.state = deps.state;
    this.secrets = deps.secrets;
    this.logger = deps.logger.child('connections');
    this.projects = deps.projects;
    const loaded = this.load();
    this.items = loaded.items;
    this.folderList = withReferenced(loaded.folders, loaded.items);
    // Lives as long as the store: both are made once in activate().
    this.projects?.onDidChange(() => {
      this.notify();
    });
  }

  /**
   * Reads the saved list again, e.g. after the editor's Settings Sync brought another
   * machine's (V10.2.5). True, and listeners told, when something changed. Every change
   * starts with it: another window may have saved since, and the list is written whole
   * (V17.4).
   */
  reload(): boolean {
    const raw = this.state.get(CONNECTIONS_STATE_KEY);
    let loaded: { items: ConnectionConfig[]; folders: string[] };
    try {
      loaded = this.parse(raw);
    } catch (error) {
      // A newer version in another window may write what this one cannot read; the list
      // at hand is worth more than none.
      this.logger.warn('The saved connections could not be read again', error);
      return false;
    }
    const folders = withReferenced(loaded.folders, loaded.items);
    // Both sides go through the schema: it orders the fields, and order is no change.
    const own = this.parse({ version: 2, items: this.items, folders: this.folderList });
    if (
      JSON.stringify(loaded.items) === JSON.stringify(own.items) &&
      JSON.stringify(folders) === JSON.stringify(this.folderList)
    ) {
      return false;
    }
    this.items = loaded.items;
    this.folderList = folders;
    this.logger.info('The saved connections changed outside this window; reloaded them');
    this.notify();
    return true;
  }

  /** Workspace folders whose project file may take a connection (V4.7). */
  projectFolders(): ProjectFolder[] {
    return this.projects?.writableFolders() ?? [];
  }

  /** The project folder whose file holds the connection; undefined for the user's own. */
  projectOf(id: string): ProjectFolder | undefined {
    return this.projects?.folderOf(id);
  }

  /** Folder names in the order the tree shows them. */
  folders(): string[] {
    return [...this.folderList];
  }

  /**
   * Makes a folder. `name` is its path: `a/b` is the folder `b` inside `a`, and `a` is
   * made too when it is missing (V13.8).
   */
  async createFolder(name: string): Promise<string> {
    this.reload();
    const folder = checkedFolderPath(name);
    if (this.folderList.includes(folder)) {
      throw new DbError('unsupported', msg('A folder named "{0}" already exists', folder));
    }
    await this.save(this.items, [...this.folderList, folder]);
    this.notify();
    return folder;
  }

  /**
   * Renames a folder, or (with a longer path) moves it: what it holds goes along, the
   * folders inside and their connections too.
   */
  async renameFolder(from: string, to: string): Promise<string> {
    this.reload();
    const target = checkedFolderPath(to);
    this.requireFolder(from);
    if (target === from) {
      return target;
    }
    if (isInFolder(target, from)) {
      throw new DbError('unsupported', msg('A folder cannot be moved into itself'));
    }
    if (this.folderList.includes(target)) {
      throw new DbError('unsupported', msg('A folder named "{0}" already exists', target));
    }
    this.requireDepth(from, target);
    await this.save(
      this.items.map((item) => relocated(item, from, target)),
      [
        ...this.folderList.map((folder) =>
          isInFolder(folder, from) ? replaceFolderPrefix(folder, from, target) : folder,
        ),
      ],
    );
    this.notify();
    return target;
  }

  /**
   * Removes a folder. What it held moves up one level, into the folder around it or the
   * top level: its connections and its folders with theirs. None is deleted. A folder
   * that already has a subfolder of the same name takes the contents in (merged).
   */
  async removeFolder(name: string): Promise<void> {
    this.reload();
    this.requireFolder(name);
    const up = parentFolder(name);
    const lifted = (folder: string): string | undefined =>
      folder === name ? undefined : replaceFolderPrefix(folder, name, up);
    const folders = this.folderList.flatMap((folder) => {
      if (!isInFolder(folder, name)) {
        return [folder];
      }
      const moved = lifted(folder);
      return moved === undefined ? [] : [moved];
    });
    await this.save(
      this.items.map((item) => {
        if (item.folder === undefined || !isInFolder(item.folder, name)) {
          return item;
        }
        const moved = lifted(item.folder) ?? up;
        return moved === undefined ? withoutFolder(item) : { ...item, folder: moved };
      }),
      [...new Set(folders)],
    );
    this.notify();
  }

  /**
   * Moves a folder, with everything inside it, into another folder (or the top level)
   * and in front of one of the folders there, or last. A folder cannot go into itself
   * or into what it holds; a name taken in the destination is refused.
   */
  async moveFolder(name: string, destination: FolderDestination = {}): Promise<void> {
    this.reload();
    this.requireFolder(name);
    const { parent, before } = destination;
    if (parent !== undefined) {
      this.requireFolder(parent);
      if (isInFolder(parent, name)) {
        throw new DbError('unsupported', msg('A folder cannot be moved into itself'));
      }
    }
    if (before === name) {
      return;
    }
    const target = joinFolder(parent, folderBaseName(name));
    if (target !== name && this.folderList.includes(target)) {
      throw new DbError('unsupported', msg('A folder named "{0}" already exists', target));
    }
    this.requireDepth(name, target);
    const block = this.folderList
      .filter((folder) => isInFolder(folder, name))
      .map((folder) => replaceFolderPrefix(folder, name, target));
    const rest = this.folderList.filter((folder) => !isInFolder(folder, name));
    let index = before === undefined ? -1 : rest.indexOf(before);
    if (index === -1 || parentFolder(before ?? '') !== parent) {
      // After the last folder inside the destination, or at the very end.
      const last =
        parent === undefined ? -1 : rest.findLastIndex((folder) => isInFolder(folder, parent));
      index = last === -1 ? rest.length : last + 1;
    }
    rest.splice(index, 0, ...block);
    await this.save(
      this.items.map((item) => relocated(item, name, target)),
      rest,
    );
    this.notify();
  }

  private requireDepth(from: string, to: string): void {
    const inside = this.folderList.filter((folder) => isInFolder(folder, from));
    const deepest = deepestFolder(inside.map((folder) => replaceFolderPrefix(folder, from, to)));
    if (deepest > MAX_FOLDER_DEPTH) {
      throw new DbError(
        'unsupported',
        msg('Folders nest at most {0} levels deep', MAX_FOLDER_DEPTH),
      );
    }
  }

  /**
   * Moves connections, keeping their order, into a folder (or the top level) and in
   * front of one connection there, or after the last one. Unknown ids are ignored.
   */
  async moveConnections(ids: readonly string[], destination: MoveDestination): Promise<void> {
    this.reload();
    const { folder } = destination;
    if (folder !== undefined) {
      this.requireFolder(folder);
    }
    const moving = new Set(ids);
    const moved = this.items
      .filter((item) => moving.has(item.id))
      .map((item) => (folder === undefined ? withoutFolder(item) : { ...item, folder }));
    if (moved.length === 0) {
      return;
    }
    const rest = this.items.filter((item) => !moving.has(item.id));
    let index =
      destination.before === undefined
        ? -1
        : rest.findIndex((item) => item.id === destination.before);
    if (index === -1) {
      // After the last connection of the folder, or at the very end.
      const last = rest.findLastIndex((item) => item.folder === folder);
      index = last === -1 ? rest.length : last + 1;
    }
    rest.splice(index, 0, ...moved);
    await this.save(rest);
    this.notify();
  }

  /** Replaces the database and schema filter of a connection (V4.10). */
  async setFilter(id: string, filter: VisibilityFilter | undefined): Promise<void> {
    this.reload();
    const current = this.get(id);
    if (current === undefined) {
      throw new DbError('not-found', msg('Connection "{0}" does not exist', id));
    }
    const { id: _id, filter: _old, ...input } = current;
    await this.update(id, filter === undefined ? input : { ...input, filter });
  }

  async setColor(id: string, color: ConnectionColor | undefined): Promise<void> {
    this.reload();
    const project = this.projects?.get(id);
    if (project !== undefined) {
      const { color: _old, id: _id, ...rest } = project;
      await this.projects?.update(id, color === undefined ? rest : { ...rest, color });
      return;
    }
    const index = this.items.findIndex((item) => item.id === id);
    const current = this.items[index];
    if (current === undefined) {
      throw new DbError('not-found', msg('Connection "{0}" does not exist', id));
    }
    const { color: _old, ...rest } = current;
    const items = [...this.items];
    items[index] = color === undefined ? rest : { ...rest, color };
    await this.save(items);
    this.notify();
  }

  private requireFolder(name: string): void {
    if (!this.folderList.includes(name)) {
      throw new DbError('not-found', msg('Folder "{0}" does not exist', name));
    }
  }

  /** The user's connections, then those of the open project. */
  list(): ConnectionConfig[] {
    return [...this.items, ...(this.projects?.list() ?? [])];
  }

  get(id: string): ConnectionConfig | undefined {
    return this.items.find((item) => item.id === id) ?? this.projects?.get(id);
  }

  /** Fires after any change is persisted. */
  onDidChange(listener: () => void): Disposable {
    this.listeners.add(listener);
    return toDisposable(() => this.listeners.delete(listener));
  }

  async add(
    input: ConnectionInput,
    password?: string,
    ssh: SshSecretValues = {},
    options: AddOptions = {},
  ): Promise<ConnectionConfig> {
    this.reload();
    let config: ConnectionConfig;
    if (options.project === undefined) {
      config = { ...normalizeInput(input), id: crypto.randomUUID() };
      await this.save([...this.items, config]);
    } else {
      config = await this.projectsOrThrow().add(options.project, normalizeInput(input));
    }
    if (password !== undefined && password !== '') {
      await this.secrets.store(passwordSecretKey(config.id), password);
    }
    if (usesSentinels(config) && (options.sentinelPassword ?? '') !== '') {
      await this.secrets.store(sentinelSecretKey(config.id), options.sentinelPassword ?? '');
    }
    if (config.proxy !== undefined && (options.proxyPassword ?? '') !== '') {
      await this.secrets.store(proxySecretKey(config.id), options.proxyPassword ?? '');
    }
    if (usesRegistryLogin(config) && (options.registrySecret ?? '') !== '') {
      await this.secrets.store(registrySecretKey(config.id), options.registrySecret ?? '');
    }
    for (const hop of sshHopsOf(config)) {
      for (const kind of SSH_SECRET_KINDS) {
        const value = ssh[hop.id]?.[kind];
        if (value !== undefined && value !== '') {
          await this.secrets.store(sshSecretKey(config.id, hop.id, kind), value);
        }
      }
    }
    this.notify();
    return config;
  }

  async update(
    id: string,
    input: ConnectionInput,
    password: PasswordChange = { kind: 'keep' },
    ssh: SshSecretChanges = {},
    sentinelPassword: PasswordChange = { kind: 'keep' },
    proxyPassword: PasswordChange = { kind: 'keep' },
    registrySecret: PasswordChange = { kind: 'keep' },
  ): Promise<ConnectionConfig> {
    this.reload();
    const index = this.items.findIndex((item) => item.id === id);
    const before = this.items[index] ?? this.projects?.get(id);
    if (before === undefined) {
      throw new DbError('not-found', msg('Connection "{0}" does not exist', id));
    }
    let config: ConnectionConfig;
    if (index === -1) {
      config = await this.projectsOrThrow().update(id, normalizeInput(input));
    } else {
      // The form does not know the flag, so editing must not switch a connection back on.
      config = {
        ...normalizeInput(input),
        id,
        ...(before.disabled === true ? { disabled: true } : {}),
      };
      const items = [...this.items];
      items[index] = config;
      await this.save(items);
    }
    await this.applySecret(id, passwordSecretKey(id), password);
    // A connection that no longer asks Sentinels has no use for their password.
    await this.applySecret(
      id,
      sentinelSecretKey(id),
      usesSentinels(config) ? sentinelPassword : { kind: 'clear' },
    );
    // Without a proxy its password goes too.
    await this.applySecret(
      id,
      proxySecretKey(id),
      config.proxy === undefined ? { kind: 'clear' } : proxyPassword,
    );
    // A registry that is signed in to with the connection's own login has no secret of its own.
    await this.applySecret(
      id,
      registrySecretKey(id),
      usesRegistryLogin(config) ? registrySecret : { kind: 'clear' },
    );
    const kept = new Set(sshHopsOf(config).map((hop) => hop.id));
    for (const hop of sshHopsOf(config)) {
      for (const kind of SSH_SECRET_KINDS) {
        await this.applySecret(id, sshSecretKey(id, hop.id, kind), ssh[hop.id]?.[kind]);
      }
    }
    // A hop that is gone takes its secrets with it.
    for (const hop of sshHopsOf(before)) {
      if (!kept.has(hop.id)) {
        await this.deleteHopSecrets(id, hop);
      }
    }
    this.notify();
    return config;
  }

  /**
   * Switches a connection of the user's off or on without touching anything else. A
   * project connection is shared through a file, so it cannot be switched off here.
   */
  async setDisabled(id: string, disabled: boolean): Promise<void> {
    this.reload();
    const index = this.items.findIndex((item) => item.id === id);
    const before = this.items[index];
    if (before === undefined) {
      throw new DbError(
        this.projects?.get(id) === undefined ? 'not-found' : 'unsupported',
        this.projects?.get(id) === undefined
          ? msg('Connection "{0}" does not exist', id)
          : msg('A project connection cannot be disabled: the file is shared with the team'),
      );
    }
    if ((before.disabled === true) === disabled) {
      return;
    }
    const { disabled: _was, ...rest } = before;
    const items = [...this.items];
    items[index] = disabled ? { ...rest, disabled: true } : rest;
    await this.save(items);
    this.notify();
  }

  /** Removes the config and its secrets. Removing a missing id is a no-op. */
  async remove(id: string): Promise<void> {
    this.reload();
    const removed = this.get(id);
    if (removed === undefined) {
      return;
    }
    if (this.projects?.folderOf(id) === undefined) {
      await this.save(this.items.filter((item) => item.id !== id));
    } else {
      await this.projects.remove(id);
    }
    await this.deleteSecrets(removed);
    this.notify();
  }

  /**
   * Moves a connection of the user's into a project file, with its secrets, which
   * stay on this computer. The connection gets the project's id for it.
   */
  async moveToProject(id: string, folderKey: string): Promise<ConnectionConfig> {
    const source = this.items.find((item) => item.id === id);
    if (source === undefined) {
      throw new DbError('not-found', msg('Connection "{0}" is not one of your own', id));
    }
    const { id: _id, folder: _folder, ...input } = source;
    const moved = await this.projectsOrThrow().add(folderKey, input);
    await this.copySecrets(source, moved.id);
    await this.save(this.items.filter((item) => item.id !== id));
    await this.deleteSecrets(source);
    this.notify();
    return moved;
  }

  /** Takes a connection out of its project file and keeps it as the user's own. */
  async moveToUser(id: string): Promise<ConnectionConfig> {
    const source = this.projects?.get(id);
    if (source === undefined) {
      throw new DbError('not-found', msg('Connection "{0}" is not a project connection', id));
    }
    const moved: ConnectionConfig = { ...source, id: crypto.randomUUID() };
    await this.save([...this.items, moved]);
    await this.copySecrets(source, moved.id);
    await this.projectsOrThrow().remove(id);
    await this.deleteSecrets(source);
    this.notify();
    return moved;
  }

  private projectsOrThrow(): ProjectConnections {
    if (this.projects === undefined) {
      throw new DbError('unsupported', msg('Project connections are not available'));
    }
    return this.projects;
  }

  private async copySecrets(source: ConnectionConfig, targetId: string): Promise<void> {
    const password = await this.secrets.get(passwordSecretKey(source.id));
    if (password !== undefined) {
      await this.secrets.store(passwordSecretKey(targetId), password);
    }
    const sentinel = await this.secrets.get(sentinelSecretKey(source.id));
    if (sentinel !== undefined) {
      await this.secrets.store(sentinelSecretKey(targetId), sentinel);
    }
    const proxy = await this.secrets.get(proxySecretKey(source.id));
    if (proxy !== undefined) {
      await this.secrets.store(proxySecretKey(targetId), proxy);
    }
    const registry = await this.secrets.get(registrySecretKey(source.id));
    if (registry !== undefined) {
      await this.secrets.store(registrySecretKey(targetId), registry);
    }
    for (const hop of sshHopsOf(source)) {
      for (const kind of SSH_SECRET_KINDS) {
        const value = await this.secrets.get(sshSecretKey(source.id, hop.id, kind));
        if (value !== undefined) {
          await this.secrets.store(sshSecretKey(targetId, hop.id, kind), value);
        }
      }
    }
  }

  private async deleteSecrets(config: ConnectionConfig): Promise<void> {
    await this.secrets.delete(passwordSecretKey(config.id));
    await this.secrets.delete(sentinelSecretKey(config.id));
    await this.secrets.delete(proxySecretKey(config.id));
    await this.secrets.delete(registrySecretKey(config.id));
    for (const hop of sshHopsOf(config)) {
      await this.deleteHopSecrets(config.id, hop);
    }
  }

  /**
   * Copies a connection, including its secrets, under a new id. The copy is always
   * the user's own, even when the source is a project connection.
   */
  async duplicate(id: string, newName?: string): Promise<ConnectionConfig> {
    const source = this.get(id);
    if (!source) {
      throw new DbError('not-found', msg('Connection "{0}" does not exist', id));
    }
    const copy: ConnectionConfig = {
      ...source,
      id: crypto.randomUUID(),
      name: newName ?? this.copyName(source.name),
    };
    await this.save([...this.items, copy]);
    await this.copySecrets(source, copy.id);
    this.notify();
    return copy;
  }

  async getPassword(id: string): Promise<string | undefined> {
    return await this.secrets.get(passwordSecretKey(id));
  }

  /** The password of a Redis connection's Sentinels, if one is stored. */
  async getSentinelPassword(id: string): Promise<string | undefined> {
    return await this.secrets.get(sentinelSecretKey(id));
  }

  /** The password of a connection's proxy, if one is stored (V10.2.5). */
  async getProxyPassword(id: string): Promise<string | undefined> {
    return await this.secrets.get(proxySecretKey(id));
  }

  /** The password or token of a Kafka connection's own registry sign-in, if stored (V13.41). */
  async getRegistrySecret(id: string): Promise<string | undefined> {
    return await this.secrets.get(registrySecretKey(id));
  }

  /** The stored password and passphrase of every SSH hop of a connection, by hop id. */
  async getSshSecrets(id: string): Promise<Record<string, SshHopSecrets>> {
    const config = this.get(id);
    const result: Record<string, SshHopSecrets> = {};
    for (const hop of config === undefined ? [] : sshHopsOf(config)) {
      const password = await this.secrets.get(sshSecretKey(id, hop.id, 'password'));
      const passphrase = await this.secrets.get(sshSecretKey(id, hop.id, 'passphrase'));
      result[hop.id] = {
        ...(password === undefined ? {} : { password }),
        ...(passphrase === undefined ? {} : { passphrase }),
      };
    }
    return result;
  }

  /** Writes, erases or keeps one secret; an empty value erases it. */
  private async applySecret(
    id: string,
    key: string,
    change: PasswordChange | undefined,
  ): Promise<void> {
    if (change === undefined || change.kind === 'keep') {
      return;
    }
    const next = change.kind === 'set' && change.value !== '' ? change.value : undefined;
    if ((await this.secrets.get(key)) === next) {
      return;
    }
    if (next === undefined) {
      await this.secrets.delete(key);
    } else {
      await this.secrets.store(key, next);
    }
    this.secretRevisions.set(id, this.secretRevision(id) + 1);
  }

  /** Grows when a password or passphrase of the connection changes; never the secret itself. */
  secretRevision(id: string): number {
    return this.secretRevisions.get(id) ?? 0;
  }

  private async deleteHopSecrets(connectionId: string, hop: SshHop): Promise<void> {
    for (const kind of SSH_SECRET_KINDS) {
      await this.secrets.delete(sshSecretKey(connectionId, hop.id, kind));
    }
  }

  private copyName(name: string): string {
    const taken = new Set(this.list().map((item) => item.name));
    for (let attempt = 1; ; attempt++) {
      const candidate = attempt === 1 ? `${name} (copy)` : `${name} (copy ${attempt})`;
      if (!taken.has(candidate)) {
        return candidate.slice(0, CONNECTION_LIMITS.name);
      }
    }
  }

  private load(): { items: ConnectionConfig[]; folders: string[] } {
    const raw = this.state.get(CONNECTIONS_STATE_KEY);
    try {
      return this.parse(raw);
    } catch (error) {
      // Broken state must not brick the extension: start empty, keep the log loud.
      this.logger.error('Saved connections are corrupted and were ignored', error);
      return { items: [], folders: [] };
    }
  }

  private parse(raw: unknown): { items: ConnectionConfig[]; folders: string[] } {
    if (raw === undefined) {
      return { items: [], folders: [] };
    }
    const parsed = stateSchema.parse(raw);
    return tidyFolders({
      items: parsed.items,
      folders: parsed.version === 2 ? parsed.folders : [],
    });
  }

  private async save(
    items: ConnectionConfig[],
    folders: string[] = this.folderList,
  ): Promise<void> {
    const kept = withReferenced(folders, items);
    await this.state.update(CONNECTIONS_STATE_KEY, { version: 2, items, folders: kept });
    this.items = items;
    this.folderList = kept;
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch (error) {
        this.logger.warn('A connection change listener failed', error);
      }
    }
  }
}

/**
 * The path of a folder as it is kept: every name trimmed, none empty or longer than
 * 200 characters, no deeper than `MAX_FOLDER_DEPTH`.
 */
function checkedFolderPath(path: string): string {
  const names = folderSegments(path.trim()).map((name) => name.trim());
  if (names.some((name) => name === '' || name.length > CONNECTION_LIMITS.folder)) {
    throw new DbError('unsupported', msg('A folder needs a name of up to 200 characters'));
  }
  if (names.length > MAX_FOLDER_DEPTH) {
    throw new DbError('unsupported', msg('Folders nest at most {0} levels deep', MAX_FOLDER_DEPTH));
  }
  return names.join('/');
}

/**
 * The folder a form names: blank means none, stray separators are forgiven (`a//b/` is
 * `a/b`), and what is left must be a usable path.
 */
function folderOrNothing(path: string): string | undefined {
  const cleaned = cleanFolderPath(path);
  return cleaned === undefined ? undefined : checkedFolderPath(cleaned);
}

/** A connection after the folder `from` became `to` (undefined: it is not inside it). */
function relocated(config: ConnectionConfig, from: string, to: string): ConnectionConfig {
  return config.folder !== undefined && isInFolder(config.folder, from)
    ? { ...config, folder: replaceFolderPrefix(config.folder, from, to) }
    : config;
}

function withoutFolder(config: ConnectionConfig): ConnectionConfig {
  const { folder: _folder, ...rest } = config;
  return rest;
}

/**
 * Every folder a connection names is listed, even if the list lost it, and so is every
 * folder around a nested one (V13.8), before what it holds.
 */
function withReferenced(folders: readonly string[], items: readonly ConnectionConfig[]): string[] {
  const named = items.flatMap((item) => (item.folder === undefined ? [] : [item.folder]));
  return withAncestors([...folders, ...named]);
}

/** What was saved, with stray separators and blanks taken out of the folder paths. */
function tidyFolders(state: { items: ConnectionConfig[]; folders: string[] }): {
  items: ConnectionConfig[];
  folders: string[];
} {
  return {
    items: state.items.map((item) => {
      const folder = cleanFolderPath(item.folder);
      if (folder === item.folder) {
        return item;
      }
      return folder === undefined ? withoutFolder(item) : { ...item, folder };
    }),
    folders: [...new Set(state.folders.flatMap((folder) => cleanFolderPath(folder) ?? []))],
  };
}

/** Trims text fields and drops empty optional ones, with a final validity check. */
function normalizeInput(input: ConnectionInput): ConnectionInput {
  const trim = (value: string | undefined): string | undefined => {
    const trimmed = value?.trim();
    return trimmed === '' ? undefined : trimmed;
  };
  // Fields that do not apply to the driver kind are dropped, not stored.
  const file = isFileDriver(input.driver);
  const normalized: ConnectionInput = {
    name: input.name.trim(),
    driver: input.driver,
    host: file ? undefined : trim(input.host),
    port: file ? undefined : input.port,
    user: file ? undefined : trim(input.user),
    // etcd has one key space and no database to pick.
    database:
      file || input.driver === 'etcd' || input.driver === 'kafka'
        ? undefined
        : trim(input.database),
    // A plugin driver may read a file as well as connect to a server (V12.7).
    file: file || input.driver === 'plugin' ? trim(input.file) : undefined,
    plugin: input.driver === 'plugin' ? input.plugin : undefined,
    // Only SQLite among the file databases may sit behind SSH: its file is then remote (V12.8).
    ssh: input.ssh === undefined ? undefined : normalizeTunnel(input.ssh),
    socket: file || !supportsSocket(input.driver) ? undefined : trim(input.socket),
    proxy: file || input.proxy === undefined ? undefined : normalizeProxy(input.proxy),
    ssl: file || input.ssl === undefined ? undefined : normalizeSsl(input.ssl),
    folder: input.folder === undefined ? undefined : folderOrNothing(input.folder),
    color: input.color,
    // Only a set flag is stored, so configs stay the same as before for everyone else.
    production: input.production === true ? true : undefined,
    readOnly: input.readOnly === true ? true : undefined,
    // Changing a file on a server is for a SQLite file behind SSH, and only if nothing forbids it.
    remoteWrite:
      input.remoteWrite === true && isRemoteFile(input) && input.readOnly !== true
        ? true
        : undefined,
    options: normalizeOptions(input.options, input.driver),
    filter: normalizeFilter(input.filter, input.driver),
    redis: input.driver === 'redis' ? normalizeRedis(input.redis) : undefined,
    mongo: input.driver === 'mongodb' ? normalizeMongo(input.mongo) : undefined,
    elastic: input.driver === 'elasticsearch' ? normalizeElastic(input.elastic) : undefined,
    kafka: input.driver === 'kafka' ? normalizeKafka(input.kafka) : undefined,
  };
  const problems = connectionProblems(normalized);
  if (problems.length > 0) {
    throw new DbError('unsupported', msg('Invalid connection: {0}', problems.join(', ')));
  }
  return normalized;
}

/** Trimmed patterns without blanks and repeats; a list or filter left empty goes away. */
function normalizeFilter(
  filter: VisibilityFilter | undefined,
  driver: DriverId,
): VisibilityFilter | undefined {
  const support = filterSupport(driver);
  const clean = (patterns: readonly string[] | undefined): string[] | undefined => {
    const kept = [...new Set((patterns ?? []).map((pattern) => pattern.trim()))].filter(
      (pattern) => pattern !== '',
    );
    return kept.length === 0 ? undefined : kept;
  };
  const databases = support.databases ? clean(filter?.databases) : undefined;
  const schemas = support.schemas ? clean(filter?.schemas) : undefined;
  if (databases === undefined && schemas === undefined) {
    return undefined;
  }
  return {
    ...(databases === undefined ? {} : { databases }),
    ...(schemas === undefined ? {} : { schemas }),
  };
}

/**
 * Options the driver honours, with text trimmed; empty ones are dropped, and no
 * options at all is `undefined`, so plain connections are stored as before.
 */
function normalizeOptions(
  options: ConnectionOptions | undefined,
  driver: DriverId,
): ConnectionOptions | undefined {
  if (options === undefined) {
    return undefined;
  }
  const support = optionSupport(driver);
  const text = (value: string | undefined): string | undefined => {
    const trimmed = value?.trim();
    return trimmed === '' ? undefined : trimmed;
  };
  const initSql = text(options.initSql);
  const timeZone = support.timeZone ? text(options.timeZone) : undefined;
  const charset = support.charset ? text(options.charset) : undefined;
  const kept: ConnectionOptions = {
    ...(support.connectTimeout && options.connectTimeout !== undefined
      ? { connectTimeout: options.connectTimeout }
      : {}),
    ...(options.queryTimeout === undefined ? {} : { queryTimeout: options.queryTimeout }),
    // 0 is "never", the same as leaving it out.
    ...(support.keepAlive && options.keepAlive !== undefined && options.keepAlive > 0
      ? { keepAlive: options.keepAlive }
      : {}),
    ...(support.sessionTimeout === true && options.sessionTimeout !== undefined
      ? { sessionTimeout: options.sessionTimeout }
      : {}),
    ...(initSql === undefined ? {} : { initSql }),
    ...(timeZone === undefined ? {} : { timeZone }),
    ...(charset === undefined ? {} : { charset }),
  };
  return Object.keys(kept).length === 0 ? undefined : kept;
}

/**
 * Standalone is the default and is not stored; the master name belongs to Sentinel
 * mode and the Sentinel user too, and blank node rows are dropped.
 */
function normalizeRedis(redis: RedisSettings | undefined): RedisSettings | undefined {
  if (redis === undefined || redis.mode === 'standalone') {
    return undefined;
  }
  const trim = (value: string | undefined): string | undefined => {
    const trimmed = value?.trim();
    return trimmed === '' ? undefined : trimmed;
  };
  const nodes = (redis.nodes ?? [])
    .filter((node) => node.host.trim() !== '' || node.port !== undefined)
    .map((node) => ({
      host: node.host.trim(),
      ...(node.port === undefined ? {} : { port: node.port }),
    }));
  const masterName = redis.mode === 'sentinel' ? trim(redis.masterName) : undefined;
  const sentinelUser = redis.mode === 'sentinel' ? trim(redis.sentinelUser) : undefined;
  return {
    mode: redis.mode,
    ...(masterName === undefined ? {} : { masterName }),
    ...(nodes.length === 0 ? {} : { nodes }),
    ...(sentinelUser === undefined ? {} : { sentinelUser }),
  };
}

/**
 * A direct connection with nothing else set is the default and is not stored; the set
 * name and the other members belong to replica set mode, and blank rows are dropped.
 */
function normalizeMongo(mongo: MongoSettings | undefined): MongoSettings | undefined {
  if (mongo === undefined) {
    return undefined;
  }
  const trim = (value: string | undefined): string | undefined => {
    const trimmed = value?.trim();
    return trimmed === '' ? undefined : trimmed;
  };
  const replicaSet = mongo.mode === 'replicaSet' ? trim(mongo.replicaSet) : undefined;
  const nodes =
    mongo.mode === 'replicaSet'
      ? (mongo.nodes ?? [])
          .filter((node) => node.host.trim() !== '' || node.port !== undefined)
          .map((node) => ({
            host: node.host.trim(),
            ...(node.port === undefined ? {} : { port: node.port }),
          }))
      : [];
  const authSource = trim(mongo.authSource);
  const normalized: MongoSettings = {
    mode: mongo.mode,
    ...(replicaSet === undefined ? {} : { replicaSet }),
    ...(nodes.length === 0 ? {} : { nodes }),
    ...(authSource === undefined ? {} : { authSource }),
    ...(mongo.authMechanism === undefined ? {} : { authMechanism: mongo.authMechanism }),
  };
  return Object.keys(normalized).length === 1 && normalized.mode === 'direct'
    ? undefined
    : normalized;
}

/** Basic sign-in at the root is the default and is not stored. */
function normalizeElastic(elastic: ElasticSettings | undefined): ElasticSettings | undefined {
  const prefix = elastic?.pathPrefix?.trim().replace(/\/+$/, '') ?? '';
  if (elastic === undefined || (elastic.auth === 'basic' && prefix === '')) {
    return undefined;
  }
  return { auth: elastic.auth, ...(prefix === '' ? {} : { pathPrefix: prefix }) };
}

/**
 * No SASL and no registry is the default and is not stored; neither is the registry's
 * sign-in with the connection's login, and a sign-in of its own only goes with a registry.
 */
function normalizeKafka(kafka: KafkaSettings | undefined): KafkaSettings | undefined {
  if (kafka === undefined) {
    return undefined;
  }
  const registry = kafka.registry?.trim() ?? '';
  if (kafka.sasl === 'none' && registry === '') {
    return undefined;
  }
  const auth = registry === '' ? 'connection' : (kafka.registryAuth ?? 'connection');
  const user = auth === 'basic' ? (kafka.registryUser?.trim() ?? '') : '';
  return {
    sasl: kafka.sasl,
    ...(registry === '' ? {} : { registry }),
    ...(auth === 'connection' ? {} : { registryAuth: auth }),
    ...(user === '' ? {} : { registryUser: user }),
  };
}

/** True for a Kafka connection whose registry is signed in to with a login of its own. */
function usesRegistryLogin(config: ConnectionInput): boolean {
  const auth = config.kafka?.registryAuth;
  return (
    config.driver === 'kafka' &&
    (config.kafka?.registry ?? '') !== '' &&
    (auth === 'basic' || auth === 'bearer')
  );
}

/** True for a Redis connection that finds its master through Sentinels. */
function usesSentinels(config: ConnectionInput): boolean {
  return config.driver === 'redis' && config.redis?.mode === 'sentinel';
}

export function normalizeProxy(proxy: ProxySettings): ProxySettings {
  const user = proxy.user?.trim();
  return {
    kind: proxy.kind,
    host: proxy.host.trim(),
    ...(proxy.port === undefined ? {} : { port: proxy.port }),
    ...(user === undefined || user === '' ? {} : { user }),
  };
}

function normalizeSsl(ssl: SslSettings): SslSettings {
  const ca = ssl.ca?.trim();
  const cert = ssl.cert?.trim();
  const key = ssl.key?.trim();
  return {
    mode: ssl.mode,
    ...(ca === undefined || ca === '' ? {} : { ca }),
    ...(cert === undefined || cert === '' ? {} : { cert }),
    ...(key === undefined || key === '' ? {} : { key }),
  };
}

export function normalizeTunnel(ssh: SshTunnelConfig): SshTunnelConfig {
  const jumps = (ssh.jumps ?? []).map(normalizeHop);
  return { ...normalizeHop(ssh), ...(jumps.length === 0 ? {} : { jumps }) };
}

/** Only the fields of the hop's auth method are kept: a key path is not stored for `agent`. */
function normalizeHop(hop: SshHop): SshHop {
  const trim = (value: string | undefined): string | undefined => {
    const trimmed = value?.trim();
    return trimmed === '' ? undefined : trimmed;
  };
  const keyFile = hop.auth === 'key' ? trim(hop.keyFile) : undefined;
  const agentSocket = hop.auth === 'agent' ? trim(hop.agentSocket) : undefined;
  const algorithms = cleanAlgorithms(hop.algorithms);
  return {
    id: hop.id,
    host: hop.host.trim(),
    ...(hop.port === undefined ? {} : { port: hop.port }),
    user: hop.user.trim(),
    auth: hop.auth,
    ...(keyFile === undefined ? {} : { keyFile }),
    ...(agentSocket === undefined ? {} : { agentSocket }),
    ...(algorithms === undefined ? {} : { algorithms }),
  };
}
