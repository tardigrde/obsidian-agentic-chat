import { describe, expect, it } from "vitest";
import {
  type AcContext,
  type AcQuery,
  detectQuery,
  FOLDER_PREFIX,
  resolve,
  suggest,
} from "../../../src/ui/autocomplete";
import { visibleCommands } from "../../../src/ui/commands";

const context = (over: Partial<AcContext> = {}): AcContext => ({
  commands: visibleCommands(),
  skills: [
    { name: "summarize", description: "Summarize the note" },
    { name: "translate", description: "Translate text" },
  ],
  files: [
    { path: "Daily/2026-06-14.md", type: "file" },
    { path: "Projects", type: "folder" },
    { path: "Projects/roadmap.md", type: "file" },
  ],
  ...over,
});

describe("detectQuery", () => {
  it("detects a command token at the start", () => {
    expect(detectQuery("/sk", 3)).toEqual({ kind: "command", range: [0, 3], query: "sk" });
  });
  it("detects an empty command on a lone slash", () => {
    expect(detectQuery("/", 1)).toEqual({ kind: "command", range: [0, 1], query: "" });
  });
  it("stops treating it as a command once a space is typed", () => {
    expect(detectQuery("/new ", 5)).toBeNull();
  });
  it("detects a skill argument after /skill", () => {
    expect(detectQuery("/skill sum", 10)).toEqual({ kind: "skill", range: [7, 10], query: "sum" });
  });
  it("detects an empty skill arg right after the space", () => {
    expect(detectQuery("/skill ", 7)).toEqual({ kind: "skill", range: [7, 7], query: "" });
  });
  it("does not open the skill menu for /template, which is not a command", () => {
    expect(detectQuery("/template tr", 12)).toBeNull();
  });
  it("closes skill completion once a second arg begins", () => {
    expect(detectQuery("/skill summarize foo", 20)).toBeNull();
  });
  it("detects a mention at the start of input", () => {
    expect(detectQuery("@Dai", 4)).toEqual({ kind: "mention", range: [0, 4], query: "Dai" });
  });
  it("detects a mention after whitespace mid-message", () => {
    expect(detectQuery("see @road", 9)).toEqual({ kind: "mention", range: [4, 9], query: "road" });
  });
  it("does not treat an @ inside a word as a mention", () => {
    expect(detectQuery("email@x", 7)).toBeNull();
  });
  it("keeps the mention open across spaces for multi-word paths", () => {
    expect(detectQuery("@200 Resources", 14)).toEqual({
      kind: "mention",
      range: [0, 14],
      query: "200 Resources",
    });
  });
  it("closes the mention at a line break", () => {
    expect(detectQuery("@Daily\nnext", 11)).toBeNull();
  });
  it("stops treating @ as a mention once the token runs into ordinary prose", () => {
    // Many spaces (prose after an early @) should fall back to plain text.
    const prose = "@hey there how are you doing today";
    expect(detectQuery(prose, prose.length)).toBeNull();
    // An overly long single token is also not a plausible path.
    const long = `@${"x".repeat(60)}`;
    expect(detectQuery(long, long.length)).toBeNull();
  });
  it("uses the caret, ignoring text to its right", () => {
    expect(detectQuery("/sk extra", 3)).toEqual({ kind: "command", range: [0, 3], query: "sk" });
  });
  it("returns null for plain text", () => {
    expect(detectQuery("hello world", 11)).toBeNull();
  });
});

describe("suggest — commands", () => {
  it("filters commands by name substring", () => {
    const items = suggest({ kind: "command", range: [0, 3], query: "us" }, context());
    expect(items.map((i) => i.value)).toContain("usage");
    expect(items.every((i) => i.value.includes("us") || i.label.includes("us"))).toBe(true);
  });
  it("does not match removed aliases", () => {
    const items = suggest({ kind: "command", range: [0, 4], query: "hist" }, context());
    expect(items.map((i) => i.value)).not.toContain("sessions");
  });
  it("does not suggest removed commands", () => {
    const items = suggest({ kind: "command", range: [0, 1], query: "" }, context());
    const values = items.map((i) => i.value);
    expect(values).not.toContain("config");
    expect(values).not.toContain("project");
  });
  it("lists all commands for an empty query in registry order", () => {
    const items = suggest({ kind: "command", range: [0, 1], query: "" }, context());
    expect(items[0].value).toBe("new");
    expect(items.map((i) => i.value)).not.toContain("template"); // not a registered command
  });
  it("ranks earlier matches first", () => {
    const items = suggest({ kind: "command", range: [0, 2], query: "s" }, context());
    const order = items.map((i) => i.value);
    // "sessions"/"skill" start with s (score 0); "usage" has s at index 2;
    // the "translate" skill has s at index 4, so it sorts last.
    expect(order.indexOf("sessions")).toBeLessThan(order.indexOf("usage"));
    expect(order.indexOf("usage")).toBeLessThan(order.indexOf("translate"));
  });

  it("offers skills as first-class slash commands", () => {
    const items = suggest({ kind: "command", range: [0, 5], query: "summ" }, context());
    const skill = items.find((i) => i.value === "summarize");
    expect(skill).toMatchObject({ kind: "command", label: "/summarize", icon: "sparkles" });
  });

  it("omits a skill that collides with a built-in command name (the command wins)", () => {
    const items = suggest(
      { kind: "command", range: [0, 7], query: "doctor" },
      context({ skills: [{ name: "doctor", description: "a shadowing skill" }] }),
    );
    const matches = items.filter((i) => i.value === "doctor");
    expect(matches).toHaveLength(1);
    expect(matches[0].icon).toBe("terminal"); // the built-in command, not the skill
  });
});

