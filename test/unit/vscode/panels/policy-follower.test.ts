import { describe, expect, it, vi } from 'vitest';
import { livePolicy } from '../../../../src/services/write-policy';
import type { ConnectionConfig } from '../../../../src/shared/connection';
import { followPolicy } from '../../../../src/vscode/panels/policy-follower';

function setup() {
  let config: ConnectionConfig = { id: 'c', name: 'Live', driver: 'redis', host: 'h' };
  const listeners = new Set<() => void>();
  const changed = vi.fn();
  const following = followPolicy(
    livePolicy(() => config),
    (listener) => {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    changed,
  );
  const edit = (change: Partial<ConnectionConfig>): void => {
    config = { ...config, ...change };
    for (const listener of listeners) {
      listener();
    }
  };
  return { changed, edit, following };
}

describe('followPolicy', () => {
  it('tells the page when the connection becomes read-only, production, or neither', () => {
    const { changed, edit } = setup();
    edit({ readOnly: true });
    expect(changed).toHaveBeenCalledTimes(1);
    edit({ production: true });
    edit({ readOnly: false, production: false });
    expect(changed).toHaveBeenCalledTimes(3);
  });

  it('stays quiet about other edits', () => {
    const { changed, edit } = setup();
    edit({ name: 'Renamed', color: 'red' });
    edit({ host: 'other' });
    expect(changed).not.toHaveBeenCalled();
  });

  it('stops with the page', () => {
    const { changed, edit, following } = setup();
    following.dispose();
    edit({ readOnly: true });
    expect(changed).not.toHaveBeenCalled();
  });
});
