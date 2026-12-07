import { afterEach, describe, expect, it } from "vitest";
import { mountChatView, settle, type MountedChatView } from "./support/mount-chat-view";

let ui: MountedChatView;

afterEach(async () => {
  await ui?.close();
});

describe("/effort", () => {
  it("says what Default and Off mean, like the effort knob", async () => {
    ui = await mountChatView({ turns: [] });
    await ui.send("/effort");
    await settle(30);
    expect(ui.root.textContent).toContain("default: the provider decides");
  });
});