describe("suggest — skills", () => {
  it("filters skills by name", () => {
    const items = suggest({ kind: "skill", range: [7, 10], query: "sum" }, context());
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "skill", label: "summarize", value: "summarize" });
  });
  it("returns all skills for an empty query", () => {
    const items = suggest({ kind: "skill", range: [7, 7], query: "" }, context());
    expect(items.map((i) => i.value)).toEqual(["summarize", "translate"]);
  });
});

describe("suggest — mentions", () => {
  it("matches files by basename and folders by path", () => {
    const items = suggest({ kind: "mention", range: [0, 5], query: "road" }, context());
    expect(items.map((i) => i.value)).toEqual(["Projects/roadmap.md"]);
  });
  it("encodes folders with the folder prefix", () => {
    const items = suggest({ kind: "mention", range: [0, 5], query: "Projects" }, context());
    const folder = items.find((i) => i.label === "Projects");
    expect(folder?.value).toBe(`${FOLDER_PREFIX}Projects`);
    expect(folder?.icon).toBe("folder");
  });
  it("excludes non-matches", () => {
    const items = suggest({ kind: "mention", range: [0, 3], query: "zzz" }, context());
    expect(items).toHaveLength(0);
  });
  it("matches a multi-word folder path with spaces", () => {
    const items = suggest(
      { kind: "mention", range: [0, 14], query: "200 Resources" },
      context({ files: [{ path: "200 Resources", type: "folder" }] }),
    );
    expect(items.map((i) => i.value)).toEqual([`${FOLDER_PREFIX}200 Resources`]);
  });
  it("preserves heading suffixes on file mention suggestions", () => {
    const items = suggest({ kind: "mention", range: [0, 13], query: "road#Next" }, context());
    expect(items.map((i) => i.value)).toEqual(["Projects/roadmap.md#Next"]);
    expect(items[0]).toMatchObject({ label: "roadmap.md#Next", detail: "Projects/roadmap.md#Next" });
  });
  it("splits a mention that has both a heading and a block reference at the first delimiter", () => {
    const items = suggest({ kind: "mention", range: [0, 14], query: "road#Next^abc" }, context());
    expect(items.map((i) => i.value)).toEqual(["Projects/roadmap.md#Next^abc"]);
  });
  it("preserves block suffixes on file mention suggestions without offering folders", () => {
    const items = suggest(
      { kind: "mention", range: [0, 14], query: "Projects^abc" },
      context({
        files: [
          { path: "Projects", type: "folder" },
          { path: "Projects.md", type: "file" },
        ],
      }),
    );
    expect(items.map((i) => i.value)).toEqual(["Projects.md^abc"]);
  });
});

describe("resolve", () => {
  const q = (over: Partial<AcQuery>): AcQuery => ({ kind: "command", range: [0, 0], query: "", ...over });

  it("fills a command with a trailing space", () => {
    const out = resolve("/sk", q({ kind: "command", range: [0, 3] }), {
      kind: "command",
      label: "/skill",
      detail: "",
      icon: "terminal",
      value: "skill",
    });
    expect(out).toEqual({ text: "/skill ", caret: 7 });
  });
  it("fills a skill name into the /skill argument", () => {
    const out = resolve("/skill sum", q({ kind: "skill", range: [7, 10] }), {
      kind: "skill",
      label: "summarize",
      detail: "",
      icon: "sparkles",
      value: "summarize",
    });
    expect(out).toEqual({ text: "/skill summarize ", caret: 17 });
  });
  it("strips a mention token and returns the attachment entry", () => {
    const out = resolve("see @road", q({ kind: "mention", range: [4, 9] }), {
      kind: "mention",
      label: "roadmap.md",
      detail: "Projects/roadmap.md",
      icon: "file-text",
      value: "Projects/roadmap.md",
    });
    expect(out).toEqual({ text: "see ", caret: 4, attach: "Projects/roadmap.md" });
  });
  it("preserves text after the caret when resolving mid-string", () => {
    const out = resolve("a @x b", { kind: "mention", range: [2, 4], query: "x" }, {
      kind: "mention",
      label: "x.md",
      detail: "x.md",
      icon: "file-text",
      value: "x.md",
    });
    expect(out).toEqual({ text: "a  b", caret: 2, attach: "x.md" });
  });
});

