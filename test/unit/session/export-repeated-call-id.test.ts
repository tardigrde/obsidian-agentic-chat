import { describe, expect, it } from "vitest";
import { sessionToMarkdown } from "../../../src/session/export";

const call = (name: string) => ({ role: "assistant", content: [{ type: "toolCall", id: "call_1", name, arguments: {} }], stopReason: "toolUse" });
const result = (text: string, isError: boolean) => ({ role: "toolResult", toolCallId: "call_1", toolName: "x", content: [{ type: "text", text }], isError });

describe("an export of calls that share an id", () => {
  it("marks only the call that failed", () => {
    const messages = [call("read"), result("no such file", true), call("delete"), result("deleted", false)];
    const exported = sessionToMarkdown(messages as never, undefined);
    expect(exported).toContain("- `read` (error)");
    expect(exported).toContain("- `delete`");
    expect(exported).not.toContain("- `delete` (error)");
  });
});
