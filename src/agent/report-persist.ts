import type { AgentMessage } from "@earendil-works/pi-agent-core";

/** Save a waiting report once, retrying a failed append once before giving up. */
export function persistWithRetry(
  persist: (message: AgentMessage, sessionPath: string) => Promise<void>,
  message: AgentMessage,
  sessionPath: string,
): Promise<void> {
  const attempt = async (): Promise<void> => {
    await persist(message, sessionPath);
  };
  return attempt().catch(attempt);
}
