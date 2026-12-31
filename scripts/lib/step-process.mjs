import process from "node:process";

/** The steps that run now. Each is the leader of its own process group (not on Windows). */
const running = new Set();
let listening = false;

/** Stop a step and everything it started (WDIO, chromedriver, Xvfb). */
export function killChildTree(child) {
  if (!child.pid) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {
      // Process group already exited.
    }
  }
  child.kill("SIGKILL");
}

function stopAll(exitCode) {
  for (const child of running) killChildTree(child);
  process.exit(exitCode);
}

/**
 * Ctrl-C reaches only the group of the terminal, and a step has its own group.
 * So this process must stop its steps before it ends.
 */
export function trackStep(child) {
  running.add(child);
  child.once("close", () => running.delete(child));
  if (listening) return;
  listening = true;
  process.once("SIGINT", () => stopAll(130));
  process.once("SIGTERM", () => stopAll(143));
}
