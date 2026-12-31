import { expect, it, vi } from "vitest";
import { runUndo } from "../../../src/ui/slash/session";
import type { SlashContext } from "../../../src/ui/slash/context";
import { showNotice } from "../../../src/ui/notifications";

vi.mock("../../../src/ui/notifications", async (original) => ({ ...(await original<object>()), showNotice: vi.fn() }));

const service = () => ({ getSessionToken: () => 1, undoLastChange: async () => "Restored a.md" });

it("/undo shows its result in the chat, or as a notice when the user went to another tab meanwhile", async () => {
  const ctx = { service: service(), clearEmptyState: vi.fn(), renderInfoMessage: vi.fn() };
  await runUndo(ctx as unknown as SlashContext);
  expect(ctx.renderInfoMessage).toHaveBeenCalledWith("Undo", [["result", "Restored a.md"]]);
  expect(showNotice).not.toHaveBeenCalled();

  const undo = runUndo(ctx as unknown as SlashContext);
  ctx.service = service();
  await undo;
  expect(ctx.renderInfoMessage).toHaveBeenCalledTimes(1);
  expect(showNotice).toHaveBeenCalledWith("Undo: Restored a.md");
});