describe("P7 mention fixes", () => {
  const mention = (query: string) => ({ kind: "mention" as const, range: [0, query.length + 1] as [number, number], query });
  it("does not literal-match a part-typed #-name for ordinary prose", () => {
    const items = suggest(mention("n hello there"), context({ files: [{ path: "rg2/n#2.md", type: "file" }] }));
    expect(items.map((item) => item.value)).not.toContain("rg2/n#2.md");
    const notes = suggest(mention("notes quote it"), context({ files: [{ path: "notes#archive.md", type: "file" }, { path: "notes.md", type: "file" }] }));
    expect(notes.map((item) => item.value)).not.toContain("notes#archive.md");
  });
  it("keeps a Greek final-sigma #-name and its block reference", () => {
    const items = suggest(mention("ΟΣ#x.md^a1"), context({ files: [{ path: "ΟΣ#x.md", type: "file" }] }));
    expect(items[0]?.value).toBe("ΟΣ#x.md^a1");
  });
  it("keeps Unicode block ids intact", () => {
    const items = suggest(mention("notes.md^café, done"), context({ files: [{ path: "notes.md", type: "file" }] }));
    expect(items[0]?.value).toBe("notes.md^café");
    expect(items[0]?.rest).toBe(", done");
  });
});

describe("PR746 mention fixes", () => {
  const files = { files: [{ path: "rg2/n#2.md", type: "file" as const }, { path: "rg2/notes.md", type: "file" as const }] };

  const mention = (query: string) => ({ kind: "mention" as const, range: [0, query.length + 1] as [number, number], query });

  it("PR746-N1: a block reference on a plain note keeps the prose out of the subpath", () => {
    const query = mention("rg2/notes.md^a1 quote it");
    const items = suggest(query, context(files));
    expect(items[0]).toMatchObject({ value: "rg2/notes.md^a1", rest: " quote it" });
    const out = resolve("@rg2/notes.md^a1 quote it", query, items[0]);
    expect(out.attach).toBe("rg2/notes.md^a1");
    expect(out.text).toBe(" quote it");
  });

  it("PR746-N5: a part-typed #-named note followed by prose keeps the prose in the composer", () => {
    const query = mention("rg2/n#2 quote it");
    const items = suggest(query, context(files));
    expect(items[0]).toMatchObject({ value: "rg2/n#2.md", rest: " quote it" });
    const out = resolve("@rg2/n#2 quote it", query, items[0]);
    expect(out.attach).toBe("rg2/n#2.md");
    expect(out.text).toBe(" quote it");
  });

  it("PR746-N6: a literal name whose lower case changes length keeps the right suffix", () => {
    const path = "rg2/İ.md";
    const items = suggest(mention("rg2/İ.md#Top"), context({ files: [{ path, type: "file" }] }));
    expect(items[0]).toMatchObject({ value: "rg2/İ.md#Top" });
  });

  it("PR746-N9: a block reference leaves trailing punctuation in the composer", () => {
    const query = mention("rg2/n#2.md^a1,");
    const items = suggest(query, context(files));
    expect(items[0]).toMatchObject({ value: "rg2/n#2.md^a1", rest: "," });
  });
});

describe("mentions of a note whose name has # or ^ (chaos rg2 2026-12-19)", () => {
  const files = { files: [{ path: "rg2/n#2.md", type: "file" as const }, { path: "rg2/notes.md", type: "file" as const }] };
  it("keeps the # that is part of the file name and leaves the prose after it", () => {
    const query = { kind: "mention" as const, range: [0, 47] as [number, number], query: "rg2/n#2.md read it and quote its exact content" };
    const items = suggest(query, context(files));
    expect(items[0]).toMatchObject({ value: "rg2/n#2.md", label: "n#2.md" });
    const out = resolve("@rg2/n#2.md read it and quote its exact content", query, items[0]);
    expect(out.attach).toBe("rg2/n#2.md");
    expect(out.text).toBe(" read it and quote its exact content");
  });
  it("still takes a heading after a file name that has a #", () => {
    const items = suggest({ kind: "mention", range: [0, 15], query: "rg2/n#2.md#Top" }, context(files));
    expect(items[0]).toMatchObject({ value: "rg2/n#2.md#Top" });
  });
});
