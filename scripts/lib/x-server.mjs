import { spawn } from "node:child_process";

/**
 * A private X server for runs that open real Obsidian windows. On a desktop, a
 * new Electron window takes the focus from the user; on its own server it cannot.
 */

const HIDDEN_SCREEN = "1440x1000x24";

/**
 * Whether an Obsidian run must bring its own hidden display. Only Linux has one
 * (Xvfb). AGENTIC_CHAT_E2E_HEADED=1 keeps the given DISPLAY: to watch a run, and
 * for callers that made a display themselves (nested, probe, chaos).
 */
export function needsHiddenDisplay(env, platform) {
  return platform === "linux" && env.AGENTIC_CHAT_E2E_HEADED !== "1" && env.AGENTIC_CHAT_E2E_HEADLESS !== "1";
}

/** The environment for a run on display `:n`. Electron must not pick the user's Wayland session instead. */
export function displayEnv(env, display) {
  const next = { ...env, DISPLAY: `:${display}`, XDG_SESSION_TYPE: "x11", AGENTIC_CHAT_E2E_HEADED: "1" };
  delete next.WAYLAND_DISPLAY;
  return next;
}

/** An invisible X server. */
export function startXvfb() {
  return startXServer("Xvfb", ["-screen", "0", HIDDEN_SCREEN, "-nolisten", "tcp", "-ac", "-noreset"]);
}

/**
 * Start an X server and let it choose the display with `-displayfd 3`, so two
 * runs cannot both pick the same number. The caller stops `child`.
 */
export function startXServer(binary, args, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      binary, // NOSONAR:S4036 -- fixed developer binary resolved from PATH; local tooling, not a privileged service.
      ["-displayfd", "3", ...args],
      { stdio: ["ignore", "ignore", "ignore", "pipe"] },
    );
    let settled = false;
    let buffer = "";
    const timer = setTimeout(() => {
      child.kill();
      finish(reject, new Error(`${binary} did not report a display within ${timeoutMs}ms.`));
    }, timeoutMs);
    timer.unref?.();
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback(value);
    };
    child.once("error", (error) => finish(reject, error));
    child.once("exit", (code, signal) => {
      finish(reject, new Error(`${binary} exited before choosing a display (${code ?? signal}).`));
    });
    child.stdio[3]?.on("data", (data) => {
      buffer += data.toString();
      const line = buffer.split("\n")[0]?.trim();
      if (!line || !buffer.includes("\n")) return;
      const display = Number(line);
      if (!Number.isInteger(display) || display < 0) {
        child.kill();
        finish(reject, new Error(`${binary} wrote an invalid display number: ${JSON.stringify(line)}`));
        return;
      }
      finish(resolve, { child, display });
    });
  });
}
