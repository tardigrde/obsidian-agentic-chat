/** One tiny request to the plugin's provider before a run: a wrong endpoint or key must not waste a whole run (H5). */
export function preflightRequest(baseUrl: string, model: string): { url: string; body: Record<string, unknown> } {
  const base = baseUrl.replace(/\/$/, "");
  if (base.endsWith("/responses")) return { url: base, body: { model, input: "ping", max_output_tokens: 16 } };
  return { url: `${base}/chat/completions`, body: { model, messages: [{ role: "user", content: "ping" }], max_tokens: 16 } };
}

export async function preflightProvider(
  baseUrl: string,
  model: string,
  apiKey: string,
  send: typeof fetch = fetch,
  pauseMs = 5_000,
): Promise<void> {
  const { url, body } = preflightRequest(baseUrl, model);
  const host = new URL(url).host;
  let problem = "";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const reply = await send(url, {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      });
      if (reply.ok) return;
      problem = `HTTP ${reply.status}`;
      if (reply.status < 500 && reply.status !== 429) break;
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
  }
  throw new Error(`the plugin's provider at ${host} does not answer for model ${model}: ${problem}`);
}
