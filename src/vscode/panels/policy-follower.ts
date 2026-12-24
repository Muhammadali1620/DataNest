// A page stays open while its connection is edited. Its changes are checked against the
// policy of the moment (`livePolicy`); this tells the page itself, so a connection made
// read-only does not go on offering buttons that would only be refused.

import type { Disposable } from '../../core/disposable';
import type { WritePolicy } from '../../services/write-policy';

/** Fires after any connection was edited. */
export type SettingsEvent = (listener: () => void) => Disposable;

/** Calls `changed` when the connection became read-only or production, or stopped being so. */
export function followPolicy(
  policy: WritePolicy,
  onSettingsChange: SettingsEvent,
  changed: () => void,
): Disposable {
  const now = (): string => `${String(policy.readOnly)} ${String(policy.production)}`;
  let last = now();
  return onSettingsChange(() => {
    const current = now();
    if (current !== last) {
      last = current;
      changed();
    }
  });
}
