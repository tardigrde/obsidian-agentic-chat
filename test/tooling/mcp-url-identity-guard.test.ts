import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * R3 guard (MCP URL identity): "which MCP endpoint is this, and did it move"
 * lives in src/mcp/url.ts. Other files call mcpCredentialResourceChanged /
 * mcpPersistedResourceChanged from there. A file that parses, normalizes or
 * compares MCP URLs itself skips the shared rule (A11-M18).
 *
 * The list below is every other source file with one of the inspected URL
 * patterns today, each with a reason it is not MCP endpoint identity. A new
 * one fails: call the owner in src/mcp/url.ts, or add it here with its reason.
 */
const OWNER = "src/mcp/url.ts";

const ALLOWED: Record<string, { rules: string[]; why: string }> = {
  "src/llm/capability-store.ts": { rules: ["compares the root path"], why: "model gateway path handling, not MCP endpoint identity" },
  "src/llm/model-urls.ts": { rules: ["compares the root path"], why: "model gateway API path handling, not MCP endpoint identity" },
  "src/mcp/fetcher.ts": {
    rules: ["canonicalizes a host", "builds an identity from the protocol"],
    why: "proxy transport request line and host bypass matching, not MCP endpoint identity",
  },
  "src/tools/web-allowlist.ts": { rules: ["canonicalizes a host"], why: "web fetch host allowlist matching, not MCP endpoint identity" },
  "src/network/proxy.ts": { rules: ["clears a URL fragment"], why: "proxy URL parsing, not an MCP server move check" },
  "src/retrieval/source-artifacts.ts": { rules: ["clears a URL fragment"], why: "source provenance URL, not an MCP server move check" },
  "src/settings-validation.ts": { rules: ["builds an identity from the protocol"], why: "proxy validation error message only" },
  "src/utils/host-policy.ts": { rules: ["canonicalizes a host"], why: "shared host and transport policy used by src/mcp/url.ts" },
  "src/utils/url.ts": { rules: ["clears a URL fragment"], why: "notice-safe URL display, not identity" },
  "src/mcp/oauth/discovery.ts": { rules: ["clears a URL fragment"], why: "OAuth metadata URLs built from one server URL" },
};

const RULES: Array<{ name: string; pattern: RegExp }> = [
  { name: "clears a URL fragment", pattern: /\.hash\s*=\s*["']{2}/ },
  { name: "rewrites a URL path", pattern: /\.pathname\s*=\s*["']{2}/ },
  { name: "compares the root path", pattern: /\.pathname\s*===\s*["']\/["']/ },
  { name: "compares a trailing slash path", pattern: /\.pathname\.endsWith\(\s*["']\/["']\s*\)/ },
  { name: "normalizes or slices a URL path", pattern: /\.pathname\.(?:replace|replaceAll|slice|substring|trim|toLowerCase|toUpperCase)\s*\(/ },
  { name: "compares a lowercase URL host", pattern: /\.host\s*\.toLowerCase\s*\(/ },
  { name: "canonicalizes a host", pattern: /\bcanonicalHost\s*\(/ },
  { name: "builds an identity from the protocol", pattern: /\$\{[^}]*\.protocol\}\/\// },
  { name: "reads the URL identity state", pattern: /\bmcpCredentialResourceState\s*\(/ },
];

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .split("\n")
    .filter((line) => !/^\s*\/\//.test(line))
    .join("\n");
}

function listTs(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "vendor") return [];
      return listTs(full);
    }
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

export function identityViolations(root = "src"): string[] {
  const found: string[] = [];
  for (const file of listTs(root)) {
    const rel = file.split(path.sep).join("/");
    if (rel === OWNER) continue;
    const code = stripComments(readFileSync(file, "utf8"));
    for (const rule of RULES) {
      if (rule.pattern.test(code)) found.push(`${rel}: ${rule.name}`);
    }
  }
  return found;
}

describe("MCP URL identity guard", () => {
  it("keeps MCP URL identity only in src/mcp/url.ts", () => {
    const found = identityViolations();
    const unexpected = found.filter((entry) => {
      const split = entry.indexOf(": ");
      const file = entry.slice(0, split);
      const rule = entry.slice(split + 2).replace(/^./, (char) => char.toUpperCase());
      return !ALLOWED[file]?.rules.includes(rule.charAt(0).toLowerCase() + rule.slice(1));
    });
    expect(unexpected).toEqual([]);
    for (const [file, { rules }] of Object.entries(ALLOWED)) {
      const actual = found.filter((entry) => entry.startsWith(`${file}: `)).map((entry) => entry.slice(file.length + 2));
      expect(actual.sort(), `${file} exceptions changed; update the list`).toEqual([...rules].sort());
    }
  });

  it("every exception states why it is not MCP endpoint identity", () => {
    for (const [file, { why }] of Object.entries(ALLOWED)) expect(why.length, file).toBeGreaterThan(20);
  });

  it("matches every URL identity pattern in a planted second copy", () => {
    const planted = `
      function moved(previousUrl: string, nextUrl: string): boolean {
        const a = new URL(previousUrl);
        const b = new URL(nextUrl);
        a.hash = "";
        b.hash = "";
        if (a.pathname === "/") a.pathname = "";
        if (b.pathname.endsWith("/")) return true;
        const host = canonicalHost(a.hostname);
        return \`\${a.protocol}//\${host}\${a.pathname}\` !== \`\${b.protocol}//\${host}\${b.pathname}\`;
      }
    `;
    const hits = RULES.filter((rule) => rule.pattern.test(planted)).map((rule) => rule.name);
    expect(hits.length).toBeGreaterThanOrEqual(6);
    const stateCopy = "const s = mcpCredentialResourceState(url);";
    expect(RULES.some((rule) => rule.pattern.test(stateCopy))).toBe(true);
  });

  it("catches the path and host normalization variants planted in source", () => {
    const variants = [
      'const same = (a: URL, b: URL) => a.pathname.replace(/\\/$/, "") === b.pathname.replace(/\\/$/, "");',
      'const root = (u: URL) => u.pathname.slice(-1) === "/";',
      'const host = (a: string) => new URL(a).host.toLowerCase();',
      'const clean = (u: URL) => u.pathname.replace(/\\/+$/, "");',
    ];
    for (const planted of variants) {
      expect(RULES.some((rule) => rule.pattern.test(planted)), planted).toBe(true);
    }
  });
});
