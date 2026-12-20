import { describe, expect, it } from "vitest";
import { frameArgs, mapPool } from "../../scripts/live-support";

describe("keyframe extraction", () => {
  it("seeks before the input so ffmpeg does not decode the video from the start", () => {
    const args = frameArgs("/tmp/session.mp4", 774.403, "/tmp/shots/1.png");
    expect(args.indexOf("-ss")).toBeGreaterThanOrEqual(0);
    expect(args.indexOf("-ss")).toBeLessThan(args.indexOf("-i"));
    expect(args[args.indexOf("-ss") + 1]).toBe("774.403");
    expect(args.slice(-1)).toEqual(["/tmp/shots/1.png"]);
    expect(args).toEqual(expect.arrayContaining(["-frames:v", "1"]));
  });
});

describe("mapPool", () => {
  it("runs at most the limit at once and keeps the order of the results", async () => {
    let running = 0;
    let peak = 0;
    const out = await mapPool([30, 5, 20, 1, 10], 2, async (ms, index) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, ms));
      running -= 1;
      return index;
    });
    expect(out).toEqual([0, 1, 2, 3, 4]);
    expect(peak).toBe(2);
  });
});
