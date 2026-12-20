import { describe, expect, it } from "vitest";
import { ToolArtifactStore } from "../../../src/artifacts/tool-artifact-store";
import { FakeAdapter as MemoryAdapter } from "../../support/fake-adapter";

/** M11: a peer prune must not delete a txt whose json has not landed yet. */

describe("M11 artifact prune race", () => {
  it("keeps a peer artifact whose text landed before its metadata during a prune", async () => {
    const adapter = new MemoryAdapter();
    const dir = ".obsidian/plugins/agentic-chat/artifacts";
    const tabA = new ToolArtifactStore(adapter.asDataAdapter(), dir);
    const tabB = new ToolArtifactStore(adapter.asDataAdapter(), dir);

    let releaseJson: () => void = () => undefined;
    const jsonGate = new Promise<void>((resolve) => {
      releaseJson = resolve;
    });
    let gated = false;
    const originalWrite = adapter.write.bind(adapter);
    adapter.write = async (path: string, data: string) => {
      if (path.endsWith(".json") && !gated) {
        gated = true;
        await jsonGate;
      }
      return originalWrite(path, data);
    };

    const writeA = tabA.writeArtifact({ label: "a", sourceToolName: "t", text: "peer text" });
    // Wait until A's .txt has landed and its .json write is parked on the gate.
    for (let i = 0; i < 50 && !gated; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(gated).toBe(true);

    await tabB.writeArtifact({ label: "b", sourceToolName: "t", text: "from b" });
    releaseJson();
    const metaA = await writeA;

    await expect(tabA.readArtifact(metaA.id)).resolves.toMatchObject({ text: "peer text" });
  });
});
