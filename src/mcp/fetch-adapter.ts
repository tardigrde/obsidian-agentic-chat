import type { WebFetcher } from "../tools/web-fetch";

export function createFetchFromWebFetcher(fetcher: WebFetcher): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const headers = headersFromFetchInit(init?.headers);
    const body = typeof init?.body === "string" ? init.body : undefined;
    const response = await fetcher(
      {
        url: typeof input === "string" || input instanceof URL ? input.toString() : input.url,
        method: init?.method === "POST" ? "POST" : "GET",
        headers,
        body,
      },
      init?.signal ?? undefined,
    );
    return new Response(response.text, {
      status: response.status || 599,
      headers: response.headers,
    });
  });
}

function headersFromFetchInit(headers: HeadersInit | undefined): Record<string, string> {
  if (!headers) return {};
  if (headers instanceof Headers) {
    const result: Record<string, string> = {};
    headers.forEach((value, key) => {
      result[key] = value;
    });
    return result;
  }
  if (Array.isArray(headers)) return Object.fromEntries(headers.map(([key, value]) => [key, value]));
  return { ...headers };
}
