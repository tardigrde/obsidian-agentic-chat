import { deprecated } from "../deprecations";
import {
  MCP_SECRET_SLOTS,
  SETTINGS_SECRET_SLOTS,
  mcpSecretId,
  normalizeSecretId,
  type SecretStore,
} from "./secret-store";

/** A legacy plaintext secret the store refused; held in memory for this session only. */
export interface LegacySecretMigrationFailure {
  readonly secretId: string;
  readonly value: string;
  readonly error: unknown;
}

type TakeSecret = (
  record: Record<string, unknown>,
  valueKey: string,
  secretIdKey: string,
  defaultSecretId: string,
) => void;

/**
 * One-time migration of the plaintext secret keys that pre-secretStorage
 * data.json files carried. The legacy keys are read once, written to the
 * secret store, and then deleted from the raw stored object before
 * `mergeSettings` runs. No deprecated plaintext field is part of the public
 * settings surface; runtime settings only hold an in-memory secret cache that
 * `hydrateSettingsSecrets` fills from the store.
 *
 * The migration is idempotent: a second load has no legacy keys to move.
 * A value already in the store wins over the legacy plaintext, so a stale
 * synced data.json cannot clobber a rotated key.
 *
 * Never throws: a value the store refuses is returned as a failure. The caller
 * keeps it in memory for this session through {@link withUnmigratedSecrets};
 * the plaintext key is still deleted, so it is never written back to data.json.
 */
export function migrateLegacyPlaintextSecrets(stored: unknown, store: SecretStore): LegacySecretMigrationFailure[] {
  const failures: LegacySecretMigrationFailure[] = [];
  const root = asRecord(stored);
  if (!root) return failures;
  const takeSecret: TakeSecret = (record, valueKey, secretIdKey, defaultSecretId) =>
    takeSecretInto(record, valueKey, secretIdKey, defaultSecretId, store, failures);

  for (const slot of SETTINGS_SECRET_SLOTS) {
    const parent = recordAt(root, slot.valuePath.slice(0, -1));
    if (!parent) continue;
    takeSecret(parent, lastSegment(slot.valuePath), lastSegment(slot.secretIdPath), slot.defaultSecretId);
  }

  const mcpState = asRecord(asRecord(root.plugins)?.mcpState);
  for (const [id, rawState] of Object.entries(mcpState ?? {})) {
    const state = asRecord(rawState);
    if (state) migrateMcpRecord(state, id || "server", takeSecret);
  }
  return failures;
}

/**
 * The console line for failed migrations: secret ids only. The store's error
 * object is left out because a store may echo the value it refused (#493).
 */
export function unmigratedSecretsLogLine(failures: readonly LegacySecretMigrationFailure[]): string {
  return `Agentic chat: could not move legacy secrets to secure storage (${failures.map((f) => f.secretId).join(", ")})`;
}

/**
 * Read-through overlay for hydration: serves values the migration could not
 * write to the store, for this session only. Writes go to the underlying store.
 */
export function withUnmigratedSecrets(
  store: SecretStore,
  failures: readonly LegacySecretMigrationFailure[],
): SecretStore {
  if (failures.length === 0) return store;
  const pending = new Map(failures.map((failure) => [normalizeSecretId(failure.secretId), failure.value]));
  return {
    getSecret: (id) => store.getSecret(id) || pending.get(normalizeSecretId(id)) || "",
    setSecret: (id, value) => store.setSecret(id, value),
    deleteSecret: (id) => {
      pending.delete(normalizeSecretId(id));
      store.deleteSecret(id);
    },
  };
}

function migrateMcpRecord(record: Record<string, unknown>, serverId: string, takeSecret: TakeSecret): void {
  const takeSlot = (target: Record<string, unknown>, slot: (typeof MCP_SECRET_SLOTS)[number]): void => {
    takeSecret(target, slot.valueKey, slot.secretIdKey, mcpSecretId(serverId, slot.secretKind));
  };
  for (const slot of MCP_SECRET_SLOTS) {
    if (slot.scope === "server") takeSlot(record, slot);
  }
  const oauth = asRecord(record.oauth);
  if (!oauth) return;
  for (const slot of MCP_SECRET_SLOTS) {
    if (slot.scope === "oauth") takeSlot(oauth, slot);
  }
}

/**
 * Read and remove one legacy plaintext value, moving it to the secret store
 * when non-empty. The record's secret-id field ends up naming the id the
 * value lives under, so hydration finds it.
 */
function takeSecretInto(
  record: Record<string, unknown>,
  valueKey: string,
  secretIdKey: string,
  defaultSecretId: string,
  store: SecretStore,
  failures: LegacySecretMigrationFailure[],
): void {
  const value = record[valueKey];
  delete record[valueKey];
  if (typeof value !== "string" || !value.trim()) return;
  deprecated("secrets-legacy-plaintext");
  const secret = value.trim();
  const configuredId = stringValue(record[secretIdKey]);
  if (configuredId) {
    try {
      keepSecret(store, configuredId, secret);
      return;
    } catch {
      // A malformed persisted secret id must not block startup; fall back to
      // the stable default id below and repoint the record at it.
    }
  }
  record[secretIdKey] = defaultSecretId;
  try {
    keepSecret(store, defaultSecretId, secret);
  } catch (error) {
    failures.push({ secretId: defaultSecretId, value: secret, error });
  }
}

/** Write the legacy value only when the store has none: an existing (possibly rotated) value wins. */
function keepSecret(store: SecretStore, id: string, value: string): void {
  if (store.getSecret(id).trim()) return;
  store.setSecret(id, value);
}

function recordAt(root: Record<string, unknown>, path: readonly string[]): Record<string, unknown> | undefined {
  let current = root;
  for (const segment of path) {
    const next = asRecord(current[segment]);
    if (!next) return undefined;
    current = next;
  }
  return current;
}

function lastSegment(path: readonly string[]): string {
  return path[path.length - 1];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}


function stringValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
