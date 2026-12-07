/**
 * A long explore run must not stop when the laptop sleeps or the lid closes.
 * On Linux with systemd, the runner starts itself again under `systemd-inhibit`.
 * `AGENTIC_CHAT_CHAOS_NO_INHIBIT=1` turns this off.
 */
export const INHIBIT_ENV = "AGENTIC_CHAT_CHAOS_INHIBITED";

export type InhibitCommand = { command: string; args: string[]; env: NodeJS.ProcessEnv };

export function inhibitSleepCommand(
  argv: string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  toolAvailable: boolean,
): InhibitCommand | undefined {
  if (platform !== "linux" || !toolAvailable) return undefined;
  if (env[INHIBIT_ENV] === "1" || env.AGENTIC_CHAT_CHAOS_NO_INHIBIT === "1") return undefined;
  return {
    command: "systemd-inhibit",
    args: [
      "--what=sleep:idle:handle-lid-switch",
      "--who=chaos explore",
      "--why=A chaos explore run is in progress",
      "--mode=block",
      ...argv,
    ],
    env: { ...env, [INHIBIT_ENV]: "1" },
  };
}
