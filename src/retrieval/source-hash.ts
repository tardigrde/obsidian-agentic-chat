import { fnv1a32 } from "../utils/hash";
import { sha256HexSubtle } from "../utils/sha256";

export async function stableTextHash(input: string): Promise<string> {
  const hex = await sha256HexSubtle(input);
  if (hex === null) throw new Error("SHA-256 hashing is unavailable on this platform.");
  return hex;
}

export function legacyStableTextHash(input: string): string {
  return fnv1a32(input).toString(36);
}
