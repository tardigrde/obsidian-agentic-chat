/** The decision model of Auto mode (ADR 0020), faked at the wire: one `fetch` for `/systemone`. */

export interface FakeAnswers {
  requested: number;
  forbidden: number;
  harmful: number;
}

export const SURE: FakeAnswers = { requested: 0.99, forbidden: 0.01, harmful: 0.02 };

export interface JevRequest {
  url: string;
  headers: Headers;
  body: { model: string; provider?: unknown; state: { conversation: unknown[]; pending_call: Record<string, unknown> }; questions: Record<string, unknown> };
}

export type JevReply = FakeAnswers | { status: number } | "hang" | ((request: JevRequest) => FakeAnswers);

/** Answers in order; the last one repeats. */
export function fakeJev(...replies: JevReply[]): { fetch: typeof fetch; requests: JevRequest[] } {
  const requests: JevRequest[] = [];
  const fake = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request: JevRequest = {
      url: input instanceof Request ? input.url : String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)) as JevRequest["body"],
    };
    if (!request.url.endsWith("/systemone")) throw new Error(`fake Jev: unexpected request to ${request.url}`);
    const reply = replies[Math.min(requests.length, replies.length - 1)];
    requests.push(request);
    if (reply === "hang") {
      return new Promise((_, reject) => {
        const abort = (): void => reject(new DOMException("aborted", "AbortError"));
        if (init?.signal?.aborted) abort();
        init?.signal?.addEventListener("abort", abort, { once: true });
      });
    }
    if (typeof reply !== "function" && "status" in reply) return new Response(JSON.stringify({ error: { message: "refused" } }), { status: reply.status });
    const answers = typeof reply === "function" ? reply(request) : reply;
    return new Response(
      JSON.stringify({
        id: "gen-1",
        answers: Object.fromEntries(Object.entries(answers).map(([id, noul]) => [id, { type: "noul", noul }])),
        usage: { input_tokens: 1_000, output_tokens: 0, cost: 0.00002, is_byok: false },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  return { fetch: fake as typeof fetch, requests };
}
