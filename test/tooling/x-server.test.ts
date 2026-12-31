import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { displayEnv, needsHiddenDisplay, startXServer } from "../../scripts/lib/x-server.mjs";
import { startXvfb } from "../../scripts/live-support";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A stand-in for an X server: `body` is what it does. */
function fakeServer(body: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "x-server-"));
  dirs.push(dir);
  const file = path.join(dir, "fake-x");
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

describe("the display of an Obsidian run", () => {
  it("is hidden by default on Linux, also on a desktop, so no window takes the focus", () => {
    expect(needsHiddenDisplay({ DISPLAY: ":0" }, "linux")).toBe(true);
    expect(needsHiddenDisplay({}, "linux")).toBe(true);
  });

  it("is the given one when the caller asks for it, and on systems without Xvfb", () => {
    expect(needsHiddenDisplay({ DISPLAY: ":0", AGENTIC_CHAT_E2E_HEADED: "1" }, "linux")).toBe(false);
    expect(needsHiddenDisplay({ AGENTIC_CHAT_E2E_HEADLESS: "1" }, "linux")).toBe(false);
    expect(needsHiddenDisplay({}, "darwin")).toBe(false);
    expect(needsHiddenDisplay({}, "win32")).toBe(false);
  });

  it("replaces the user's session in the environment, Wayland too, and is not replaced again by a child runner", () => {
    const env = displayEnv({ DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0", XDG_SESSION_TYPE: "wayland", KEEP: "x" }, 57);
    expect(env).toEqual({ DISPLAY: ":57", XDG_SESSION_TYPE: "x11", AGENTIC_CHAT_E2E_HEADED: "1", KEEP: "x" });
    expect(needsHiddenDisplay(env, "linux")).toBe(false);
  });

  it("takes the display number the server chose, and fails when the server is missing or ends early", async () => {
    const { child, display } = await startXServer(fakeServer("echo 57 >&3; exec sleep 30"), []);
    child.kill();
    expect(display).toBe(57);
    await expect(startXServer(fakeServer("exit 3"), [])).rejects.toThrow("exited before choosing a display (3)");
    await expect(startXServer(fakeServer("echo nope >&3; exec sleep 30"), [])).rejects.toThrow("invalid display number");
    await expect(startXServer(fakeServer("exec sleep 30"), [], 100)).rejects.toThrow("did not report a display within 100ms");
    await expect(startXServer("/no/such/x-server", [])).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("the display of a chaos run", () => {
  it("is the one its own X server chose, so two runs at once cannot share one", async () => {
    const { child, display } = await startXvfb(fakeServer("echo 57 >&3; exec sleep 30"), 800, 600);
    child.kill();
    expect(display).toBe(":57");
    await expect(startXvfb(fakeServer("exit 3"), 800, 600)).rejects.toThrow("exited before choosing a display (3)");
  }, 30_000);
});
