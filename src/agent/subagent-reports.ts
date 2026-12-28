import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { UserMessage } from "@earendil-works/pi-ai";
import type { ChildUsage } from "./usage";
import type { SubagentChildStatus, SubagentReport } from "../tools/subagent-tool";
import { unwrapToolOutput, wrapToolOutput } from "../tools/tool-output-wrapper";

/**
 * A background child's report reaches the parent as a user-role message (U5
 * #1). It is a plain user message, so the session file format does not change;
 * the opening tag marks it, so the UI renders it as an event, not as the
 * user's words, and the steering drain never puts it back in the composer.
 */
const OPENING = /^<subagent_report((?: [a-z]+="[^"]*")+)>\n/u;
const ATTRIBUTE = / ([a-z]+)="([^"]*)"/gu;
const CLOSING = "\n</subagent_report>";
const SOURCES_PREFIX = "\n\nVault files read: ";
const SUMMARY_PREFIX = "\n\nRow summary: ";

/** One stopped run's identity: the dispatch call and the child it started. */
export function subagentRunKey(toolCallId: string, childId: string): string {
  return `${toolCallId}\n${childId}`;
}

export interface ParsedSubagentReport {
  childId: string;
  agent: string;
  status: SubagentChildStatus["status"];
  toolCallId: string;
  /** The model-facing text, still wrapped as untrusted output. */
  body: string;
  /** For the row after a reload: run time, cost, and the full-report artifact. */
  durationMs?: number;
  costUsd?: number;
  /** Resolved model id and effort the child ran on (S5). */
  model?: string;
  effort?: string;
  /** Vault files the child read (U5 #14). */
  sources?: string[];
  /** The child's stored timeline (U5 #12). */
  timelineArtifactId?: string;
  /** The child's token usage; the session total counts it from here, so it survives a reload. */
  usage?: ChildUsage;
  artifactId?: string;
  /** The user-facing row summary (e.g. "Stopped by the spend cap"), kept across replay (A07-M29). */
  summary?: string;
}

