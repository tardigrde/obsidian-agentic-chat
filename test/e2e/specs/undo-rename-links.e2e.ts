import { browser, expect } from "@wdio/globals";
import { afterEach, describe, it } from "mocha";
import { text, tool } from "../../support/fake-gateway";
import { latestInfoText, submitComposer, waitForIdle } from "../support/chat";
import { closeGateway, useGateway } from "../support/wire";

/**
 * `/undo` of a rename gives back every byte, also in the notes whose links
 * Obsidian rewrote. With two notes of one name, Obsidian writes a full path
 * when the file goes back, so the link text must come from the agent's record.
 */

type Files = Record<string, string>;

async function seed(files: Files, links: [source: string, target: string][]): Promise<void> {
  await browser.executeObsidian(async ({ app }, all) => {
    for (const [path, content] of Object.entries(all)) {
      const parts = path.split("/");
      for (let depth = 1; depth < parts.length; depth += 1) {
        const folder = parts.slice(0, depth).join("/");
        if (!app.vault.getAbstractFileByPath(folder)) await app.vault.createFolder(folder);
      }
      await app.vault.create(path, content);
    }
  }, files);
  await browser.waitUntil(
    async () =>
      await browser.executeObsidian(({ app }, pairs) => pairs.every(([source, target]) => (app.metadataCache.resolvedLinks[source]?.[target] ?? 0) > 0), links),
    { timeout: 15_000, timeoutMsg: "the metadata cache never resolved the links" },
  );
}

/** Every file under a folder, as text from disk. */
async function onDisk(root: string): Promise<Files> {
  return await browser.executeObsidian(async ({ app }, dir) => {
    const out: Record<string, string> = {};
    const walk = async (folder: string): Promise<void> => {
      const list = await app.vault.adapter.list(folder);
      for (const path of list.files) out[path] = await app.vault.adapter.read(path);
      for (const sub of list.folders) await walk(sub);
    };
    await walk(dir);
    return out;
  }, root);
}

async function agentTurn(calls: Parameters<typeof useGateway>[0], changed: () => Promise<boolean>): Promise<void> {
  await useGateway([...calls, text("Done.")], { mode: "yolo" });
  await submitComposer("go");
  await browser.waitUntil(changed, { timeout: 20_000, timeoutMsg: "the scripted rename never reached the disk" });
  await waitForIdle(20_000);
}

async function undo(): Promise<string> {
  const replies = () => browser.execute(() => document.querySelectorAll('[data-ac="info"], [data-ac="error"]').length);
  const before = await replies();
  await submitComposer("/undo");
  await browser.waitUntil(async () => (await replies()) > before, { timeout: 15_000, timeoutMsg: "no reply to /undo" });
  return latestInfoText();
}

/** The disk after Obsidian had time for a late link update. */
async function settled(root: string): Promise<Files> {
  await browser.pause(2_500);
  return onDisk(root);
}

