import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Guards the release decisions from #289. The default "angular" preset ignores
// `feat!:` headers. Both the analyzer and the notes must use the same preset
// that release.yml installs. From 1.0.0 a breaking change bumps major, so the
// old 0.x rule (breaking -> minor) must stay removed.

type PluginEntry = string | [string, Record<string, unknown>];

const releaseConfig = (
  JSON.parse(readFileSync("package.json", "utf8")) as { release: { plugins: PluginEntry[] } }
).release;
/** Workflow text without `#` comments, so a condition in a comment cannot satisfy a check. */
function workflowCode(file: string): string {
  return readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.replace(/(^|\s)#.*$/, ""))
    .join("\n");
}

const releaseYml = workflowCode(".github/workflows/release.yml");
const ciYml = workflowCode(".github/workflows/ci.yml");

function pluginOptions(name: string): Record<string, unknown> {
  const entry = releaseConfig.plugins.find((p) => (Array.isArray(p) ? p[0] : p) === name);
  expect(entry, `${name} is configured`).toBeDefined();
  return Array.isArray(entry) ? entry[1] : {};
}

describe("release config", () => {
  it("parses `!` breaking headers with the conventionalcommits preset", () => {
    expect(pluginOptions("@semantic-release/commit-analyzer").preset).toBe("conventionalcommits");
    expect(pluginOptions("@semantic-release/release-notes-generator").preset).toBe("conventionalcommits");
  });

  it("has no breaking-to-minor rule, so a breaking change bumps major", () => {
    const rules = (pluginOptions("@semantic-release/commit-analyzer").releaseRules ?? []) as Array<{
      breaking?: boolean;
      release?: string;
    }>;
    expect(rules).not.toContainEqual({ breaking: true, release: "minor" });
  });

  it("installs the preset package in the release job", () => {
    expect(releaseYml).toMatch(/--package conventional-changelog-conventionalcommits@\d+\.\d+\.\d+/);
  });

  it("keeps the RC prerelease opt-in and the stable release conditional on it", () => {
    expect(releaseYml).toContain("prerelease_version:");
    expect(releaseYml).toContain("if: inputs.prerelease_version == ''");
    expect(releaseYml).toContain("if: inputs.prerelease_version != ''");
    expect(releaseYml).toContain('node scripts/version-bump.mjs "$PRERELEASE_VERSION"');
    // The stamp must land before the build, whose release check needs the new versions.json entry.
    expect(releaseYml.indexOf("node scripts/version-bump.mjs")).toBeLessThan(
      releaseYml.indexOf("run: npm run build"),
    );
    expect(releaseYml).toContain('gh release create "$PRERELEASE_VERSION"');
    expect(releaseYml).toContain("--prerelease");
  });

  it("is started by hand and releases only a main commit that passed CI", () => {
    expect(releaseYml).toMatch(/^on:\s*\n\s*workflow_dispatch:/m);
    expect(releaseYml).not.toMatch(/^\s*(push|workflow_run|pull_request\w*):/m);
    expect(releaseYml).toContain("if: github.ref == 'refs/heads/main'");
    expect(releaseYml).toContain("ref: ${{ github.sha }}");
    // Renaming the CI workflow file or name would make the gate fail closed.
    expect(ciYml).toMatch(/^name: CI$/m);
    expect(releaseYml).toContain("actions/workflows/ci.yml/runs?head_sha=${GITHUB_SHA}&event=push&branch=main");
    expect(releaseYml).toContain('"$conclusion" != "success"');
  });
});
