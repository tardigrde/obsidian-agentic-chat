import type { App } from "obsidian";
import { assertDeletableTree, DeleteRefusedError } from "../vault/delete-guard";
import { normalizedPathArgs, pluginsFolderHit } from "../vault/path";
import { pluginsFolderMessage, type PrivateMatcher } from "../vault/private-rules";
import { UNDOABLE_TOOLS } from "./undo";

/** Why a mutating call must fail (plugins folder, protected content below a folder), or null. */
export async function refusedChange(
  app: App,
  toolName: string,
  args: unknown,
  pluginsFolder: string | undefined,
  isPathIgnored?: PrivateMatcher,
): Promise<string | null> {
  if (!UNDOABLE_TOOLS.has(toolName)) return null;
  for (const path of normalizedPathArgs(args)) {
    const folder = pluginsFolderHit(path, pluginsFolder);
    if (folder) return pluginsFolderMessage(folder);
    if (toolName !== "delete") continue;
    try {
      await assertDeletableTree(app, path, isPathIgnored ?? (() => false), pluginsFolder);
    } catch (error) {
      // A folder the guard cannot inspect goes on: the tool checks again and fails closed.
      if (error instanceof DeleteRefusedError) return error.message;
    }
  }
  return null;
}
