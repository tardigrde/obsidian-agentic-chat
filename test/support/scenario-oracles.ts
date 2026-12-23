/**
 * The pure part of the scenario oracles (plan B3). A scenario checks four
 * things after it acts: what the user sees, what changed in the vault, what the
 * session file recorded, and what reached the wire. The checks that need no
 * browser live here, so vitest proves them (a check that cannot fail is a lying
 * test). The e2e support module only collects the data.
 *
 * Every check is strict on purpose: a scenario lists every vault change it
 * expects, so an unexpected write, edit, or delete fails the scenario.
 */

export type VaultSnapshot = Record<string, string>;

export interface VaultDiff {
  created: Record<string, string>;
  changed: Record<string, string>;
  removed: string[];
}

export function diffVault(before: VaultSnapshot, after: VaultSnapshot): VaultDiff {
  const diff: VaultDiff = { created: {}, changed: {}, removed: [] };
  for (const [path, content] of Object.entries(after)) {
    if (!(path in before)) diff.created[path] = content;
    else if (before[path] !== content) diff.changed[path] = content;
  }
  for (const path of Object.keys(before)) if (!(path in after)) diff.removed.push(path);
  diff.removed.sort();
  return diff;
}

export interface VaultExpectation {
  /** Path to the exact content of every note the turn created. */
  created?: Record<string, string>;
  /** Path to the exact new content of every note the turn changed. */
  changed?: Record<string, string>;
  removed?: string[];
}

/** Failures, empty when the vault changed exactly as expected. */
export function checkVault(diff: VaultDiff, expected: VaultExpectation = {}): string[] {
  const failures: string[] = [];
  compareMap("created", diff.created, expected.created ?? {}, failures);
  compareMap("changed", diff.changed, expected.changed ?? {}, failures);
  const wantRemoved = [...(expected.removed ?? [])].sort();
  if (JSON.stringify(diff.removed) !== JSON.stringify(wantRemoved)) {
    failures.push(`vault removed: expected ${JSON.stringify(wantRemoved)}, got ${JSON.stringify(diff.removed)}`);
  }
  return failures;
}

function compareMap(label: string, actual: Record<string, string>, expected: Record<string, string>, failures: string[]): void {
  for (const [path, content] of Object.entries(expected)) {
    if (!(path in actual)) failures.push(`vault ${label}: ${path} was expected and is missing`);
    else if (actual[path] !== content) failures.push(`vault ${label}: ${path} has ${JSON.stringify(actual[path])}, expected ${JSON.stringify(content)}`);
  }
  for (const path of Object.keys(actual)) {
    if (!(path in expected)) failures.push(`vault ${label}: unexpected ${path}`);
  }
}

export interface SessionEntry {
  type?: string;
  message?: {
    role?: string;
    content?: unknown;
    toolCallId?: string;
    toolName?: string;
    isError?: boolean;
    stopReason?: string;
  };
  [key: string]: unknown;
}

/** Every JSON line of a session file. A line that is not JSON is a failure of the file, so it throws. */
export function parseSession(text: string): SessionEntry[] {
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line, index) => {
      try {
        return JSON.parse(line) as SessionEntry;
      } catch {
        throw new Error(`session line ${index + 1} is not JSON: ${line.slice(0, 80)}`);
      }
    });
}

export interface SessionExpectation {
  /** Message roles in order, for example ["user", "assistant", "toolResult", "assistant"]. */
  roles?: string[];
  /** Stop reason of each assistant message in order, for example ["toolUse", "stop"] or ["aborted"]. */
  stopReasons?: string[];
  /** Tool results by call id: the file must hold one result for each, with this error flag. */
  toolResults?: Record<string, { isError: boolean }>;
  /** Strings the file must contain (after JSON parse, in any entry). */
  contains?: string[];
  /** Strings the file must not contain: a denied write's text, a private note's text. */
  absent?: string[];
  /**
   * Entry types that must survive a rewind or a compaction (for example `["file_checkpoint", "diagnostics"]`).
   * The scenario takes a snapshot with `snapshotSession()` just before the rewind or `/compact`;
   * at the end every entry of a listed type in the snapshot must be in the file once, matched by `id`, or by its content when a rewind gave it a new `id` and `parentId`.
   */
  keeps?: string[];
}

/** Entries of the listed types that were in `before` and are not in `after` exactly once, matched by `id` or by content (a rewind writes them again with new ids). */
function sameContent(left: SessionEntry, right: SessionEntry): boolean {
  const strip = ({ id: _id, parentId: _parentId, ...rest }: SessionEntry & { parentId?: unknown }) => JSON.stringify(rest);
  return strip(left) === strip(right);
}

