import { sendPrompt, waitForTranscript } from "../support/chat";
import { addServerInSettings, installStubPackage, listsMcpServer, mcpToolNames, removeStubPackage, setMcpEnabled } from "../support/mcp-scenario";
import { startMcpStub, stopMcpStub } from "../support/mcp-stub";
import type { Scenario } from "../support/scenario";
import { text, tool } from "../../support/fake-gateway";

/**
 * MCP claims on the wire: the model sees an MCP tool only when MCP is on and
 * the server is enabled. A real stub server answers tools/list, so a tool that
 * reaches the model proves the whole path: package, setting, connection.
 */

export const mcpOnAddedServerOffersTool: Scenario = {
  id: "MCP-added-server-offers-tool",
  claims: ["MCP-1"],
  settings: { mcp: { enabled: true } },
  vault: {},
  // MCP tools are deferred: the prompt lists the server, the model loads its tool with search_tools.
  turns: [tool("search_tools", { query: "echo" }, { id: "call_s1" }), text("I can use echo.")],
  act: async () => {
    const stub = await startMcpStub();
    try {
      await addServerInSettings(stub.url);
      await sendPrompt("use the server");
      await waitForTranscript("I can use echo.", 30_000);
    } finally {
      await removeStubPackage();
      await stopMcpStub(stub.server);
    }
  },
  expect: {
    sees: ["I can use echo."],
    vault: {},
    wire: {
      requests: 2,
      // The control for the scenarios below: with MCP on and a server added, the prompt lists it and the loaded tool reaches the model.
      custom: (requests) => {
        const failures: string[] = [];
        if (!listsMcpServer(requests[0])) failures.push("wire: the prompt does not list the added MCP server");
        if (mcpToolNames(requests[0]).length > 0) failures.push("wire: an MCP tool was offered before search_tools loaded it");
        if (!mcpToolNames(requests[1]).some((name) => name.endsWith("echo"))) failures.push("wire: the loaded echo tool did not reach the model");
        return failures;
      },
    },
  },
};

const URL_SECRET = "url-key-55120";

/** #768: the server fails after the user added it. The agent finds the reason itself, and the key in the server's URL stays out. */
export const diagnosticsExplainsFailingServer: Scenario = {
  id: "CMD-diagnostics-failing-mcp-server",
  claims: ["CMD-16", "CMD-17", "CMD-18", "CMD-19"],
  settings: { mcp: { enabled: true } },
  vault: {},
  turns: [
    tool("search_tools", { query: "diagnostics" }, { id: "call_s1" }),
    tool("diagnostics", {}, { id: "call_d1" }),
    text("Your MCP server does not answer. Check its URL in Settings."),
  ],
  act: async () => {
    const stub = await startMcpStub();
    try {
      await addServerInSettings(`${stub.url}?api_key=${URL_SECRET}`);
      await stopMcpStub(stub.server);
      await sendPrompt("why does my server not work?");
      await waitForTranscript("Your MCP server does not answer.", 60_000);
    } finally {
      await removeStubPackage();
      await stopMcpStub(stub.server);
    }
  },
  expect: {
    sees: ["Your MCP server does not answer."],
    notSees: ["Doctor ·", URL_SECRET],
    vault: {},
    session: { toolResults: { call_s1: { isError: false }, call_d1: { isError: false } }, absent: [URL_SECRET, "wire-key"] },
    wire: {
      requests: 3,
      toolsAbsent: ["diagnostics"],
      bodyContains: [
        { request: 2, text: "fails: the request failed (ERR_CONNECTION_REFUSED)." },
        { request: 2, text: "Fix: Settings → MCP: check the URL and the key, then Test." },
      ],
      bodyAbsent: [URL_SECRET, "wire-key", "net::"],
      custom: (requests) => {
        const offered = (requests[1]?.body?.tools as Array<{ function?: { name?: string } }> | undefined) ?? [];
        return offered.some((entry) => entry.function?.name === "diagnostics") ? [] : ["wire: search_tools did not load diagnostics"];
      },
    },
  },
};

export const mcpOffHidesEnabledServer: Scenario = {
  id: "MCP-off-offers-no-tool",
  claims: ["MCP-1"],
  settings: { mcp: { enabled: true } },
  vault: {},
  turns: [text("No tools from MCP.")],
  act: async () => {
    const stub = await startMcpStub();
    try {
      await addServerInSettings(stub.url);
      // The server is added and enabled, then the user turns MCP off: the model must not hear of it.
      await setMcpEnabled(false);
      await sendPrompt("anything");
      await waitForTranscript("No tools from MCP.", 30_000);
    } finally {
      await removeStubPackage();
      await stopMcpStub(stub.server);
    }
  },
  expect: {
    sees: ["No tools from MCP."],
    vault: {},
    wire: {
      requests: 1,
      custom: (requests) => (listsMcpServer(requests[0]) || mcpToolNames(requests[0]).length > 0 ? ["wire: MCP is off, yet the model was told about an MCP server or tool"] : []),
    },
  },
};

export const mcpImportedStartsDisabled: Scenario = {
  id: "MCP-imported-starts-disabled",
  claims: ["MCP-4"],
  settings: { mcp: { enabled: true } },
  vault: {},
  turns: [text("Nothing from the imported server.")],
  act: async () => {
    const stub = await startMcpStub();
    try {
      await installStubPackage(stub.url);
      await sendPrompt("anything");
      await waitForTranscript("Nothing from the imported server.", 30_000);
    } finally {
      await removeStubPackage();
      await stopMcpStub(stub.server);
    }
  },
  expect: {
    sees: ["Nothing from the imported server."],
    vault: {},
    wire: {
      requests: 1,
      custom: (requests) => (listsMcpServer(requests[0]) || mcpToolNames(requests[0]).length > 0 ? ["wire: an imported server reached the model before the user enabled it"] : []),
    },
  },
};
