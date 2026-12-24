// Moves a connection to its new settings once it was edited: sessions opened before that
// still talk to the old server. Idle ones are closed and open again when they are next
// needed; one with an open transaction only when the user agrees to lose it.

import type { Disposable } from '../core/disposable';
import type { Logger } from '../core/logging/logger';
import type { ConnectionManager, StaleOwner } from './connection-manager';
import type { ConnectionStore } from './connection-store';

export interface StaleSessionsDeps {
  readonly store: Pick<ConnectionStore, 'onDidChange'>;
  readonly manager: Pick<ConnectionManager, 'connectedIds' | 'staleOwners' | 'release'>;
  /** Asks whether to roll back this many open transactions; false keeps the sessions. */
  readonly confirm: (connectionId: string, open: number) => Promise<boolean>;
  /** What was read from the old server is no longer true: forget it. */
  readonly onChanged: (connectionId: string) => void;
  readonly logger: Logger;
}

/** Owner keys of tasks and pages, which take their session anew for every step. */
const TASK = 'task:';

export class StaleSessions implements Disposable {
  private readonly logger: Logger;
  private readonly subscription: Disposable;
  /** Settings the user has kept an owner's old session against, by owner. */
  private readonly kept = new Map<string, string>();
  private readonly asking = new Set<string>();

  constructor(private readonly deps: StaleSessionsDeps) {
    this.logger = deps.logger.child('connections');
    this.subscription = deps.store.onDidChange(() => {
      for (const connectionId of deps.manager.connectedIds()) {
        void this.check(connectionId);
      }
    });
  }

  dispose(): void {
    this.subscription.dispose();
  }

  /** Closes what can be closed at once, then asks about the rest. Never throws. */
  private async check(connectionId: string): Promise<void> {
    try {
      const stale = this.owners(connectionId);
      if (stale.length === 0) {
        return;
      }
      this.deps.onChanged(connectionId);
      await this.close(stale.filter((entry) => !entry.inTransaction));
      await this.ask(connectionId);
    } catch (error) {
      this.logger.warn('Could not close the sessions of an edited connection', error);
    }
  }

  private async ask(connectionId: string): Promise<void> {
    if (this.asking.has(connectionId)) {
      return;
    }
    this.asking.add(connectionId);
    try {
      for (;;) {
        const open = this.owners(connectionId).filter(
          (entry) => entry.inTransaction && this.kept.get(entry.owner) !== entry.settings,
        );
        if (open.length === 0) {
          return;
        }
        if (await this.deps.confirm(connectionId, open.length)) {
          // The user may have committed, or run something, while the question was open.
          const still = new Set(this.owners(connectionId).map((entry) => entry.owner));
          await this.close(open.filter((entry) => still.has(entry.owner)));
          return;
        }
        for (const entry of open) {
          this.kept.set(entry.owner, entry.settings);
        }
        // Settings changed again under the open question are a question of their own.
      }
    } finally {
      this.asking.delete(connectionId);
    }
  }

  /** A task holds its session to the end of its work and lets it go itself. */
  private owners(connectionId: string): StaleOwner[] {
    return this.deps.manager
      .staleOwners(connectionId)
      .filter((entry) => !entry.owner.startsWith(TASK));
  }

  private async close(entries: readonly StaleOwner[]): Promise<void> {
    for (const { owner } of entries) {
      this.kept.delete(owner);
      this.logger.info(`Closing the session of "${owner}": its connection was edited`);
      await this.deps.manager.release(owner);
    }
  }
}
