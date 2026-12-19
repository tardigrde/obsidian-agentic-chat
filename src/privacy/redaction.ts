export const REDACTED_VALUE = "[redacted]";

const DEFAULT_MAX_STRING_LENGTH = 500;
const DEFAULT_MAX_ARRAY_LENGTH = 20;
const DEFAULT_MAX_OBJECT_KEYS = 30;
const DEFAULT_MAX_DEPTH = 4;

/**
 * One list for every secret-bearing name. The key and text patterns below are
 * built from it, so the key redactor and the text redactor cannot drift apart.
 * `[-_ ]?` accepts the common separator variants.
 */
export const SECRET_KEY_NAMES: readonly string[] = [
  "api[-_ ]?key",
  "access[-_ ]?token",
  "auth(?:orization)?",
  "auth[-_ ]?token",
  "bearer",
  "client[-_ ]?secret",
  "cookie",
  "password",
  "refresh[-_ ]?token",
  "secret",
  "token",
];

const SECRET_KEY_SOURCE = SECRET_KEY_NAMES.join("|");
const SENSITIVE_KEY_PATTERN = new RegExp(`(?:${SECRET_KEY_SOURCE})`, "i");
const CONTENT_KEY_PATTERN = /^(content|before|after|body|text)$/i;
const BEARER_PATTERN = /\bBearer\s+[-A-Za-z0-9._~+/=]{8,}/gi;
const BASIC_PATTERN = /\bBasic\s+[-A-Za-z0-9+/=]{12,}/gi;
const PROVIDER_KEY_PATTERN = /\b(?:sk|pk|rk|or)-[A-Za-z0-9._-]{8,}\b/g;
const ASSIGNMENT_SECRET_PATTERN = new RegExp(
  `(["']?)\\b(${SECRET_KEY_SOURCE})\\1\\s*[:=]\\s*(?:"[^"\\r\\n]*"|'[^'\\r\\n]*'|[^&\\s"']+)`,
  "gi",
);
const HIGH_ENTROPY_PATTERN = /\b(?=[A-Za-z0-9+/=]{32,}\b)(?=[A-Za-z0-9+/=]*[A-Za-z])(?=[A-Za-z0-9+/=]*\d)[A-Za-z0-9+/]{32,}={0,2}\b/g;

/** Same, without `/`: inside a URL, path segments are not secrets (U4 #16). */
const HIGH_ENTROPY_NO_SLASH = /\b(?=[A-Za-z0-9+=]{32,}\b)(?=[A-Za-z0-9+=]*[A-Za-z])(?=[A-Za-z0-9+=]*\d)[A-Za-z0-9+]{32,}={0,2}\b/g;
/** `user:password@` in any URL: a credential wherever the text is stored or exported. */
const URL_USERINFO_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s"'<>/?#]+@/gi;
const URL_PATTERN = /\bhttps?:\/\/[^\s"'<>()]+/gi;

/**
 * High-entropy redaction that keeps URLs readable: `/` joined the path of
 * `https://www.sciencedirect.com/science/article/pii/...` into one long
 * "token" that became `https://www.sciencedirect.[redacted]`. In a URL only
 * a long opaque segment or query value is redacted.
 */
function redactHighEntropy(text: string): string {
  let output = "";
  let last = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    const start = match.index ?? 0;
    output += text.slice(last, start).replace(HIGH_ENTROPY_PATTERN, REDACTED_VALUE);
    output += match[0].replace(HIGH_ENTROPY_NO_SLASH, REDACTED_VALUE);
    last = start + match[0].length;
  }
  return output + text.slice(last).replace(HIGH_ENTROPY_PATTERN, REDACTED_VALUE);
}

export interface RedactTextOptions {
  maxLength?: number;
  redactHighEntropy?: boolean;
}

export interface RedactValueOptions extends RedactTextOptions {
  maxArrayLength?: number;
  maxObjectKeys?: number;
  maxDepth?: number;
  summarizeContent?: boolean;
}

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

export function redactText(value: string, options: RedactTextOptions = {}): string {
  const maxLength = options.maxLength ?? DEFAULT_MAX_STRING_LENGTH;
  let redacted = value
    .replace(URL_USERINFO_PATTERN, `$1${REDACTED_VALUE}@`)
    .replace(BEARER_PATTERN, `Bearer ${REDACTED_VALUE}`)
    .replace(BASIC_PATTERN, `Basic ${REDACTED_VALUE}`)
    .replace(PROVIDER_KEY_PATTERN, REDACTED_VALUE)
    .replace(ASSIGNMENT_SECRET_PATTERN, `$2=${REDACTED_VALUE}`);
  if (options.redactHighEntropy) redacted = redactHighEntropy(redacted);
  return truncateString(redacted, maxLength);
}

export function redactValue(value: unknown, options: RedactValueOptions = {}): unknown {
  return redactValueAtDepth(value, options, 0);
}

export function redactJsonl(value: string, options: RedactValueOptions = {}): string {
  return value
    .split(/\r?\n/)
    .map((line) => {
      if (!line.trim()) return line;
      try {
        return JSON.stringify(redactValue(JSON.parse(line), options));
      } catch {
        return redactText(line, options);
      }
    })
    .join("\n");
}

function redactValueAtDepth(value: unknown, options: RedactValueOptions, depth: number): unknown {
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  if (typeof value === "string") return redactText(value, options);
  if (typeof value !== "object" || value === null) return value;
  if (depth >= maxDepth) return "[truncated]";
  if (Array.isArray(value)) {
    const maxArrayLength = options.maxArrayLength ?? DEFAULT_MAX_ARRAY_LENGTH;
    const redacted = value.slice(0, maxArrayLength).map((entry) => redactValueAtDepth(entry, options, depth + 1));
    return value.length > maxArrayLength ? [...redacted, "[truncated]"] : redacted;
  }

  const output: Record<string, unknown> = {};
  const maxObjectKeys = options.maxObjectKeys ?? DEFAULT_MAX_OBJECT_KEYS;
  const entries = Object.entries(value as Record<string, unknown>);
  for (const [key, entry] of entries.slice(0, maxObjectKeys)) {
    output[key] = redactObjectEntry(key, entry, options, depth);
  }
  if (entries.length > maxObjectKeys) output["[truncated]"] = entries.length - maxObjectKeys;
  return output;
}

function redactObjectEntry(key: string, entry: unknown, options: RedactValueOptions, depth: number): unknown {
  if (isSensitiveKey(key)) return REDACTED_VALUE;
  if (options.summarizeContent !== false && CONTENT_KEY_PATTERN.test(key)) return summarizeContent(entry);
  return redactValueAtDepth(entry, options, depth + 1);
}

function summarizeContent(value: unknown): unknown {
  if (typeof value === "string") return `[content ${value.length} chars]`;
  if (Array.isArray(value)) return `[content array ${value.length} items]`;
  if (value && typeof value === "object") return `[content object ${Object.keys(value).length} keys]`;
  return value;
}

function truncateString(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, maxLength)}...[truncated ${value.length - maxLength} chars]`;
}