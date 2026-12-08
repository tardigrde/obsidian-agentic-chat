import { describe, expect, it } from "vitest";
import { frameArgs } from "../../scripts/live-support";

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
