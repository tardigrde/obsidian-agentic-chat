import { describe, expect, it } from "vitest";
import { detectQuery, suggest } from "../../../src/ui/autocomplete";

/** G1 (vault path identity): the @ menu compares the typed text and the file name byte for byte. */
describe("G1 fixed: the @ menu and NFC/NFD", () => {
  it("A01-M16: an NFC query finds a note stored under an NFD name", () => {
    const nfdPath = "Notes/Café.md".normalize("NFD");
    const nfcQuery = "Café".normalize("NFC");
    const query = detectQuery(`@${nfcQuery}`, 1 + nfcQuery.length);
    expect(query?.kind).toBe("mention");
    const items = suggest(query!, {
      commands: [],
      skills: [],
      files: [{ path: nfdPath, type: "file", name: "Café.md".normalize("NFD") }],
    });
    expect(items).toHaveLength(1);
    expect(items[0].value).toBe(nfdPath);
  });

  it("A01-M16: an NFD query finds a note stored under an NFC name", () => {
    const nfcPath = "Notes/Café.md".normalize("NFC");
    const nfdQuery = "Café".normalize("NFD");
    const query = detectQuery(`@${nfdQuery}`, 1 + nfdQuery.length);
    expect(query?.kind).toBe("mention");
    const items = suggest(query!, {
      commands: [],
      skills: [],
      files: [{ path: nfcPath, type: "file", name: "Café.md".normalize("NFC") }],
    });
    expect(items).toHaveLength(1);
    expect(items[0].value).toBe(nfcPath);
  });

  it("a lowercase query still finds a differently cased note, with NFC and NFD mixed", () => {
    const query = detectQuery("@café", 5);
    expect(query?.kind).toBe("mention");
    const items = suggest(query!, {
      commands: [],
      skills: [],
      files: [{ path: "Notes/Café.md".normalize("NFD"), type: "file", name: "Café.md".normalize("NFD") }],
    });
    expect(items).toHaveLength(1);
  });
});
