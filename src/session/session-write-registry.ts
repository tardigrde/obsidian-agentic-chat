import type { DataAdapter } from "obsidian";

export interface SessionWriteOwnership {
  temps: Set<string>;
  backups: Set<string>;
  deleted: Set<string>; // Session files deleted by any manager over this adapter.
}

/**
 * Shared by every chat tab over one vault. "Is this temp/backup mine?" must be
 * answered across all managers, not per instance. Keyed by adapter so separate
 * vaults (and separate test adapters) never share entries.
 */
export class SessionWriteRegistry {
  private readonly ownershipByAdapter = new WeakMap<DataAdapter, SessionWriteOwnership>();

  ownershipFor(adapter: DataAdapter): SessionWriteOwnership {
    let ownership = this.ownershipByAdapter.get(adapter);
    if (!ownership) {
      ownership = { temps: new Set(), backups: new Set(), deleted: new Set() };
      this.ownershipByAdapter.set(adapter, ownership);
    }
    return ownership;
  }
}
