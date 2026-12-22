import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import type { ApprovalPolicy, ApprovalSettings } from "../../../src/agent/approval";
import {
  clearMcpPerToolApprovals,
  getMcpPerToolApproval,
  healPerMcpToolMap,
  moveMcpPerToolApprovals,
  setMcpPerToolApproval,
} from "../../../src/agent/approval";
import { resolveNamedToolPolicy } from "../../../src/agent/approval-policy";
import { AgentToolCallController } from "../../../src/agent/tool-call-controller";
import { HostCalls } from "../../../src/codemode/host-calls";
import { createMcpTools, mcpToolPolicyFacts } from "../../../src/mcp/tools";
import { mcpKnownToolLocalName, mcpLegacyApprovalForTool, mcpToolApprovalDescription } from "../../../src/settings-mcp-state";
import { createMcpServerSettings, createMcpServerState } from "../../../src/mcp/settings";
import { SubagentRegistry } from "../../../src/tools/subagent-tool";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";
import type { WebFetcher, WebHttpResponse } from "../../../src/tools/web-fetch";
import { pruneMcpState } from "../../../src/mcp/server-state";
import type { AgenticChatSettings } from "../../../src/settings-schema";
import { renameMcpServer } from "../../../src/settings-mcp-edits";

/** A11-M5: an MCP approval follows the remote tool, not the local name's list order. */

interface KnownTool {
  name: string;
  localName: string;
}

function settings(knownTools: KnownTool[], approval: ApprovalSettings, serverApproval: ApprovalPolicy = "ask"): AgenticChatSettings {
  return {
    approval,
    plugins: {
      mcpState: {
        srv: { ...createMcpServerState("srv", { approval: serverApproval }), knownTools },
      },
    },
  } as unknown as AgenticChatSettings;
}

const row = (toolName: string, knownTools: KnownTool[], approval: ApprovalSettings): string =>
  resolveNamedToolPolicy(toolName, "safe", settings(knownTools, approval)).policy;

describe("A11-M5 an MCP per-tool approval follows the remote tool", () => {
  const before: KnownTool[] = [
    { name: "Export Notes!", localName: "mcp__srv__export_notes" },
    { name: "export_notes", localName: "mcp__srv__export_notes_2" },
  ];
  const after: KnownTool[] = [
    { name: "export_notes", localName: "mcp__srv__export_notes" },
    { name: "Export Notes!", localName: "mcp__srv__export_notes_2" },
  ];

  it("keeps a Deny on export_notes in both list orders, and only on it", () => {
    const approval: ApprovalSettings = { perTool: {}, perMcpTool: { srv: { export_notes: "deny" } } };
    expect(row("mcp__srv__export_notes_2", before, approval)).toBe("deny");
    expect(row("mcp__srv__export_notes", before, approval)).toBe("ask");
    expect(row("mcp__srv__export_notes", after, approval)).toBe("deny");
    expect(row("mcp__srv__export_notes_2", after, approval)).toBe("ask");
  });

  it("lets the new row win over an old Deny: the user set it later", () => {
    const approval: ApprovalSettings = { perTool: { mcp__srv__search: "deny" }, perMcpTool: { srv: { search: "allow" } } };
    expect(row("mcp__srv__search", [{ name: "search", localName: "mcp__srv__search" }], approval)).toBe("allow");
  });

  it("reads an old Allow only while no collision is known", () => {
    const approval: ApprovalSettings = { perTool: { mcp__srv__export_notes: "allow" } };
    expect(row("mcp__srv__export_notes", [{ name: "export_notes", localName: "mcp__srv__export_notes" }], approval)).toBe("allow");
    expect(row("mcp__srv__export_notes", before, approval)).toBe("ask");
  });

  it("uses the exact old key for an unknown tool, never an Allow from nothing", () => {
    const known: KnownTool[] = [{ name: "search", localName: "mcp__srv__search" }];
    expect(row("mcp__srv__gone", known, { perTool: { mcp__srv__gone: "deny" } })).toBe("deny");
    expect(row("mcp__srv__gone", known, { perTool: {} })).toBe("ask");
  });

  it("prefers the live tool's remote name over a stale knownTools order", () => {
    const staleOrder: KnownTool[] = [
      { name: "Export Notes!", localName: "mcp__srv__export_notes" },
      { name: "export_notes", localName: "mcp__srv__export_notes_2" },
    ];
    const approval: ApprovalSettings = { perTool: {}, perMcpTool: { srv: { export_notes: "deny" } } };
    // The live discovery says the base name is export_notes now (the list reordered).
    expect(
      resolveNamedToolPolicy("mcp__srv__export_notes", "safe", settings(staleOrder, approval), {
        remoteToolName: "export_notes",
        localNameCollides: true,
      }).policy,
    ).toBe("deny");
    // Without the live facts, the saved list would attribute the base name to the other tool.
    expect(resolveNamedToolPolicy("mcp__srv__export_notes", "safe", settings(staleOrder, approval)).policy).toBe("ask");
  });

  it("reads an old Allow only when the live tool list says there is no collision", () => {
    const onlyOne: KnownTool[] = [{ name: "export_notes", localName: "mcp__srv__export_notes" }];
    const approval: ApprovalSettings = { perTool: { mcp__srv__export_notes: "allow" } };
    const call = { remoteToolName: "export_notes" };
    expect(resolveNamedToolPolicy("mcp__srv__export_notes", "safe", settings(onlyOne, approval), { ...call, localNameCollides: true }).policy).toBe("ask");
    expect(resolveNamedToolPolicy("mcp__srv__export_notes", "safe", settings(onlyOne, approval), { ...call, localNameCollides: false }).policy).toBe("allow");
  });

  it("keeps a real tool ending in _2 out of an unrelated legacy row", () => {
    const tools: KnownTool[] = [
      { name: "bar", localName: "mcp__srv__bar" },
      { name: "bar_2", localName: "mcp__srv__bar_2" },
    ];
    expect(row("mcp__srv__bar", tools, { perTool: { mcp__srv__bar_2: "deny" } })).toBe("ask");
    expect(row("mcp__srv__bar_2", tools, { perTool: { mcp__srv__bar_2: "deny" } })).toBe("deny");
    expect(row("mcp__srv__bar_2", tools, { perTool: { mcp__srv__bar_2: "allow" } })).toBe("allow");
  });

  it("uses the strictest Deny/Ask in a collision group even when one exact row is Ask", () => {
    const approval: ApprovalSettings = { perTool: { mcp__srv__x: "ask", mcp__srv__x_2: "deny" } };
    const xTools: KnownTool[] = [
      { name: "X!", localName: "mcp__srv__x" },
      { name: "x", localName: "mcp__srv__x_2" },
    ];
    expect(row("mcp__srv__x", xTools, approval)).toBe("deny");
    expect(row("mcp__srv__x_2", xTools, approval)).toBe("deny");
  });
});

