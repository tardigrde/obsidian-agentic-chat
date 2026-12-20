/**
 * Resolve data dropped onto the chat pane into a vault-relative path.
 *
 * Obsidian represents a dragged note as an `obsidian://open?vault=…&file=…` URL;
 * left to bubble, the drop *opens* the note. We intercept it and turn it into a
 * chat attachment instead. Returns null when the data isn't a usable vault path
 * (a foreign-vault link, an unknown URL scheme, or empty), so the caller can let
 * the event fall through to Obsidian's default handling.
 */
export function parseDroppedVaultPath(data: string, vaultName: string): string | null {
  return parseDroppedLine(data.split(/[\r\n]+/)[0] ?? "", vaultName);
}

/** Every vault path of a drop: a multi-file drag yields one entry per line; lines that are not vault paths are skipped. */
export function parseDroppedVaultPaths(data: string, vaultName: string): string[] {
  return data
    .split(/[\r\n]+/)
    .map((line) => parseDroppedLine(line, vaultName))
    .filter((path): path is string => path !== null);
}

function parseDroppedLine(line: string, vaultName: string): string | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  // URL schemes are case-insensitive (RFC 3986), so accept OBSIDIAN:// too.
  if (/^obsidian:\/\//i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return null;
    }
    // URLSearchParams returns already-decoded values; don't decode again.
    const file = url.searchParams.get("file");
    if (!file) return null;
    const vault = url.searchParams.get("vault");
    if (vault && vault !== vaultName) return null;
    return file;
  }

  // Reject any other URL scheme (http(s), app://, file://) — only a bare
  // vault-relative path is meaningful as an attachment.
  if (/^[a-z][\w+.-]*:\/\//i.test(trimmed)) return null;
  return trimmed;
}
