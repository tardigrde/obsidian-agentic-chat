import { browser, expect } from "@wdio/globals";
import { afterEach, before, describe, it } from "mocha";
import { openChat } from "../support/chat";
import { expectUserSees, visibility } from "../support/visible";

/**
 * `expectUserSees` replaces the PR screenshot as UI proof, so it must fail when
 * a user cannot see the element: hidden, covered, or missing (R1: a gate with a
 * negative test).
 */

const COMPOSER = '[data-ac="composer-input"]';

describe("expectUserSees", () => {
  before(async () => {
    await openChat();
  });

  afterEach(async () => {
    await browser.execute((sel) => {
      document.querySelector<HTMLElement>(sel)?.style.removeProperty("visibility");
      document.getElementById("e2e-cover")?.remove();
    }, COMPOSER);
  });

  it("passes for the visible chat composer", async () => {
    await expectUserSees(COMPOSER);
  });

  it("fails for a hidden element", async () => {
    await browser.execute((sel) => {
      document.querySelector<HTMLElement>(sel)?.style.setProperty("visibility", "hidden");
    }, COMPOSER);
    await expect(expectUserSees(COMPOSER, { timeout: 500 })).rejects.toThrow(/a user cannot see/);
  });

  it("fails for an element under another one, and names what covers it", async () => {
    await browser.execute(() => {
      const cover = document.createElement("div");
      cover.id = "e2e-cover";
      cover.className = "e2e-cover";
      Object.assign(cover.style, { position: "fixed", inset: "0", zIndex: "99999", background: "transparent" });
      document.body.append(cover);
    });
    const seen = await visibility(COMPOSER);
    expect(seen.onTop).toBe(false);
    expect(seen.coveredBy).toContain("e2e-cover");
    await expect(expectUserSees(COMPOSER, { timeout: 500 })).rejects.toThrow(/a user cannot see/);
  });

  it("fails for a missing element", async () => {
    await expect(expectUserSees('[data-ac="no-such-thing"]', { timeout: 500 })).rejects.toThrow(/a user cannot see/);
  });
});