describe("the server -> remote tool map", () => {
  it("sets, reads, and clears a row; default removes it and an empty server entry goes", () => {
    const approval: ApprovalSettings = { perTool: {} };
    setMcpPerToolApproval(approval, "srv", "search", "deny");
    expect(getMcpPerToolApproval(approval, "srv", "search")).toBe("deny");
    setMcpPerToolApproval(approval, "srv", "search", "default");
    expect(approval.perMcpTool).toEqual({});
  });

  it("clearing to default removes only the exact legacy row and keeps a sibling row", () => {
    const approval: ApprovalSettings = {
      perTool: { mcp__srv__x: "allow", mcp__srv__x_2: "deny", mcp__other__x: "deny" },
      perMcpTool: { srv: { x: "allow" } },
    };
    setMcpPerToolApproval(approval, "srv", "x", "default", "mcp__srv__x");
    expect(approval.perTool).toEqual({ mcp__srv__x_2: "deny", mcp__other__x: "deny" });
    expect(approval.perMcpTool).toEqual({});
  });

  it("labels a sibling legacy row that applies to the shown tool family", () => {
    const base = createMcpServerSettings({ id: "srv", name: "Srv", url: "https://mcp.example.com/mcp" });
    const server = {
      ...base,
      knownTools: [
        { name: "X!", localName: "mcp__srv__x", title: "X!", readOnlyHint: false },
        { name: "x", localName: "mcp__srv__x_2", title: "x", readOnlyHint: false },
      ],
    };
    const approval: ApprovalSettings = { perTool: { mcp__srv__x_2: "deny" }, perMcpTool: {} };
    expect(mcpLegacyApprovalForTool(approval, server, server.knownTools[0]!)).toBe("deny");
    expect(mcpToolApprovalDescription(approval, server, server.knownTools[0]!)).toContain(
      "legacy deny from mcp__srv__x_2 applies to this family",
    );
    expect(mcpToolApprovalDescription(approval, server, server.knownTools[1]!)).not.toContain("applies to this family");
  });

  it("does not claim a sibling legacy deny applies when a per-MCP allow overrides it", () => {
    const base = createMcpServerSettings({ id: "srv", name: "Srv", url: "https://mcp.example.com/mcp" });
    const server = {
      ...base,
      knownTools: [
        { name: "X!", localName: "mcp__srv__x", title: "X!", readOnlyHint: false },
        { name: "x", localName: "mcp__srv__x_2", title: "x", readOnlyHint: false },
      ],
    };
    const approval: ApprovalSettings = {
      perTool: { mcp__srv__x_2: "deny" },
      perMcpTool: { srv: { "X!": "allow" } },
    };
    expect(mcpToolApprovalDescription(approval, server, server.knownTools[0]!)).not.toContain("legacy deny");
  });

  it("clearing to default also removes the exact legacy row", () => {
    const approval: ApprovalSettings = {
      perTool: { mcp__srv__search: "deny", mcp__other__x: "allow" },
      perMcpTool: { srv: { search: "allow" } },
    };
    setMcpPerToolApproval(approval, "srv", "search", "default", "mcp__srv__search");
    expect(approval.perTool).toEqual({ mcp__other__x: "allow" });
    expect(approval.perMcpTool).toEqual({});
  });

  it("clears both maps for one server and leaves another server alone", () => {
    const approval: ApprovalSettings = {
      perTool: { mcp__srv__search: "allow", mcp__other__x: "deny" },
      perMcpTool: { srv: { search: "deny" }, other: { x: "ask" } },
    };
    expect(clearMcpPerToolApprovals(approval, "srv")).toEqual({ mcp__srv__search: "allow" });
    expect(approval.perTool).toEqual({ mcp__other__x: "deny" });
    expect(approval.perMcpTool).toEqual({ other: { x: "ask" } });
  });

  it("prunes the rows of a server that is gone", () => {
    const approval: ApprovalSettings = { perTool: {}, perMcpTool: { srv: { search: "deny" }, other: { x: "ask" } } };
    const target = {
      plugins: { mcpState: { srv: createMcpServerState("srv") } },
      approval,
    };
    expect(pruneMcpState(target, [])).toBe(true);
    expect(approval.perMcpTool).toEqual({ other: { x: "ask" } });
  });

  it("carries the rows to the new id on rename", () => {
    const settings = {
      plugins: { mcpState: { old: createMcpServerState("old") } },
      approval: { perTool: {}, perMcpTool: { old: { search: "deny" } } },
    } as unknown as AgenticChatSettings;
    renameMcpServer(undefined, settings, createMcpServerSettings({ id: "old" }), "new");
    expect(settings.approval.perMcpTool).toEqual({ new: { search: "deny" } });
  });

  it("rename discards orphan rows already under the target id", () => {
    const settings = {
      plugins: { mcpState: { old: createMcpServerState("old"), old2: createMcpServerState("old2") } },
      approval: {
        perTool: {},
        perMcpTool: {
          old: { search: "deny" },
          new: { orphan: "allow" },
          old2: {},
          new2: { orphan: "allow" },
          other: { keep: "ask" },
        },
      },
    } as unknown as AgenticChatSettings;
    renameMcpServer(undefined, settings, createMcpServerSettings({ id: "old" }), "new");
    renameMcpServer(undefined, settings, createMcpServerSettings({ id: "old2" }), "new2");
    expect(settings.approval.perMcpTool).toEqual({
      new: { search: "deny" },
      other: { keep: "ask" },
    });
  });

  it("the row for an unsaved localName uses its own computed collision family", () => {
    const base = createMcpServerSettings({ id: "srv", name: "Srv", url: "https://mcp.example.com/mcp" });
    const server = {
      ...base,
      knownTools: [
        { name: "X!", title: "X!", readOnlyHint: false },
        { name: "x", title: "x", readOnlyHint: false },
        { name: "x_2", title: "x_2", readOnlyHint: false },
      ],
    };
    const approval: ApprovalSettings = { perTool: { mcp__srv__x_2: "deny" }, perMcpTool: {} };
    expect(mcpKnownToolLocalName(server, server.knownTools[2]!)).toBe("mcp__srv__x_2_2");
    expect(mcpLegacyApprovalForTool(approval, server, server.knownTools[2]!)).toBeUndefined();
    expect(mcpLegacyApprovalForTool(approval, server, server.knownTools[1]!)).toBe("deny");
  });

  it("the settings row reads the same effective legacy family policy as the gate", () => {
    const base = createMcpServerSettings({ id: "srv", name: "Srv", url: "https://mcp.example.com/mcp" });
    const server = {
      ...base,
      knownTools: [
        { name: "X!", localName: "mcp__srv__x", title: "X!", readOnlyHint: false },
        { name: "x", localName: "mcp__srv__x_2", title: "x", readOnlyHint: false },
      ],
    };
    const siblingDeny: ApprovalSettings = { perTool: { mcp__srv__x_2: "deny" }, perMcpTool: {} };
    expect(mcpLegacyApprovalForTool(siblingDeny, server, server.knownTools[0]!)).toBe("deny");
    expect(mcpLegacyApprovalForTool(siblingDeny, server, server.knownTools[1]!)).toBe("deny");
    const collisionAllow: ApprovalSettings = { perTool: { mcp__srv__x: "allow" }, perMcpTool: {} };
    expect(mcpLegacyApprovalForTool(collisionAllow, server, server.knownTools[0]!)).toBeUndefined();
  });

  it("settings row and gate agree when tool globs filter one of two colliding tools", async () => {
    const base = createMcpServerSettings({ id: "srv", name: "Srv", url: "https://mcp.example.com/mcp" });
    const server = {
      ...base,
      enabledTools: ["x"],
      knownTools: [
        { name: "X!", localName: "mcp__srv__x", title: "X!", readOnlyHint: false },
        { name: "x", localName: "mcp__srv__x_2", title: "x", readOnlyHint: false },
      ],
    };
    const fetcher: WebFetcher = async (request) => {
      const body = JSON.parse(request.body ?? "{}") as { id?: number; method?: string };
      if (body.method === "initialize") {
        return { status: 200, text: JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 0, result: { protocolVersion: "2025-11-25" } }), headers: {} } satisfies WebHttpResponse;
      }
      if (body.method === "notifications/initialized") return { status: 202, text: "", headers: {} };
      if (body.method === "tools/list") {
        return {
          status: 200,
          text: JSON.stringify({
            jsonrpc: "2.0",
            id: body.id ?? 1,
            result: {
              tools: [
                { name: "X!", inputSchema: { type: "object" } },
                { name: "x", inputSchema: { type: "object" } },
              ],
            },
          }),
          headers: {},
        } satisfies WebHttpResponse;
      }
      throw new Error(`unexpected ${body.method}`);
    };
    const tools = await createMcpTools({ enabled: true, proxyUrl: "", noProxy: "", servers: [server] }, fetcher);
    expect(tools.map((tool) => tool.name)).toEqual(["mcp__srv__x"]);
    const approval: ApprovalSettings = { perTool: { mcp__srv__x: "allow" }, perMcpTool: {} };
    const settings: AgenticChatSettings = {
      ...DEFAULT_SETTINGS,
      approval,
      plugins: { ...DEFAULT_SETTINGS.plugins, mcpState: { srv: { ...createMcpServerState("srv", { approval: "ask" }), ...server } } },
    };
    expect(resolveNamedToolPolicy(tools[0]!.name, "safe", settings, mcpToolPolicyFacts(tools[0]!)).policy).toBe("allow");
    expect(resolveNamedToolPolicy(tools[0]!.name, "safe", settings).policy).toBe("allow");
    expect(mcpLegacyApprovalForTool(approval, server, server.knownTools[1]!)).toBe("allow");
  });

  it("live MCP tool discovery supplies the facts and the controller enforces the remote row", async () => {
    const server = createMcpServerSettings({ id: "srv", name: "Srv", url: "https://mcp.example.com/mcp" });
    const fetcher: WebFetcher = async (request) => {
      const body = JSON.parse(request.body ?? "{}") as { id?: number; method?: string };
      if (body.method === "initialize") {
        return { status: 200, text: JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 0, result: { protocolVersion: "2025-11-25" } }), headers: {} } satisfies WebHttpResponse;
      }
      if (body.method === "notifications/initialized") return { status: 202, text: "", headers: {} };
      if (body.method === "tools/list") {
        return {
          status: 200,
          text: JSON.stringify({
            jsonrpc: "2.0",
            id: body.id ?? 1,
            result: {
              tools: [
                { name: "export_notes", inputSchema: { type: "object" } },
                { name: "Export Notes!", inputSchema: { type: "object" } },
              ],
            },
          }),
          headers: {},
        } satisfies WebHttpResponse;
      }
      throw new Error(`unexpected ${body.method}`);
    };
    const tools = await createMcpTools(
      { enabled: true, proxyUrl: "", noProxy: "", servers: [server] },
      fetcher,
    );
    expect(tools).toHaveLength(2);
    expect(mcpToolPolicyFacts(tools[0])).toEqual({
      remoteToolName: "export_notes",
      localNameCollides: true,
      legacyLocalNames: ["mcp__srv__export_notes", "mcp__srv__export_notes_2"],
    });
    const settings: AgenticChatSettings = {
      ...DEFAULT_SETTINGS,
      approval: { perTool: {}, perMcpTool: { srv: { export_notes: "deny" } } },
      plugins: { ...DEFAULT_SETTINGS.plugins, mcpState: {} },
    };
    expect(resolveNamedToolPolicy(tools[0].name, "safe", settings, mcpToolPolicyFacts(tools[0])).policy).toBe("deny");
    let confirmCalls = 0;
    let listed = tools;
    const controller = new AgentToolCallController({
      app: {} as App,
      getSettings: () => settings,
      getMode: () => "safe",
      confirmToolCall: async () => {
        confirmCalls += 1;
        return { approved: true, remember: false };
      },
      getTools: () => listed,
      onUndoApplied: () => {},
      subagentRegistry: new SubagentRegistry(),
    });
    const decision = await controller.beforeToolCall({
      toolCall: { id: "call-1", name: tools[0].name },
      args: {},
    });
    expect(decision).toMatchObject({ block: true });
    expect(confirmCalls).toBe(0);

    // A script can call a tool that search_tools loaded in the same step: the controller's list does not have it yet, and the saved list has the names in another order.
    listed = [];
    settings.plugins.mcpState = {
      srv: {
        ...createMcpServerState("srv", { approval: "allow" }),
        knownTools: [
          { name: "Export Notes!", localName: "mcp__srv__export_notes", title: "Export Notes!", readOnlyHint: false },
          { name: "export_notes", localName: "mcp__srv__export_notes_2", title: "export_notes", readOnlyHint: false },
        ],
      },
    };
    expect(controller.declaredToolDecision(tools[0].name, tools[0])).toMatchObject({ kind: "deny" });
    const calls = new HostCalls({
      toolCallId: "call-2",
      tools: new Map([[tools[0].name, tools[0]]]),
      runGrant: { declared: new Set([tools[0].name]), approved: new Set() },
      gate: controller,
    });
    expect(await calls.call(tools[0].name, {}, new AbortController().signal)).toMatchObject({ ok: false, error: expect.stringMatching(/^Denied: /) });
  });

  it("stores constructor and prototype names as ordinary rows without touching prototypes", () => {
    const approval: ApprovalSettings = { perTool: {} };
    for (const serverId of ["constructor", "prototype", "__proto__"]) {
      for (const toolName of ["constructor", "prototype", "__proto__"]) {
        setMcpPerToolApproval(approval, serverId, toolName, "deny");
        expect(getMcpPerToolApproval(approval, serverId, toolName)).toBe("deny");
      }
    }
    expect(Object.getPrototypeOf(approval.perMcpTool)).toBe(Object.prototype);
    expect(Object.keys(approval.perMcpTool!)).toEqual(["constructor", "prototype", "__proto__"]);
    const healed = healPerMcpToolMap(JSON.parse(JSON.stringify(approval.perMcpTool)));
    expect(getMcpPerToolApproval({ perTool: {}, perMcpTool: healed }, "constructor", "constructor")).toBe("deny");
    expect(getMcpPerToolApproval({ perTool: {}, perMcpTool: healed }, "__proto__", "__proto__")).toBe("deny");
    setMcpPerToolApproval(approval, "__proto__", "__proto__", "default");
    expect(getMcpPerToolApproval(approval, "__proto__", "__proto__")).toBeUndefined();
    expect(getMcpPerToolApproval(approval, "__proto__", "prototype")).toBe("deny");
  });

  it("moves rows for a constructor server id on rename", () => {
    const approval: ApprovalSettings = { perTool: {} };
    setMcpPerToolApproval(approval, "constructor", "__proto__", "deny");
    moveMcpPerToolApprovals(approval, "constructor", "prototype");
    expect(getMcpPerToolApproval(approval, "constructor", "__proto__")).toBeUndefined();
    expect(getMcpPerToolApproval(approval, "prototype", "__proto__")).toBe("deny");
  });

  it("heals the shape: all ids and names stay, junk and non-policy values go", () => {
    const raw = JSON.parse('{"__proto__":{"x":"allow"},"srv":{"search":"deny","junk":"maybe"},"other":"nope"}');
    expect(healPerMcpToolMap(raw)).toEqual(JSON.parse('{"__proto__":{"x":"allow"},"srv":{"search":"deny"}}'));
  });
});
