import { describe, expect, it } from "vitest";
import { EVAL_MCP_PACKAGES, evalMcpToolName } from "../../../scripts/eval/eval-mcp-packages";
import { pluginMcpServerId } from "../../../src/plugins/loader";

describe("eval MCP packages", () => {
  it("name each server and its tools as the plugin does", () => {
    for (const entry of Object.values(EVAL_MCP_PACKAGES)) {
      expect(entry.serverId).toBe(pluginMcpServerId(entry.packageName, entry.entryKey));
    }
    expect(evalMcpToolName("files", "read_text_file")).toBe(`mcp__${EVAL_MCP_PACKAGES.files.serverId}__read_text_file`);
  });
});
