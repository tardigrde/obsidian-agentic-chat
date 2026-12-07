/**
 * Minimal Obsidian API mock, substituted for the real `obsidian` package via
 * a vitest resolve alias. Only what the non-UI modules touch at runtime.
 */

export class TAbstractFile {
  path = "";
  name = "";
  parent: TFolder | null = null;
}

export class TFile extends TAbstractFile {
  extension = "md";
  basename = "";
}

export class TFolder extends TAbstractFile {
  children: TAbstractFile[] = [];

  isRoot(): boolean {
    return this.path === "/";
  }
}

export function normalizePath(path: string): string {
  return path
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^\//, "")
    .replace(/\/$/, "");
}

export class App {
  vault: unknown;
  workspace: unknown;
}

export class Notice {
  /** Every notice constructed in a test file, for counting and message assertions. */
  static readonly instances: Notice[] = [];
  constructor(
    public message: string,
    public timeout?: number,
  ) {
    Notice.instances.push(this);
  }
  setMessage(message: string): this {
    this.message = message;
    return this;
  }
  hide(): void {
    // Notices are not mounted in tests.
  }
}

export class Component {}
export class ItemView extends Component {}
export class Plugin extends Component {}
export class PluginSettingTab {
  update(): void {}
}
export class Setting {}
export class Modal {
  constructor(public app?: unknown) {}
}
export class FuzzySuggestModal {
  constructor(public app?: unknown) {}
  setPlaceholder(): void {
    // No-op stub: the real Obsidian method configures the search input placeholder.
  }
  setInstructions(): void {
    // No-op stub: the real Obsidian method renders the instruction hints.
  }
}
export class SuggestModal {
  constructor(public app?: unknown) {}
  setPlaceholder(): void {
    // No-op stub: the real Obsidian method configures the search input placeholder.
  }
  setInstructions(): void {
    // No-op stub: the real Obsidian method renders the instruction hints.
  }
}
export class WorkspaceLeaf {}
export class MarkdownView {}
export class MarkdownRenderer {
  static async render(): Promise<void> {
    // No-op stub: the real Obsidian method renders markdown to HTML.
  }
}
export async function loadMermaid(): Promise<{ render: () => string }> {
  return ((globalThis as { __obsidianMockMermaid?: { render: () => string } }).__obsidianMockMermaid ?? {
    render: () => "",
  });
}
export function setIcon(): void {
  // No-op stub: the real Obsidian method renders an icon into a container.
}

export const Platform = {
  isDesktopApp: true,
};

/** Obsidian's bundled pdf.js. Tests pass pdfjs-dist through `createDocumentTools` instead. */
export function loadPdfJs(): Promise<never> {
  return Promise.reject(new Error("loadPdfJs is not available in tests"));
}

type RequestUrlParam = { url: string; method?: string; headers?: Record<string, string>; body?: string; throw?: boolean };
type RequestUrlHandler = (request: RequestUrlParam) => Promise<{ status: number; headers: Record<string, string>; text: string }>;
let requestUrlHandler: RequestUrlHandler | undefined;

/** Test-only: route `requestUrl` to a fake (test/support/fake-gateway.ts). Undefined restores the stub. */
export function setRequestUrlHandler(handler: RequestUrlHandler | undefined): void {
  requestUrlHandler = handler;
}

/**
 * Network stub. Without a handler it rejects (the web tools inject their own
 * fetcher). With one it behaves like Obsidian: `throw: false` returns any
 * status, the default throws on a status of 400 or more.
 */
export async function requestUrl(request: RequestUrlParam): Promise<{
  status: number;
  text: string;
  json: unknown;
  headers: Record<string, string>;
  arrayBuffer?: ArrayBuffer;
}> {
  if (!requestUrlHandler) throw new Error("requestUrl is not available in tests");
  const response = await requestUrlHandler(request);
  if (request.throw !== false && response.status >= 400) throw new Error(`Request failed, status ${response.status}`);
  let json: unknown;
  try {
    json = JSON.parse(response.text);
  } catch {
    json = undefined;
  }
  return { status: response.status, text: response.text, json, headers: response.headers };
}

/** Tiny YAML frontmatter parser: enough for `key: value` and `key: "value"` lines. */
export function parseYaml(input: string): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const line of input.split(/\r?\n/)) {
    // js-yaml (Obsidian's real parser) rejects tab indentation; mirror that so
    // the frontmatter error path is reachable in tests.
    if (line.includes("\t")) throw new Error("found character that cannot start any token");
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line.trim());
    if (!match) continue;
    let value: string = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    data[match[1]] = value;
  }
  return data;
}
