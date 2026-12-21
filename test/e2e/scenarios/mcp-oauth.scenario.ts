import { browser } from "@wdio/globals";
import { sendPrompt, waitForTranscript } from "../support/chat";
import { closeAgenticChatSettings, focusMainWindow, openAgenticChatSettings, selectSettingsTab } from "../support/settings-ui";
import { completeMobileSignIn, fireOAuthProtocolCallback, editStubPackageUrl, mcpToolNames, must, readOnlyMcpState, removeStubPackage, setMobilePlatform, settingsButtons, startMobileSignIn, waitForSettingsButton } from "../support/mcp-scenario";
import { startMcpStub, stopMcpStub } from "../support/mcp-stub";
import type { Scenario } from "../support/scenario";
import { text, tool } from "../../support/fake-gateway";

/**
 * MCP sign-in against a stub that is its own authorization server. The
 * scenario plays the browser: it reads the link the sign-in notice offers, and
 * returns to the app through the plugin's `obsidian://` handler, as the phone
 * does. The platform flag is flipped to the phone's for the sign-in only.
 */

export const mcpPhoneSignInRejectsOtherFlow: Scenario = {
  id: "MCP-phone-signin-rejects-other-flow",
  claims: ["MCP-6", "MCP-7"],
  settings: { mcp: { enabled: true } },
  vault: {},
  turns: [text("unused")],
  act: async () => {
    const stub = await startMcpStub({ oauth: true });
    try {
      const { state, link } = await startMobileSignIn(stub);
      must(state, "the sign-in link has no state");
      must(link.searchParams.get("redirect_uri") === "obsidian://agentic-chat-mcp-oauth", `phone sign-in must return through obsidian://, got ${link.searchParams.get("redirect_uri")}`);
      // A callback that belongs to another flow: refused, nothing is exchanged.
      await fireOAuthProtocolCallback({ code: stub.code, state: "another-flow" });
      await browser.pause(500);
      must(stub.grants.length === 0, "a callback for another flow reached the token endpoint");
      // The real one still completes the sign-in that was waiting.
      await fireOAuthProtocolCallback({ code: stub.code, state });
      await waitForSettingsButton("Re-authenticate");
      must(stub.grants.length >= 1 && stub.grants[0].grant === "authorization_code", "the token endpoint did not get the authorization code");
    } finally {
      await setMobilePlatform(false);
      await closeAgenticChatSettings().catch(() => undefined);
      await focusMainWindow();
      await removeStubPackage();
      await stopMcpStub(stub.server);
    }
  },
  expect: { vault: {} },
};

export const mcpExpiredTokenRefreshesBeforeRequest: Scenario = {
  id: "MCP-expired-token-refreshes",
  claims: ["MCP-9"],
  settings: { mcp: { enabled: true } },
  vault: {},
  turns: [tool("search_tools", { query: "echo" }, { id: "call_s1" }), text("I can use echo.")],
  act: async () => {
    // Every token this stub issues lives 30 s: inside the plugin's 60 s margin, so it is already due for a refresh.
    const stub = await startMcpStub({ oauth: true, accessTtlSeconds: 30 });
    try {
      await completeMobileSignIn(stub);
      const grantsBefore = stub.grants.length;
      await sendPrompt("use the server");
      await waitForTranscript("I can use echo.", 30_000);
      const refreshed = stub.grants.slice(grantsBefore).filter((grant) => grant.grant === "refresh_token");
      must(refreshed.length > 0, `the expired token was not refreshed before the request; grants after sign-in: ${JSON.stringify(stub.grants.slice(grantsBefore))}`);
      must(stub.bearers.at(-1) === stub.grants.at(-1)?.issued, "the last MCP request did not use the refreshed token");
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
      custom: (requests) => (mcpToolNames(requests[1]).some((name) => name.endsWith("echo")) ? [] : ["wire: the echo tool did not reach the model after the token refresh"]),
    },
  },
};

export const mcpEndpointMoveClearsSignIn: Scenario = {
  id: "MCP-endpoint-move-clears-signin",
  claims: ["MCP-10"],
  settings: { mcp: { enabled: true } },
  vault: {},
  turns: [text("unused")],
  act: async () => {
    const stub = await startMcpStub({ oauth: true });
    try {
      await completeMobileSignIn(stub);
      const before = await readOnlyMcpState();
      must(before.accessToken && before.knownTools > 0, `the control failed: a signed-in server must hold a token and its tools, got ${JSON.stringify(before)}`);
      // Control: the package is written again with the same URL. Nothing moved, so the sign-in stays.
      await editStubPackageUrl(stub.url);
      await openAgenticChatSettings();
      try {
        await selectSettingsTab("Advanced");
        await waitForSettingsButton("Re-authenticate");
      } finally {
        await closeAgenticChatSettings();
      }
      const kept = await readOnlyMcpState();
      must(kept.accessToken && kept.knownTools > 0, `the control failed: rewriting the same URL cleared the sign-in: ${JSON.stringify(kept)}`);
      // The package's mcp.json now names the same server with a trailing slash: an endpoint move, not a formatting edit.
      await editStubPackageUrl(`${stub.url}/`);
      await openAgenticChatSettings();
      try {
        await selectSettingsTab("Advanced");
        await waitForSettingsButton("Authenticate & test");
        must(!(await settingsButtons()).includes("Re-authenticate"), "the row still offers Re-authenticate after the endpoint moved");
      } finally {
        await closeAgenticChatSettings();
      }
      const after = await readOnlyMcpState();
      must(!after.accessToken && !after.refreshToken && after.knownTools === 0, `the move kept sign-in or tools: ${JSON.stringify(after)}`);
    } finally {
      await removeStubPackage();
      await stopMcpStub(stub.server);
    }
  },
  expect: { vault: {} },
};