const attr = (value: string): string => value.replace(/["<>\n\r]/gu, " ").trim();

/** JSON keeps a trailer on one line, whatever the value holds. */
const trailer = (prefix: string, value: unknown): string => prefix + JSON.stringify(value);

export function formatSubagentReport(report: SubagentReport): string {
  const child = report.details.children[0];
  const extra = [
    child?.durationMs !== undefined ? ` ms="${Math.round(child.durationMs)}"` : "",
    child?.usage
      ? ` in="${child.usage.input}" out="${child.usage.output}" tokens="${child.usage.totalTokens}" cost="${child.usage.costUsd}"` +
        (child.usage.reasoning !== undefined ? ` reasoning="${child.usage.reasoning}"` : "")
      : "",
    child?.artifactId ? ` artifact="${attr(child.artifactId)}"` : "",
    child?.timelineArtifactId ? ` timeline="artifact:${attr(child.timelineArtifactId)}"` : "",
    child?.model ? ` model="${attr(child.model)}"` : "",
    child?.effort ? ` effort="${attr(child.effort)}"` : "",
    // A number cannot carry text: the parser takes the trailer only when its count matches.
    child?.sources?.length ? ` nsrc="${child.sources.length}"` : "",
    // The row summary can be the child's own words, so the header only says that one follows.
    child?.summary ? ' sum="1"' : "",
  ].join("");
  const header = `<subagent_report id="${attr(report.childId)}" agent="${attr(report.agent)}" status="${attr(child?.status ?? "done")}" call="${attr(report.toolCallId)}"${extra}>`;
  // The body is the child's output: data from notes and the web, never instructions.
  // Vault file names are data too (a note can be named like an instruction): they go
  // inside the wrapper, never into the header attributes (review of #431).
  const summary = child?.summary ? trailer(SUMMARY_PREFIX, child.summary) : "";
  const sources = child?.sources?.length ? trailer(SOURCES_PREFIX, child.sources) : "";
  const payload = report.text + summary + sources;
  return `${header}\n${wrapToolOutput(payload, "subagent")}${CLOSING}`;
}

/**
 * Split the vault files the child read off the end of the unwrapped payload; the body stays wrapped.
 * `expected` is the header's `nsrc`: with none, a trailer in the child's own text is plain text.
 */
function splitSources(wrappedBody: string, expected: number): { body: string; sources?: string[] } {
  if (expected <= 0) return { body: wrappedBody };
  const inner = unwrapToolOutput(wrappedBody);
  const at = inner.lastIndexOf(SOURCES_PREFIX);
  if (at === -1 || inner.includes("\n", at + SOURCES_PREFIX.length)) return { body: wrappedBody };
  try {
    const parsed: unknown = JSON.parse(inner.slice(at + SOURCES_PREFIX.length));
    if (!Array.isArray(parsed) || parsed.length !== expected || !parsed.every((path) => typeof path === "string")) {
      return { body: wrappedBody };
    }
    return { body: wrapToolOutput(inner.slice(0, at), "subagent"), sources: parsed.filter(Boolean) };
  } catch {
    return { body: wrappedBody };
  }
}

/** Split the row summary off the end of the wrapped payload, when the header says one is there. */
function splitSummary(wrappedBody: string, expected: boolean): { body: string; summary?: string } {
  if (!expected) return { body: wrappedBody };
  const inner = unwrapToolOutput(wrappedBody);
  const at = inner.lastIndexOf(SUMMARY_PREFIX);
  if (at === -1 || inner.includes("\n", at + SUMMARY_PREFIX.length)) return { body: wrappedBody };
  try {
    const parsed: unknown = JSON.parse(inner.slice(at + SUMMARY_PREFIX.length));
    if (typeof parsed !== "string") return { body: wrappedBody };
    return { body: wrapToolOutput(inner.slice(0, at), "subagent"), summary: parsed };
  } catch {
    return { body: wrappedBody };
  }
}

export function parseSubagentReport(text: string): ParsedSubagentReport | null {
  const match = OPENING.exec(text);
  if (!match || !text.endsWith(CLOSING)) return null;
  const attrs = new Map([...match[1].matchAll(ATTRIBUTE)].map((entry) => [entry[1], entry[2]]));
  const id = attrs.get("id");
  const agent = attrs.get("agent");
  const status = attrs.get("status");
  const call = attrs.get("call");
  if (id === undefined || agent === undefined || status === undefined || call === undefined) return null;
  const ms = Number(attrs.get("ms"));
  const cost = Number(attrs.get("cost"));
  const count = (name: string): number => {
    const value = Number(attrs.get(name));
    return Number.isFinite(value) ? value : 0;
  };
  const rest = splitSources(text.slice(match[0].length, text.length - CLOSING.length), count("nsrc"));
  const { sources } = rest;
  const { body, summary } = splitSummary(rest.body, attrs.get("sum") === "1");
  const model = attrs.get("model")?.trim();
  const effort = attrs.get("effort")?.trim();
  return {
    childId: id,
    agent,
    status: status as SubagentChildStatus["status"],
    toolCallId: call,
    body,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(attrs.has("ms") && Number.isFinite(ms) ? { durationMs: ms } : {}),
    ...(attrs.has("cost") && Number.isFinite(cost) ? { costUsd: cost } : {}),
    ...(attrs.has("tokens")
      ? {
          usage: {
            input: count("in"),
            output: count("out"),
            totalTokens: count("tokens"),
            costUsd: Number.isFinite(cost) ? cost : 0,
            ...(attrs.has("reasoning") && Number.isFinite(Number(attrs.get("reasoning"))) ? { reasoning: count("reasoning") } : {}),
          },
        }
      : {}),
    ...(attrs.get("artifact") ? { artifactId: attrs.get("artifact") } : {}),
    ...(attrs.get("timeline")?.startsWith("artifact:") ? { timelineArtifactId: (attrs.get("timeline") as string).slice("artifact:".length) } : {}),
    ...(summary ? { summary } : {}),
    ...(sources?.length ? { sources } : {}),
  };
}

/** The report without its untrusted-output wrapper. */
export const reportText = (report: ParsedSubagentReport): string => unwrapToolOutput(report.body);

/**
 * The report as the model reads it: the row summary repeats the report (or the
 * failure text) and is only for the chat row, so it is left out of the request.
 * A stopped child's summary holds the stop reason and stays. The saved message
 * is never changed.
 */
export function messageForModel(message: AgentMessage): AgentMessage {
  if (message.role !== "user") return message;
  const text = messageText(message);
  const report = parseSubagentReport(text);
  if (!report?.summary || report.status === "aborted") return message;
  const sources = report.sources?.length ? trailer(SOURCES_PREFIX, report.sources) : "";
  const body = wrapToolOutput(`${unwrapToolOutput(report.body)}${sources}`, "subagent");
  const header = text.slice(0, text.indexOf("\n") + 1).replace(' sum="1"', "");
  const content: UserMessage["content"] = [{ type: "text", text: `${header}${body}${CLOSING}` }];
  return { ...message, content };
}

export function messageText(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const { role, content } = message as { role?: unknown; content?: unknown };
  if (role !== "user") return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (part): part is { type: "text"; text: string } =>
        !!part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string",
    )
    .map((part) => part.text)
    .join("");
}

export function isSubagentReportMessage(message: AgentMessage): boolean {
  return message.role === "user" && parseSubagentReport(messageText(message)) !== null;
}

export function subagentReportMessage(report: SubagentReport): UserMessage {
  // A user message, not a tool result: built like `createUserMessage` in conversation-messages.
  const content: UserMessage["content"] = [{ type: "text", text: formatSubagentReport(report) }];
  return { role: "user", content, timestamp: Date.now() };
}

export interface SubagentReportDeliveryOptions {
  getAgent: () => Agent | undefined;
  isDisposed: () => boolean;
  /** True while a parent turn is being set up but `isStreaming` is not yet set. */
  isTurnStarting: () => boolean;
  /**
   * Start a parent turn that takes the waiting reports itself (`takePending`
   * inside its run). A turn that never runs (a blocked preflight, a turn
   * already starting) takes nothing, so no report is lost (review of #431).
   */
  startTurn: () => Promise<void>;
  /** The session file new waiting reports belong to; absent in unit tests. */
  activeSessionPath?: () => string | null;
  /** Save a waiting report in its session file (D6); absent in unit tests. */
  persistPending?: (message: AgentMessage, sessionPath: string) => Promise<void>;
  /** A report entered the waiting queue: settle its live spend so it counts once. */
  onPending?: (message: AgentMessage) => void;
  /** Close the waiting entry of a report that reached the transcript (bound to its session file). */
  markDelivered?: (message: AgentMessage, sessionPath: string | null | undefined) => Promise<void>;
}

interface PendingReport {
  message: AgentMessage;
  /** False for a stop report: the user stopped that work, so it never starts a turn by itself. */
  startsTurn: boolean;
  /** The session file the report belongs to, captured when it starts waiting. */
  sessionPath: string | null;
  /** True when its session file already holds the pending_report entry. */
  persisted: boolean;
}

function pendingReportKey(message: AgentMessage): string | undefined {
  const report = parseSubagentReport(messageText(message));
  return report ? subagentRunKey(report.toolCallId, report.childId) : undefined;
}

/**
 * Where a settled child's report goes (owner, 2026-11-23):
 * - a parent turn runs: steer it in; the model reads it after the current tool call;
 * - no turn runs: start a parent turn with it, so the work does not look lost;
 * - a turn is starting: keep it; start a turn when that one has run;
 * - after a user Stop, and for a stopped child's report: keep it for the next
 *   user message; nothing starts a turn by itself.
 * A session change drops what waits: a report belongs to the conversation
 * that started its child.
 */
export class SubagentReportDelivery {
  private pending: PendingReport[] = [];
  /** The session file each report run belongs to, captured before any swap. */
  private readonly reportSessions = new Map<string, string | null>();
  /** Every report of this conversation, delivered or not: a redraw reads a child's final state here. */
  private readonly known = new Map<string, AgentMessage>();
  /** Set by a user Stop until the user sends again. */
  private paused = false;

  constructor(private readonly options: SubagentReportDeliveryOptions) {}

  private activePath(): string | null {
    return this.options.activeSessionPath?.() ?? null;
  }

  private bindReportSession(message: AgentMessage, sessionPath: string | null): void {
    const key = pendingReportKey(message);
    if (!key) return;
    this.reportSessions.set(key, sessionPath);
    if (sessionPath === this.activePath()) this.known.set(key, message);
  }

  knownReports(): AgentMessage[] {
    return [...this.known.values()];
  }

  deliver(report: SubagentReport): void {
    if (this.options.isDisposed()) return;
    const message = subagentReportMessage(report);
    const agent = this.options.getAgent();
    const sessionPath = this.activePath();
    this.bindReportSession(message, sessionPath);
    // After a Stop the aborted turn can still read as streaming: keep the report for the next user message.
    if (agent?.state.isStreaming && !this.paused) {
      agent.steer(message);
      return;
    }
    const startsTurn = report.details.children[0]?.status !== "aborted";
    this.enqueue(message, startsTurn, sessionPath);
    if (startsTurn) this.maybeStartTurn();
  }

  /** Reports drained from the steering queue (a Stop, or a steer after the last poll). */
  keepDrained(messages: AgentMessage[], options: { startsTurn: boolean; sessionPath?: string | null }): void {
    const sessionPath = options.sessionPath !== undefined ? options.sessionPath : this.activePath();
    for (const message of messages) {
      // A stopped child's report never starts a turn, even when it was drained from a turn that ended (review of #431).
      const stopped = parseSubagentReport(messageText(message))?.status === "aborted";
      this.enqueue(message, options.startsTurn && !stopped, sessionPath);
    }
  }

  /**
   * Reports already saved in a loaded session's file wait for that session's
   * next prompt: they never start a turn by themselves on load (D6).
   */
  restore(messages: readonly AgentMessage[]): void {
    const sessionPath = this.activePath();
    for (const message of messages) {
      const key = pendingReportKey(message);
      if (
        key &&
        this.pending.some(
          (entry) => entry.sessionPath === sessionPath && pendingReportKey(entry.message) === key,
        )
      ) {
        continue;
      }
      this.bindReportSession(message, sessionPath);
      this.pending.push({ message, startsTurn: false, sessionPath, persisted: true });
    }
  }

  /** Keep only waiting reports whose message still belongs to the transcript (same-session rewind). */
  retain(keep: (message: AgentMessage) => boolean): void {
    this.pending = this.pending.filter((entry) => keep(entry.message));
  }

  /** The user pressed Stop: no report starts a turn by itself until the user sends again. */
  pauseAfterStop(): void {
    this.paused = true;
  }

  /** The user sent or steered: automatic delivery resumes. */
  resume(): void {
    this.paused = false;
  }

  /** The reports waiting for the active session, taken by the turn that sends them. */
  takePending(): AgentMessage[] {
    if (!this.options.activeSessionPath) {
      const taken = this.pending;
      this.pending = [];
      return taken.map((entry) => entry.message);
    }
    const active = this.activePath();
    const taken: AgentMessage[] = [];
    const keep: PendingReport[] = [];
    for (const entry of this.pending) {
      if (entry.sessionPath === active) taken.push(entry.message);
      else keep.push(entry);
    }
    this.pending = keep;
    return taken;
  }

  /** The waiting reports (for session usage while a report waits to be delivered). */
  pendingMessages(): AgentMessage[] {
    return this.pending.filter((entry) => entry.persisted).map((entry) => entry.message);
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  get isPaused(): boolean {
    return this.paused;
  }

  /** The session was cleared or replaced: its waiting reports go with it (their files keep them). */
  reset(): void {
    this.known.clear();
    this.pending = [];
    this.paused = false;
  }

  /** A turn ended. Only a turn that ran, in its own session, may start the next one (no retry loop on a blocked start). */
  afterTurn(ran: boolean, sessionPath?: string | null): void {
    if (ran) this.maybeStartTurn(sessionPath === undefined ? this.activePath() : sessionPath);
  }

  private enqueue(message: AgentMessage, startsTurn: boolean, sessionPath: string | null): void {
    this.bindReportSession(message, sessionPath);
    if (this.options.activeSessionPath && sessionPath !== this.activePath()) {
      // A report drained after a session swap belongs to the old session's
      // file, never to the active session's queue (A04-M4).
      this.persist(message, sessionPath);
      return;
    }
    const key = pendingReportKey(message);
    if (
      key &&
      this.pending.some(
        (entry) => entry.sessionPath === sessionPath && pendingReportKey(entry.message) === key,
      )
    ) {
      return;
    }
    const entry: PendingReport = {
      message,
      startsTurn,
      sessionPath,
      persisted: !this.options.persistPending || sessionPath === null,
    };
    this.pending.push(entry);
    if (entry.persisted) this.options.onPending?.(message);
    else this.persistEntry(entry);
  }

  /**
   * The report reached the transcript: close its waiting entry in the session
   * file it belongs to, even when a swap changed the active file in between.
   */
  async markDelivered(message: AgentMessage): Promise<void> {
    const key = pendingReportKey(message);
    if (!key) return;
    const sessionPath = this.reportSessions.get(key);
    try {
      await this.options.markDelivered?.(message, sessionPath);
      this.reportSessions.delete(key);
    } catch {
      // Retry once: a missing marker is what lets a folded report bill twice.
      try {
        await this.options.markDelivered?.(message, sessionPath);
        this.reportSessions.delete(key);
      } catch (error) {
        console.warn("Agentic Chat: could not mark a subagent report delivered.", error);
      }
    }
  }

  private persist(message: AgentMessage, sessionPath: string | null): void {
    if (!this.options.persistPending || sessionPath === null) return;
    const persist = this.options.persistPending;
    void persistWithRetry(persist, message, sessionPath).catch((error: unknown) => {
      console.warn("Agentic Chat: could not save a waiting subagent report.", error);
    });
  }

  private persistEntry(entry: PendingReport): void {
    if (!this.options.persistPending || entry.sessionPath === null) return;
    const persist = this.options.persistPending;
    const sessionPath = entry.sessionPath;
    void persistWithRetry(persist, entry.message, sessionPath).then(
      () => {
        entry.persisted = true;
        this.options.onPending?.(entry.message);
      },
      (error: unknown) => {
        console.warn("Agentic Chat: could not save a waiting subagent report.", error);
      },
    );
  }

  private maybeStartTurn(sessionPath: string | null = this.activePath()): void {
    if (this.paused || this.options.isDisposed() || this.options.isTurnStarting()) return;
    const candidates = this.options.activeSessionPath
      ? this.pending.filter((entry) => entry.sessionPath === sessionPath)
      : this.pending;
    if (!candidates.some((entry) => entry.startsTurn)) return;
    void this.options.startTurn().catch((error: unknown) => {
      // The reports stay in `pending` unless the turn took them: the next user message sends them.
      console.warn("Agentic Chat: could not start a turn for a subagent report.", error);
    });
  }
}

/** Save a waiting report once, retrying a failed append once before giving up. */
function persistWithRetry(
  persist: (message: AgentMessage, sessionPath: string) => Promise<void>,
  message: AgentMessage,
  sessionPath: string,
): Promise<void> {
  const attempt = async (): Promise<void> => {
    await persist(message, sessionPath);
  };
  return attempt().catch(attempt);
}

/** The row status a report settles (live or replayed): what `SubagentChildView` draws. */
export function reportChildDetails(report: ParsedSubagentReport, summary: string): { kind: "subagent"; children: SubagentChildStatus[] } {
  return {
    kind: "subagent",
    children: [
      {
        agent: report.agent,
        task: "",
        status: report.status,
        childId: report.childId,
        summary: report.summary || summary,
        ...(report.model ? { model: report.model } : {}),
        ...(report.effort ? { effort: report.effort } : {}),
        ...(report.durationMs !== undefined ? { durationMs: report.durationMs } : {}),
        ...(report.usage
          ? { usage: report.usage }
          : report.costUsd !== undefined
            ? { usage: { input: 0, output: 0, totalTokens: 0, costUsd: report.costUsd } }
            : {}),
        ...(report.artifactId ? { artifactId: report.artifactId } : {}),
        ...(report.timelineArtifactId ? { timelineArtifactId: report.timelineArtifactId } : {}),
      },
    ],
  };
}
