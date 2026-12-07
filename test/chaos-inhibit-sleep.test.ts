import { describe, expect, it } from "vitest";
import { INHIBIT_ENV, inhibitSleepCommand } from "../scripts/chaos/inhibit-sleep";

const argv = ["/usr/bin/node", "--import", "tsx", "scripts/chaos-monkey.ts", "--live"];

describe("chaos runs inhibit sleep", () => {
  it("re-runs itself under systemd-inhibit on Linux", () => {
    const command = inhibitSleepCommand(argv, {}, "linux", true);
    expect(command?.command).toBe("systemd-inhibit");
    expect(command?.args).toEqual(
      expect.arrayContaining(["--what=sleep:idle:handle-lid-switch", "--mode=block", "/usr/bin/node", "--import", "tsx", "scripts/chaos-monkey.ts", "--live"]),
    );
    expect(command?.env[INHIBIT_ENV]).toBe("1");
  });

  it("does nothing when already inhibited, off Linux, without the tool, or when opted out", () => {
    expect(inhibitSleepCommand(argv, { [INHIBIT_ENV]: "1" }, "linux", true)).toBeUndefined();
    expect(inhibitSleepCommand(argv, {}, "darwin", true)).toBeUndefined();
    expect(inhibitSleepCommand(argv, {}, "linux", false)).toBeUndefined();
    expect(inhibitSleepCommand(argv, { AGENTIC_CHAT_CHAOS_NO_INHIBIT: "1" }, "linux", true)).toBeUndefined();
  });
});