export function checkSessionKeeps(before: SessionEntry[], after: SessionEntry[], types: string[]): string[] {
  const failures: string[] = [];
  for (const entry of before) {
    if (!entry.type || !types.includes(entry.type)) continue;
    const count = after.filter((item) => item.id === entry.id || sameContent(item, entry)).length;
    if (count !== 1) failures.push(`session entry ${String(entry.id)} (${entry.type}) was in the file before the rewind or compaction; it is there ${count} times now, expected once`);
  }
  return failures;
}

export function checkSession(entries: SessionEntry[], expected: SessionExpectation = {}): string[] {
  const failures: string[] = [];
  const messages = entries.filter((entry) => entry.type === "message").map((entry) => entry.message ?? {});
  if (expected.roles) {
    const roles = messages.map((message) => message.role ?? "?");
    if (JSON.stringify(roles) !== JSON.stringify(expected.roles)) failures.push(`session roles: expected ${JSON.stringify(expected.roles)}, got ${JSON.stringify(roles)}`);
  }
  if (expected.stopReasons) {
    const reasons = messages.filter((message) => message.role === "assistant").map((message) => message.stopReason ?? "?");
    if (JSON.stringify(reasons) !== JSON.stringify(expected.stopReasons)) failures.push(`session stop reasons: expected ${JSON.stringify(expected.stopReasons)}, got ${JSON.stringify(reasons)}`);
  }
  for (const [id, want] of Object.entries(expected.toolResults ?? {})) {
    const results = messages.filter((message) => message.role === "toolResult" && message.toolCallId === id);
    if (results.length !== 1) failures.push(`session tool result ${id}: expected exactly one, got ${results.length}`);
    else if (Boolean(results[0]?.isError) !== want.isError) failures.push(`session tool result ${id}: isError is ${Boolean(results[0]?.isError)}, expected ${want.isError}`);
  }
  const raw = JSON.stringify(entries);
  for (const needle of expected.contains ?? []) if (!raw.includes(JSON.stringify(needle).slice(1, -1))) failures.push(`session lacks ${JSON.stringify(needle)}`);
  for (const needle of expected.absent ?? []) if (raw.includes(JSON.stringify(needle).slice(1, -1))) failures.push(`session holds ${JSON.stringify(needle)}, which must not be there`);
  return failures;
}

export interface WireRequestLike {
  path: string;
  /** The gateway always sets it; the unit tests of these checks do not. */
  headers?: Record<string, string>;
  body: Record<string, unknown> | undefined;
}

export interface WireExpectation {
  /** The number of chat requests the turn sent. */
  requests?: number;
  /** Strings that must appear in the body of the request at this index (0 is the first). */
  bodyContains?: Array<{ request: number; text: string }>;
  /** Strings that must appear in no request body at all: private note text, a secret. */
  bodyAbsent?: string[];
  /** Tool names the request at `toolsRequest` (default the first) offered to the model. */
  toolsOffered?: string[];
  /** Tool names that request must not offer (a read-only child must not get write). */
  toolsAbsent?: string[];
  /** Which request the tool checks read (default 0). */
  toolsRequest?: number;
  /** A check only the scenario can write, for example one over the requests of a child. Returns its failures. */
  custom?: (requests: WireRequestLike[]) => string[];
}

export function checkWire(requests: WireRequestLike[], expected: WireExpectation = {}): string[] {
  const failures: string[] = [];
  if (expected.requests !== undefined && requests.length !== expected.requests) failures.push(`wire: expected ${expected.requests} chat requests, got ${requests.length}`);
  for (const { request, text } of expected.bodyContains ?? []) {
    const body = requests[request]?.body;
    if (!body) failures.push(`wire: request ${request} does not exist`);
    else if (!JSON.stringify(body).includes(JSON.stringify(text).slice(1, -1))) failures.push(`wire: request ${request} lacks ${JSON.stringify(text)}`);
  }
  for (const text of expected.bodyAbsent ?? []) {
    const index = requests.findIndex((request) => JSON.stringify(request.body ?? {}).includes(JSON.stringify(text).slice(1, -1)));
    if (index >= 0) failures.push(`wire: request ${index} holds ${JSON.stringify(text)}, which must not reach the model`);
  }
  if (expected.toolsOffered || expected.toolsAbsent) {
    const index = expected.toolsRequest ?? 0;
    const tools = ((requests[index]?.body?.tools as Array<{ function?: { name?: string } }> | undefined) ?? []).map((entry) => entry.function?.name ?? "?");
    for (const name of expected.toolsOffered ?? []) if (!tools.includes(name)) failures.push(`wire: request ${index} does not offer the ${name} tool`);
    for (const name of expected.toolsAbsent ?? []) if (tools.includes(name)) failures.push(`wire: request ${index} offers the ${name} tool, which it must not`);
  }
  failures.push(...(expected.custom?.(requests) ?? []));
  return failures;
}
