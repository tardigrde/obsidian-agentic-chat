import { isRecord } from "../utils/records";

/** The author fields this client reads from plugin.json. */
export interface ManifestAuthor {
  name?: string;
  email?: string;
  url?: string;
}

/**
 * The author this client can read, from any author shape a newer manifest may
 * use: a string, an object with extra fields, or an array of either. Keeps the
 * known string fields; the first readable name in an array wins.
 */
export function authorFromValue(value: unknown): ManifestAuthor | undefined {
  if (!Array.isArray(value)) return singleAuthor(value);
  // One level only: a nested array is not an author, and deep nesting must not recurse (PR745-N5).
  const authors: ManifestAuthor[] = [];
  for (const entry of value) {
    const author = singleAuthor(entry);
    if (author) authors.push(author);
  }
  return authors.find((author) => author.name) ?? authors[0];
}

function singleAuthor(value: unknown): ManifestAuthor | undefined {
  if (typeof value === "string") {
    const name = value.trim();
    return name ? { name } : undefined;
  }
  if (!isRecord(value)) return undefined;
  const author: ManifestAuthor = {};
  for (const field of ["name", "email", "url"] as const) {
    const item = value[field];
    if (typeof item === "string") author[field] = item;
  }
  return Object.keys(author).length > 0 ? author : undefined;
}
