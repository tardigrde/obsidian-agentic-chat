import { describe, expect, it } from "vitest";
import { FakeGateway, fail, onlyWhen, text } from "../support/fake-gateway";

/** The fake gateway is test infrastructure: a wrong answer here makes every scenario lie. */

function ask(gateway: FakeGateway, message: string): { status: number; text: string } {
  return gateway.handle({
    url: "http://127.0.0.1/v1/chat/completions",
    method: "POST",
    body: JSON.stringify({ model: "m", messages: [{ role: "user", content: message }] }),
  });
}
const answer = (response: { text: string }): string => (JSON.parse(response.text) as { choices: Array<{ message: { content: string } }> }).choices[0]?.message.content ?? "";

describe("FakeGateway turn order", () => {
  it("serves plain turns in order, one per request", () => {
    const gateway = new FakeGateway([text("first"), text("second")]);
    expect(answer(ask(gateway, "a"))).toBe("first");
    expect(answer(ask(gateway, "b"))).toBe("second");
    expect(ask(gateway, "c").status).toBe(500);
  });

  it("gives an onlyWhen turn to the matching request, whatever the arrival order", () => {
    const turns = () => [
      onlyWhen((body) => JSON.stringify(body).includes("parent"), text("for the parent")),
      onlyWhen((body) => JSON.stringify(body).includes("child"), text("for the child")),
    ];
    const one = new FakeGateway(turns());
    expect([answer(ask(one, "child asks")), answer(ask(one, "parent asks"))]).toEqual(["for the child", "for the parent"]);
    const two = new FakeGateway(turns());
    expect([answer(ask(two, "parent asks")), answer(ask(two, "child asks"))]).toEqual(["for the parent", "for the child"]);
  });

  it("uses a turn once, and answers 500 when no unused turn matches", () => {
    const gateway = new FakeGateway([onlyWhen((body) => JSON.stringify(body).includes("x"), text("once"))]);
    expect(answer(ask(gateway, "x"))).toBe("once");
    expect(ask(gateway, "x").status).toBe(500);
    expect(ask(new FakeGateway([onlyWhen(() => false, text("never"))]), "x").status).toBe(500);
  });

  it("still answers an error turn with its status", () => {
    expect(ask(new FakeGateway([fail(429, "slow down")]), "x")).toMatchObject({ status: 429, text: "slow down" });
  });
});