describe("undo of a rename restores the linked notes", function () {
  afterEach(async function () {
    await browser.executeObsidian(async ({ app }) => {
      for (const entry of [...app.vault.getRoot().children]) if (entry.name.startsWith("UR-")) await app.vault.delete(entry, true);
    });
    await closeGateway();
  });

  it("restores an edit and a rename when two notes share the name", async function () {
    const dir = "UR-edit";
    await seed(
      { [`${dir}/A.md`]: "body\n", [`${dir}/other/A.md`]: "another\n", [`${dir}/N.md`]: "Plain [[A]], alias [[A|the text]], md [text](A.md).\n\nStatus: old.\n" },
      [[`${dir}/N.md`, `${dir}/A.md`]],
    );
    const start = await onDisk(dir);

    await agentTurn(
      [
        tool("edit", { path: `${dir}/N.md`, edits: [{ oldText: "Status: old.", newText: "Status: new." }] }, { id: "ur-edit" }),
        tool("rename", { path: `${dir}/A.md`, newPath: `${dir}/Bee.md` }, { id: "ur-rename" }),
      ],
      async () => (await onDisk(dir))[`${dir}/N.md`]?.includes("[[Bee]]") === true,
    );

    expect(await undo()).toContain(`back to ${dir}/A.md`);
    expect(await undo()).toContain(`Reverted ${dir}/N.md`);
    expect(await settled(dir)).toEqual(start);
  });

  it("does not rewrite a note that the rename never touched", async function () {
    const dir = "UR-same";
    await seed(
      { [`${dir}/A.md`]: "top\n", [`${dir}/sub/A.md`]: "nested\n", [`${dir}/N.md`]: `[[${dir}/A]] [[${dir}/sub/A]] [[A]]\n`, [`${dir}/sub/M.md`]: "[[A]] [t](A.md)\n" },
      [[`${dir}/N.md`, `${dir}/A.md`], [`${dir}/sub/M.md`, `${dir}/sub/A.md`]],
    );
    const start = await onDisk(dir);

    await agentTurn(
      [tool("rename", { path: `${dir}/A.md`, newPath: `${dir}/Zed.md` }, { id: "ur-same" })],
      async () => (await onDisk(dir))[`${dir}/N.md`]?.includes("Zed") === true,
    );

    await undo();
    expect(await settled(dir)).toEqual(start);
  });

  it("restores a canvas and the moved note's own links when the note moves to another folder", async function () {
    const dir = "UR-move";
    const node = `{"id":"1","type":"file","file":"${dir}/Card.md","x":0,"y":0,"width":200,"height":100}`;
    // In Obsidian's own layout: it rewrites the layout of a canvas that another program made.
    const canvas = `{\n\t"nodes":[\n\t\t${node}\n\t],\n\t"edges":[]\n}`;
    await seed(
      { [`${dir}/Card.md`]: "See [b](Side.md) and [[Side]].\n", [`${dir}/Side.md`]: "Back to [c](Card.md).\n", [`${dir}/Board.canvas`]: canvas },
      [[`${dir}/Card.md`, `${dir}/Side.md`], [`${dir}/Side.md`, `${dir}/Card.md`]],
    );
    const start = await onDisk(dir);
    await agentTurn(
      [tool("rename", { path: `${dir}/Card.md`, newPath: `${dir}/deep/Card.md` }, { id: "ur-move" })],
      async () => (await onDisk(dir))[`${dir}/deep/Card.md`] !== undefined,
    );

    // The canvas is the proof that Obsidian rewrote something here.
    expect((await settled(dir))[`${dir}/Board.canvas`]).toContain("deep/Card.md");
    expect(await undo()).not.toContain("Changed since");
    expect(await settled(dir)).toEqual(start);
  });

  it("keeps the text that the user typed in a linked note after the rename, and says so", async function () {
    const dir = "UR-typed";
    await seed(
      { [`${dir}/Plan.md`]: "body\n", [`${dir}/Mine.md`]: "See [[Plan]].\n", [`${dir}/Other.md`]: "Also [[Plan]].\n" },
      [[`${dir}/Mine.md`, `${dir}/Plan.md`], [`${dir}/Other.md`, `${dir}/Plan.md`]],
    );
    await agentTurn(
      [tool("rename", { path: `${dir}/Plan.md`, newPath: `${dir}/Roadmap.md` }, { id: "ur-typed" })],
      async () => (await onDisk(dir))[`${dir}/Other.md`]?.includes("[[Roadmap]]") === true,
    );
    await browser.executeObsidian(async ({ app, obsidian }, path) => {
      const note = app.vault.getAbstractFileByPath(path);
      if (note instanceof obsidian.TFile) await app.vault.process(note, (body) => `${body}My own line.\n`);
    }, `${dir}/Mine.md`);

    expect(await undo()).toContain(`${dir}/Mine.md`);
    expect(await settled(dir)).toEqual({
      [`${dir}/Plan.md`]: "body\n",
      [`${dir}/Mine.md`]: "See [[Plan]].\nMy own line.\n",
      [`${dir}/Other.md`]: "Also [[Plan]].\n",
    });
  });
});
