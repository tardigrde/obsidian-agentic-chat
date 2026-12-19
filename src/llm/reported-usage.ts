import { isRecord } from "../utils/records";

/** True only when a response body carries a JSON `usage` record (not null or text). */
export function hasReportedUsage(text: string): boolean {
  const whole = text.trim();
  if (whole.startsWith("{")) {
    try {
      if (usageInRecord(JSON.parse(whole))) return true;
    } catch {
      // Fall through to SSE line parsing.
    }
  }
  for (const line of text.split("\n")) {
    const trimmed = line.trimStart();
    if (!trimmed.startsWith("data:")) continue;
    const data = trimmed.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    try {
      if (usageInRecord(JSON.parse(data))) return true;
    } catch {
      // Partial or non-JSON event line.
    }
  }
  return false;
}

function usageInRecord(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (isRecord(value.usage)) return true;
  return isRecord(value.response) && isRecord(value.response.usage);
}
