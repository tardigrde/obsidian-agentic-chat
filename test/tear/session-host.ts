import { host } from "@anomaly/tear/mbt";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { buildSummaryMessage, isSummaryMessage } from "../../src/agent/compaction";
import { parseSessionEntries } from "../../src/session/jsonl";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../src/session/session-manager";
import { FakeAdapter } from "../support/fake-adapter";

/**
 * Shared tear host for the session-manager trial tests.
 *
 * One real ObsidianSessionManager over a FakeAdapter, driven by named
 * actions. This mirrors the action set of the fast-check property in
 * test/unit/session/session.properties.test.ts so the two runs compare
 * like for like. The host tracks the body/summary messages it must pass
 * to rewriteMessages and appendCompaction; the tests keep a separate
 * small oracle of text tokens and side-entry counts.
 *
 * Trial only (draft PR): synthetic text only, never real vault notes.
 */

export const BUG_DROP_SIDE = "drop-side-on-rewrite";

const SIDE_TYPES = ["file_checkpoint", "diagnostics", "future_entry"] as const;
export type SideKind = (typeof SIDE_TYPES)[number];

export type Act =
  | { op: "message"; text: string }
  | { op: "second-instance"; text: string }
  | { op: "side"; kind: SideKind }
  | { op: "rewrite"; keep: number }
  | { op: "compact"; keep: number }
  | { op: "crash"; keep: number }
  | { op: "reload" };

export interface Reply {
  crashed?: boolean;
}

export interface Snap {
  sideTypes: string[];
  sideIdsUnique: boolean;
  /** Tokens of the manager's context: "<summary>" or the message text. */
  context: string[];
  /** Tokens a fresh manager loads from the same file. */
  fresh: string[];
}

interface App {
  sm: ObsidianSessionManager;
  adapter: FakeAdapter;
  registry: SessionWriteRegistry;
  path: string;
  body: AgentMessage[];
  summary: AgentMessage | undefined;
  compactions: number;
  sideSeq: number;
}

const DEFAULTS = { provider: "openrouter", modelId: "x/y", thinkingLevel: "off" as const };
const SESSION_DIR = "sessions";
const CWD = "vault:tear";

function user(text: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: 1 } as AgentMessage;
}

function tokenOf(message: AgentMessage): string {
  if (isSummaryMessage(message)) return "<summary>";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (typeof part === "object" && part !== null && "text" in part ? String(part.text ?? "") : ""))
    .join("");
}

function keptBody(body: AgentMessage[], keep: number): AgentMessage[] {
  return keep === 0 ? [] : body.slice(-keep);
}

export const sessionHost = host<App, Act, Reply, Snap>({
  async open(ctx) {
    const adapter = new FakeAdapter();
    const registry = new SessionWriteRegistry();
    const sm = new ObsidianSessionManager(adapter.asDataAdapter(), SESSION_DIR, CWD, registry);
    const info = await sm.createSession(DEFAULTS);
    const app: App = {
      sm,
      adapter,
      registry,
      path: info.path,
      body: [],
      summary: undefined,
      compactions: 0,
      sideSeq: 0,
    };
    if (ctx.bug === BUG_DROP_SIDE) {
      // Planted bug: a rewrite silently drops every side entry from the file.
      const original = sm.rewriteMessages.bind(sm);
      sm.rewriteMessages = async (messages, options) => {
        await original(messages, options);
        const raw = adapter.files.get(info.path) ?? "";
        const kept = raw
          .trimEnd()
          .split("\n")
          .filter((line) => {
            try {
              const type = (JSON.parse(line) as { type?: unknown }).type;
              return !(SIDE_TYPES as readonly string[]).includes(String(type));
            } catch {
              return true;
            }
          });
        adapter.files.set(info.path, `${kept.join("\n")}\n`);
      };
    }
    return app;
  },

  async act(app, a): Promise<Reply> {
    const { sm, adapter, registry, path } = app;
    switch (a.op) {
      case "message":
        app.body.push(user(a.text));
        await sm.appendMessage(app.body[app.body.length - 1] as AgentMessage);
        return {};
      case "second-instance": {
        const other = new ObsidianSessionManager(adapter.asDataAdapter(), SESSION_DIR, CWD, registry);
        await other.loadSession(path);
        app.body.push(user(a.text));
        await other.appendMessage(app.body[app.body.length - 1] as AgentMessage);
        await sm.loadSession(path);
        return {};
      }
      case "side": {
        app.sideSeq += 1;
        const n = app.sideSeq;
        if (a.kind === "file_checkpoint") {
          await sm.appendFileCheckpoint({
            version: 1,
            id: `cp-${n}`,
            toolCallId: `c${n}`,
            toolName: "write",
            createdAt: "2026-12-08T10:00:00.000Z",
            entries: [{ kind: "content", path: "A.md", before: `body-${n}` }],
          });
        } else if (a.kind === "diagnostics") {
          await sm.appendDiagnostics({ code: `d-${n}`, count: n });
        } else {
          const lines = (adapter.files.get(path) ?? "").trimEnd().split("\n");
          const leaf = (JSON.parse(lines.at(-1) ?? "{}") as { id: string }).id;
          lines.push(
            JSON.stringify({
              type: "future_entry",
              id: `fe-${n}`,
              parentId: leaf,
              timestamp: "2026-12-08T10:00:00.000Z",
              payload: { n },
            }),
          );
          adapter.files.set(path, `${lines.join("\n")}\n`);
          await sm.loadSession(path);
        }
        return {};
      }
      case "rewrite": {
        const kept = keptBody(app.body, a.keep);
        await sm.rewriteMessages([...(app.summary ? [app.summary] : []), ...kept]);
        app.body = kept;
        return {};
      }
      case "compact": {
        if (app.body.length === 0) return {};
        const k = a.keep % app.body.length;
        app.compactions += 1;
        app.summary = buildSummaryMessage(`summary ${app.compactions}`, app.compactions);
        await sm.appendCompaction(app.summary, k + (app.compactions > 1 ? 1 : 0));
        app.body = app.body.slice(k);
        return {};
      }
      case "crash": {
        const kept = keptBody(app.body, a.keep);
        const messages = [...(app.summary ? [app.summary] : []), ...kept];
        const write = adapter.write.bind(adapter);
        let failed = false;
        adapter.write = async (p: string, data: string) => {
          if (!failed) {
            failed = true;
            throw new Error("disk");
          }
          return write(p, data);
        };
        try {
          await sm.rewriteMessages(messages);
          return { crashed: false };
        } catch {
          return { crashed: true };
        } finally {
          adapter.write = write;
        }
      }
      case "reload":
        await sm.loadSession(path);
        return {};
    }
  },

  async observe(app): Promise<Snap> {
    const content = app.adapter.files.get(app.path) ?? "";
    const side = parseSessionEntries(content).filter((entry) =>
      (SIDE_TYPES as readonly string[]).includes(entry.type),
    );
    const fresh = new ObsidianSessionManager(
      app.adapter.asDataAdapter(),
      SESSION_DIR,
      CWD,
      new SessionWriteRegistry(),
    );
    await fresh.loadSession(app.path);
    return {
      sideTypes: side.map((entry) => entry.type),
      sideIdsUnique: new Set(side.map((entry) => entry.id)).size === side.length,
      context: app.sm.buildSessionContext().messages.map(tokenOf),
      fresh: fresh.buildSessionContext().messages.map(tokenOf),
    };
  },
});
