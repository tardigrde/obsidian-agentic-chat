/**
 * Slash-command argument parsing for skill templates.
 *
 * These helpers used to live in `pi-agent-core`'s experimental harness, which
 * pi 1.0.0 removed; the browser-safe pi packages no longer export them. The
 * plugin owns them so skill templates keep supporting the same placeholder
 * syntax.
 */

/**
 * Split a raw argument string into arguments, honoring single and double
 * quotes so a quoted value can contain spaces. Quotes are stripped and there is
 * no escape character — this matches the behavior the plugin has always had.
 */
export function parseCommandArgs(argsString: string): string[] {
  const args: string[] = [];
  let current = "";
  let tokenStarted = false;
  let inQuote: '"' | "'" | null = null;
  for (let i = 0; i < argsString.length; i++) {
    const char = argsString[i];
    if (inQuote) {
      if (char === inQuote) inQuote = null;
      else current += char;
    } else if (char === '"' || char === "'") {
      inQuote = char;
      tokenStarted = true;
    } else if (char === " " || char === "\t") {
      if (tokenStarted) {
        args.push(current);
        current = "";
        tokenStarted = false;
      }
    } else {
      current += char;
      tokenStarted = true;
    }
  }
  if (tokenStarted) args.push(current);
  return args;
}

/**
 * Substitute template placeholders in `content`:
 * - `$1`..`$9` — the nth argument (1-based), empty string when out of range.
 *   `$10`, `$1.50` and `$1,000` are money and stay as written.
 * - `${@:N}` / `${@:N:M}` — arguments from `N`, optionally limited to `M`.
 * - `$@` / `$ARGUMENTS` — every argument joined by spaces.
 *
 * Unknown or out-of-range positions collapse to an empty string rather than
 * throwing, so a partially-filled template still renders.
 */
export function substituteArgs(content: string, args: readonly string[]): string {
  const allArgs = args.join(" ");
  // One pass: text inserted for one placeholder is never scanned again (A07-M23).
  return content.replace(
    /\$ARGUMENTS|\$@|\$\{@:(\d+)(?::(\d+))?\}|\$([1-9])(?!\d|[.,]\d)/g,
    (_, startStr: string | undefined, lengthStr: string | undefined, num: string | undefined) => {
      if (num !== undefined) return args[parseInt(num, 10) - 1] ?? "";
      if (startStr !== undefined) {
        const start = Math.max(0, parseInt(startStr, 10) - 1);
        if (lengthStr) return args.slice(start, start + parseInt(lengthStr, 10)).join(" ");
        return args.slice(start).join(" ");
      }
      return allArgs;
    },
  );
}
