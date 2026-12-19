import { describe, expect, it } from "vitest";
import { redactText } from "../../../src/privacy/redaction";

describe("M24 JSON-quoted secret assignments", () => {
  it("masks a JSON-quoted password like an unquoted assignment", () => {
    const json = redactText('{"password": "correct horse battery"}', { redactHighEntropy: true, maxLength: 10_000 });
    expect(json).not.toContain("correct horse");
    expect(redactText("password=correct horse", { redactHighEntropy: true, maxLength: 10_000 })).not.toContain("correct");
    const token = redactText('{"token" : "tok-secret-123"}', { redactHighEntropy: true, maxLength: 10_000 });
    expect(token).not.toContain("tok-secret-123");
  });
});
