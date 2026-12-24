import { isSensitiveKey } from "../privacy/redaction";
import { MIN_SECRET_LENGTH, secretParts } from "../settings-secrets";

/**
 * What counts as a key in the diagnostics report (CMD-18). One rule for a value
 * that the settings hold, a header in a package's `mcp.json`, and a server's
 * address, so none of them can miss a form that another one knows.
 */
export function reportSecrets(stored: readonly string[], servers: readonly SecretSource[]): string[] {
  const found = [...stored.flatMap((value) => [value, ...keysIn(value, "secret")]), ...servers.flatMap(serverKeys)];
  // A secret that is almost nothing in plain form (`%20%20`) would only garble the text.
  return [...new Set(found.map(plain))].filter((secret) => secret.trim().length >= MIN_SECRET_LENGTH).sort((left, right) => right.length - left.length);
}

interface SecretSource {
  url: string;
  headers?: Readonly<Record<string, string>>;
}

function serverKeys(server: SecretSource): string[] {
  const headers = Object.entries(server.headers ?? {}).flatMap(([name, value]) => keysIn(value, name));
  const url = parseUrl(server.url);
  if (!url) return headers;
  // Some servers take the key as the user name, with no password.
  const user = keysIn(url.username, url.password ? "" : "password");
  // Not `searchParams`: it reads `+` as a space.
  const parts = [url.pathname, ...url.pathname.split("/"), url.search.slice(1), url.hash.slice(1)];
  return [...headers, ...user, ...keysIn(url.password, "password"), ...parts.flatMap((part) => keysIn(part))];
}

/**
 * The value itself, the value of each pair in it, and each word of it that is a
 * key: `session=<key>; theme=dark`, `{"token": "<key>"}`, `token/<key>`. Most
 * words are plain (`mcp`, `readonly`, `dark`), so one counts only when the label
 * before it says key, or when it looks like one.
 */
function keysIn(text: string, name = ""): string[] {
  const texts = [...new Set([text, plain(text)])];
  const whole = texts.flatMap(secretParts).filter((value) => isKeyName(name) || looksLikeKey(value));
  // A key can hold the characters that end a word (`ab/cd+ef==`), so the pairs keep them.
  const pairs = texts
    .flatMap((value) => value.split(/[\s&;]+/))
    .map((piece) => ({ piece, at: piece.search(/[=:]/) }))
    .filter(({ piece, at }) => at > 0 && isKeyName(unwrap(piece.slice(0, at))))
    .map(({ piece, at }) => piece.slice(at + 1));
  return [...whole, ...pairs, ...[...whole, ...pairs].map(unwrap), ...texts.flatMap((value) => keyWords(value, isKeyName(name)))];
}

/** Under a name that says key, a shorter word is enough: `Cookie: acme=<key>`. */
function keyWords(text: string, named: boolean): string[] {
  let label = "";
  let labelEnd = 0;
  const found: string[] = [];
  for (const { 0: word, index } of text.matchAll(/[^\s&;,=:"'{}()[\]|/?+<>]+/g)) {
    const labelled = isKeyName(label);
    const isValue = labelled && /[=:][\s"'{[(]*$/.test(text.slice(labelEnd, index));
    if (isValue || looksLikeKey(word, labelled || named ? 8 : undefined)) found.push(word);
    label = word;
    labelEnd = index + word.length;
  }
  return found;
}

const KEY_WORD = /session|credential|signature/i;
const KEY_ENDING = /(?:key|sid|sig|pass|pwd|passwd|jwt)$/i;

function isKeyName(name: string): boolean {
  return isSensitiveKey(name) || KEY_WORD.test(name) || KEY_ENDING.test(name);
}

function looksLikeKey(text: string, minLength = 16): boolean {
  return text.length >= minLength && /\d/.test(text) && /[a-z]/i.test(text);
}

const WRAPPERS: ReadonlySet<string> = new Set("\"'{}[](),");

/** Without the quotes and brackets around it, and the comma after it. */
function unwrap(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && WRAPPERS.has(text[start])) start += 1;
  while (end > start && WRAPPERS.has(text[end - 1])) end -= 1;
  return text.slice(start, end);
}

/** Enough for every spelling a person or a server writes; a hostile one must not loop for long. */
const MAX_DECODE_PASSES = 8;

/**
 * One spelling for a name and a secret: percent codes decoded, also when encoded
 * many times, and letters composed. A code that is no text stays as it is. Other
 * disguises (fullwidth, HTML codes, invisible characters) are out of scope: CMD-18.
 */
export function plain(text: string): string {
  let current = text;
  for (let pass = 0; pass < MAX_DECODE_PASSES && current.includes("%"); pass += 1) {
    // `%25252B` is `+` encoded three times: `%25` is the percent sign itself.
    current = current.replace(/%(?:25)+(?=[0-9a-f]{2})/gi, "%").replace(/%[0-7][0-9a-f]|(?:%[89a-f][0-9a-f])+/gi, decodeCodes);
  }
  return current.normalize("NFC");
}

function decodeCodes(codes: string): string {
  try {
    return decodeURIComponent(codes);
  } catch {
    return codes;
  }
}

/** Not `URL.canParse`: an older iOS WebView does not have it. */
export function parseUrl(address: string): URL | null {
  try {
    return new URL(address);
  } catch {
    return null;
  }
}
