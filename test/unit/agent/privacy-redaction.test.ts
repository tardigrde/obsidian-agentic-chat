import { describe, expect, it } from "vitest";
import { redactJsonl, redactText, redactValue } from "../../../src/privacy/redaction";

// Build the key-shaped fixture from parts: this tracked file must not hold a literal.
const KEY_SHAPED = ["sk", "live", "secret", "value"].join("-");

describe("privacy redaction", () => {
  it("redacts common secret forms in text previews", () => {
    const redacted = redactText(`api_key=hidden Bearer supersecrettoken ${KEY_SHAPED}`, {
      redactHighEntropy: true,
    });

    expect(redacted).toContain("api_key=[redacted]");
    expect(redacted).toContain("Bearer [redacted]");
    expect(redacted).not.toContain("hidden");
    expect(redacted).not.toContain("supersecrettoken");
    expect(redacted).not.toContain(KEY_SHAPED);
  });

  it("redacts quoted assignment secrets before truncating previews", () => {
    const redacted = redactText(`api_key="quoted secret" password: 'abc def' access_token="tok-123"`, {
      redactHighEntropy: true,
    });

    expect(redacted).toContain("api_key=[redacted]");
    expect(redacted).toContain("password=[redacted]");
    expect(redacted).toContain("access_token=[redacted]");
    expect(redacted).not.toContain("quoted secret");
    expect(redacted).not.toContain("abc def");
    expect(redacted).not.toContain("tok-123");
  });

  it("redacts structured secret keys and summarizes content payloads", () => {
    expect(
      redactValue(
        {
          authorization: "Bearer secret-token",
          nested: { refreshToken: "refresh-secret" },
          content: [{ type: "text", text: "full transcript should not appear" }],
          safe: "hello",
        },
        { summarizeContent: true },
      ),
    ).toEqual({
      authorization: "[redacted]",
      nested: { refreshToken: "[redacted]" },
      content: "[content array 1 items]",
      safe: "hello",
    });
  });

  it("redacts session JSONL without leaking transcript text", () => {
    const raw = `${JSON.stringify({
      type: "message",
      message: {
        role: "user",
        content: [{ type: "text", text: "private prompt api_key=hidden" }],
      },
      result: { token: "result-secret" },
    })}\nnot-json Bearer supersecrettoken\n`;

    const redacted = redactJsonl(raw, { summarizeContent: true, redactHighEntropy: true });

    expect(redacted).toContain("[content array 1 items]");
    expect(redacted).toContain("Bearer [redacted]");
    expect(redacted).not.toContain("private prompt");
    expect(redacted).not.toContain("hidden");
    expect(redacted).not.toContain("result-secret");
    expect(redacted).not.toContain("supersecrettoken");
  });

});

describe("high-entropy redaction keeps URLs readable (U4 #16)", () => {
  it("keeps a long article URL whole, still redacts an opaque token in it and a base64 secret outside it", () => {
    const url = "https://www.sciencedirect.com/science/article/pii/S0123456789012345678";
    const text = `see ${url} and https://api.example.com/v1?key=abcdef0123456789abcdef0123456789XYZ and secret blob QWxhZGRpbjpvcGVuIHNlc2FtZQ/abc123abc123abc123==`;
    const redacted = redactText(text, { redactHighEntropy: true, maxLength: 10_000 });
    expect(redacted).toContain(url);
    expect(redacted).not.toContain("abcdef0123456789abcdef0123456789XYZ");
    expect(redacted).not.toContain("QWxhZGRpbjpvcGVuIHNlc2FtZQ");
  });
});
