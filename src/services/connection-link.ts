// What a session depends on of its connection's settings. A session opened before the
// settings changed still talks to the old server, with the old rights, while the tree and
// the status bar already show the new ones; these keys tell such a session apart.

import type { ConnectionInput, SshHop } from '../shared/connection';
import { effectivePort, effectiveSshPort, sshHopsOf } from '../shared/connection';

/** The same text for the same value, whatever order its fields were written in. */
function stable(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    typeof inner === 'object' && inner !== null && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : inner,
  );
}

/**
 * Everything a session takes from the settings when it opens. How the connection looks
 * (name, folder, color, filter), whether changes are asked about (production) and the time
 * a statement may run are read when they are needed, so changing them leaves sessions alone.
 */
export function linkKeyOf(
  config: ConnectionInput & { readonly id?: string; readonly disabled?: boolean },
  secretRevision: number,
): string {
  const {
    id: _id,
    name: _name,
    folder: _folder,
    color: _color,
    production: _production,
    filter: _filter,
    disabled: _disabled,
    options = {},
    ...link
  } = config;
  const { queryTimeout: _queryTimeout, ...session } = options;
  return stable([link, session, secretRevision]);
}

const hopPlace = (hop: SshHop): readonly unknown[] => [hop.host, effectiveSshPort(hop)];

/**
 * Which server the settings lead to: rows read from one must not be saved to, or read again
 * from, another. The login, timeouts and TLS do not decide that.
 */
export function serverKeyOf(config: ConnectionInput): string {
  return stable([
    config.driver,
    config.plugin,
    config.host?.toLowerCase(),
    effectivePort(config),
    config.socket,
    config.file,
    config.database,
    sshHopsOf(config).map(hopPlace),
  ]);
}
