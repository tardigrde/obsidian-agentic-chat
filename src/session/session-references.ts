import type { DataAdapter } from "obsidian";
import { collectArtifactIdsFromMessages } from "../artifacts/artifact-references";
import {
  CURRENT_SESSION_VERSION,
  parseSessionEntries,
  sessionHeaderVersion,
  type MessageSessionEntry,
  type PendingReportSessionEntry,
} from "./jsonl";

/** Artifact ids referenced by any readable session file, including waiting reports. */
export async function referencedArtifactIdsInSessions(
  adapter: DataAdapter,
  sessionDir: string,
  listSessionPaths: (files: string[]) => string[],
  readContent: (path: string) => Promise<string>,
): Promise<Set<string>> {
  const listing = await adapter.list(sessionDir);
  const ids = new Set<string>();
  for (const path of listSessionPaths(listing.files)) {
    try {
      const entries = parseSessionEntries(await readContent(path));
      const header = entries[0];
      if (header?.type !== "session" || sessionHeaderVersion(header) > CURRENT_SESSION_VERSION) continue;
      const messages = entries
        .filter(
          (entry): entry is MessageSessionEntry | PendingReportSessionEntry =>
            entry.type === "message" || entry.type === "pending_report",
        )
        .map((entry) => entry.message);
      for (const id of collectArtifactIdsFromMessages(messages)) ids.add(id);
    } catch {
      // A broken session file should not block artifact cleanup for the rest.
    }
  }
  return ids;
}
