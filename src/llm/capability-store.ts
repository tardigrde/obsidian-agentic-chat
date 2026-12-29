import type { DataAdapter } from "obsidian";
import { NO_API_KEY_PLACEHOLDER } from "../constants";
import type { WebFetcher } from "../tools/web-fetch";
import { withTimeout } from "../utils/async";
import { fnv1a32 } from "../utils/hash";
import { isRecord } from "../utils/records";
import { splitUrlUserinfo, trimTrailingChar } from "../utils/url";
import {
  mergeCapabilities,
  parseLiteLLMModelGroup,
  parseLlamaCppProps,
  parseLMStudioModels,
  parseModelList,
  parseOllamaShow,
  type CapabilityAnswer,
  type CapabilitySource,
  type ModelCapabilities,
} from "./capabilities";

/**
 * What the user's own gateway says about a model, probed in the background
 * and cached per profile, base URL and model ID. A read never waits: it returns what
 * is cached (or nothing) and starts a probe when the entry is missing or old.
 * Probes run when the model or base URL changes, or an entry expires; never
 * once per turn.
 */

export type ProbedProvider = "openai-compatible" | "ollama";

export interface CapabilityProbeEnv {
  /** The fetcher for the user's gateway (the proxy when one is set). */
  fetcher: () => WebFetcher;
  /** The key of the profile that asks: two profiles can share one gateway. */
  apiKey: (provider: ProbedProvider, baseUrl: string, profileId?: string) => string | undefined;
  /** The configured proxy, so a changed proxy invalidates cached answers. */
  proxyUrl?: () => string;
  adapter?: DataAdapter;
  /** Cache file path inside the plugin folder. */
  path?: string;
}

interface Entry {
  fetchedAt: number;
  /** A source answered. A miss expires sooner than a hit. */
  found: boolean;
  capabilities: ModelCapabilities;
  /** Fingerprint of the API key and proxy this answer was probed with. */
  env?: number;
}

interface SavedModelList {
  fetchedAt: number;
  env: number;
  ids: string[];
}

interface CacheFile {
  version: number;
  entries: Record<string, Entry>;
  modelLists?: Record<string, SavedModelList>;
}

/** Bumped when {@link ModelCapabilities} changes shape or the meaning of an answer (3: an on/off list now sets canDisable; 4: v3 answers kept the pre-#612 LM Studio/llama.cpp meanings); an older file is ignored. */
const CACHE_VERSION = 4;
export const HIT_TTL_MS = 24 * 60 * 60 * 1000;
export const MISS_TTL_MS = 60 * 60 * 1000;
export const PROBE_TIMEOUT_MS = 3000;

// Owner: the plugin instance (main.ts configures it once per load; a reload
// re-evaluates the bundle). Shared on purpose by every tab and runtime of that
// instance: what a gateway supports is a fact about the gateway, keyed by
// provider, base URL and model, so tabs on other gateways or models never see
// each other's entries. Each view removes its repaint listener on close.
// Isolation proof: test/unit/agent/reasoning-effort.test.ts ("capability store isolation").
let env: CapabilityProbeEnv | null = null;
const entries = new Map<string, Entry>();
const inFlight = new Map<string, Promise<void>>();
/** The last `/models` id list each gateway served, for local model-id validation (S6). */
const gatewayModelLists = new Map<string, { fetchedAt: number; ids: Set<string>; env: number }>();
const listeners = new Set<() => void>();
/** Request fields a provider rejected for a model (memory only). */
const rejected = new Map<string, Set<string>>();
let loaded: Promise<void> | null = null;
/** Bumped whenever a probe lands, so cached level lists know they are stale. */
let generation = 0;

export function capabilitiesGeneration(): number {
  return generation;
}

export function configureCapabilityProbe(next: CapabilityProbeEnv): void {
  env = next;
  // What the last session learned is known now: let cached level lists and the UI catch up.
  loaded = loadFile().then((count) => {
    if (count > 0) changed();
  });
}

function changed(): void {
  generation += 1;
  for (const listener of listeners) listener();
}

/** Repaint hook: called after a probe changes what is known. */
export function onCapabilitiesChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The cached answer for a model; starts a background probe when it is missing or expired. */
export function gatewayCapabilities(provider: ProbedProvider, baseUrl: string, modelId: string, profileId?: string): ModelCapabilities | undefined {
  if (!modelId.trim()) return undefined;
  const key = cacheKey(provider, baseUrl, modelId, profileId);
  const entry = entryForEnvironment(provider, baseUrl, key, profileId);
  if (!entry || isExpired(entry)) scheduleProbe(provider, baseUrl, modelId, profileId);
  return entry?.capabilities;
}

/** Probe now and wait (tests). */
export async function refreshCapabilities(provider: ProbedProvider, baseUrl: string, modelId: string, profileId?: string): Promise<ModelCapabilities | undefined> {
  await probe(provider, baseUrl, modelId, profileId);
  return entries.get(cacheKey(provider, baseUrl, modelId, profileId))?.capabilities;
}

function isExpired(entry: Entry): boolean {
  return Date.now() - entry.fetchedAt > (entry.found ? HIT_TTL_MS : MISS_TTL_MS);
}

function cacheKey(provider: string, baseUrl: string, modelId: string, profileId?: string): string {
  return `${listKey(provider, baseUrl, profileId)}|${modelId}`;
}

function listKey(provider: string, baseUrl: string, profileId = provider): string {
  // A starting profile (its id is the provider) keeps the plain key, so an older cache file still counts.
  const asker = profileId === provider ? provider : `${provider}#${profileId}`;
  // Never persist URL credentials in the capability cache key.
  return `${asker}|${trimTrailingChar(splitUrlUserinfo(baseUrl).url, "/")}`;
}

/**
 * Whether the locally cached gateway model list includes `modelId`; undefined
 * when no list is cached (or it is stale), so callers cannot reject an id the
 * gateway may still serve.
 */
export function gatewayModelListed(provider: ProbedProvider, baseUrl: string, modelId: string, profileId?: string): boolean | undefined {
  if (provider === "ollama") return undefined;
  const entry = gatewayModelLists.get(listKey(provider, baseUrl, profileId));
  if (!entry || entry.env !== environmentHash(provider, baseUrl, profileId)) return undefined;
  if (Date.now() - entry.fetchedAt > HIT_TTL_MS) return undefined;
  return entry.ids.has(modelId);
}

function modelIdsFromList(payload: unknown): string[] | undefined {
  if (!isRecord(payload)) return undefined;
  let rows: unknown[];
  if (Array.isArray(payload.data)) rows = payload.data;
  else if (Array.isArray(payload.models)) rows = payload.models;
  else return undefined;
  const ids: string[] = [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    if (typeof row.id === "string") {
      ids.push(row.id);
    } else if (typeof row.key === "string") {
      ids.push(row.key);
    }
  }
  return ids;
}

function scheduleProbe(provider: ProbedProvider, baseUrl: string, modelId: string, profileId?: string): void {
  if (!env) return;
  void probe(provider, baseUrl, modelId, profileId);
}

/** What a cached answer depends on besides the provider, base URL and model: a fixed key or proxy is a new setup. */
function environmentHash(provider: ProbedProvider, baseUrl: string, profileId?: string): number {
  return fnv1a32(`${env?.apiKey(provider, baseUrl, profileId) ?? ""}\u0000${env?.proxyUrl?.() ?? ""}`);
}

/** The cached entry only when it came from the current key and proxy. */
function entryForEnvironment(provider: ProbedProvider, baseUrl: string, key: string, profileId?: string): Entry | undefined {
  const entry = entries.get(key);
  return entry?.env === environmentHash(provider, baseUrl, profileId) ? entry : undefined;
}

function probe(provider: ProbedProvider, baseUrl: string, modelId: string, profileId?: string): Promise<void> {
  const key = cacheKey(provider, baseUrl, modelId, profileId);
  const envHash = environmentHash(provider, baseUrl, profileId);
  // A probe started before a key change has its own slot, so the new one runs too.
  const flightKey = `${key}|${envHash}`;
  const running = inFlight.get(flightKey);
  if (running) return running;
  const task = (async () => {
    await loaded;
    const fresh = entryForEnvironment(provider, baseUrl, key, profileId);
    if (fresh && !isExpired(fresh)) return;
    const listIds = new Set<string>();
    const recordList = (ids: string[]): void => {
      for (const id of ids) listIds.add(id);
    };
    const answers = env ? await probeSources(env, { provider, baseUrl, modelId, profileId }, recordList) : [];
    // The key or proxy changed while this probe ran: its answer says nothing about the new setup.
    if (envHash !== environmentHash(provider, baseUrl, profileId)) return;
    const fetchedAt = Date.now();
    const merged = mergeCapabilities(answers);
    // An answer with only undefined fields says nothing: judge by what it taught us.
    const found = Object.keys(merged.sources).length > 0 || merged.mandatory === true;
    // A probe that gets nothing (offline, gateway down) keeps the last good
    // answer and asks again after the shorter miss interval.
    const capabilities = found || !fresh?.found ? merged : fresh.capabilities;
    entries.set(key, { fetchedAt, found, capabilities, env: envHash });
    if (listIds.size > 0) {
      gatewayModelLists.set(listKey(provider, baseUrl, profileId), { fetchedAt, ids: listIds, env: envHash });
    }
    await writeFile();
    changed();
  })().finally(() => inFlight.delete(flightKey));
  inFlight.set(flightKey, task);
  return task;
}

type Answer = { source: CapabilitySource; answer: CapabilityAnswer | undefined };

/**
 * Ask every candidate path at once, 3 s each. Every path is on the base URL's
 * own host, so the key never goes anywhere else. The first answer wins per
 * field, in this order.
 */
async function probeSources(
  probeEnv: CapabilityProbeEnv,
  question: { provider: ProbedProvider; baseUrl: string; modelId: string; profileId?: string },
  recordModelList: (ids: string[]) => void,
): Promise<Answer[]> {
  const { provider, baseUrl, modelId, profileId } = question;
  const fetcher = probeEnv.fetcher();
  const key = probeEnv.apiKey(provider, baseUrl, profileId);
  const headers: Record<string, string> = key && key !== NO_API_KEY_PLACEHOLDER ? { Authorization: `Bearer ${key}` } : {};
  const getJson = (url: string, body?: object) => requestJson(fetcher, url, headers, body);
  const base = provider === "ollama" ? trimTrailingSlashes(baseUrl).replace(/\/v1$/i, "") : trimTrailingSlashes(baseUrl);
  if (provider === "ollama") {
    const show = await getJson(joinUrlPath(base, "/api/show"), { model: modelId });
    return [{ source: "Ollama /api/show", answer: parseOllamaShow(show) }];
  }
  const root = serverRoot(base);
  const [group, list, lmStudio, props] = await Promise.all([
    getJson(joinUrlPath(root, `/model_group/info?model_group=${encodeURIComponent(modelId)}`)),
    getJson(joinUrlPath(base, "/models")),
    getJson(joinUrlPath(root, "/api/v1/models")),
    getJson(joinUrlPath(root, "/props")),
  ]);
  const record = (payload: unknown): void => {
    const ids = modelIdsFromList(payload);
    if (ids?.length) recordModelList(ids);
  };
  record(list);
  record(lmStudio);
  return [
    { source: "LiteLLM /model_group/info", answer: parseLiteLLMModelGroup(group, modelId) },
    { source: "gateway /models", answer: parseModelList(list, modelId) },
    { source: "LM Studio /api/v1/models", answer: parseLMStudioModels(lmStudio, modelId) },
    { source: "llama.cpp /props", answer: parseLlamaCppProps(props) },
  ];
}

/** Trim trailing slashes without a backtracking regex (Sonar super-linear on long slash runs). */
export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end -= 1;
  return value.slice(0, end);
}

/**
 * Append a path suffix to a base URL that may carry a query (a pasted
 * endpoint like `…/v1?api-version=…`): the suffix joins the pathname and the
 * query stays last, instead of string concatenation landing after the `?`.
 * A query on the suffix merges after any base query.
 */
export function joinUrlPath(base: string, suffix: string): string {
  const cleanBase = trimTrailingSlashes(base);
  try {
    const url = new URL(cleanBase);
    const qIndex = suffix.indexOf("?");
    const suffixPath = qIndex >= 0 ? suffix.slice(0, qIndex) : suffix;
    const suffixQuery = qIndex >= 0 ? suffix.slice(qIndex + 1) : "";
    url.pathname = `${trimTrailingSlashes(url.pathname)}${suffixPath.startsWith("/") ? suffixPath : `/${suffixPath}`}`;
    if (suffixQuery) url.search = url.search ? `${url.search}&${suffixQuery}` : `?${suffixQuery}`;
    return url.toString();
  } catch {
    return `${cleanBase}${suffix.startsWith("/") ? suffix : `/${suffix}`}`;
  }
}

/** The server root under an OpenAI-style API base: `/v1` and `/api` are stripped from the pathname. */
export function serverRoot(base: string): string {
  try {
    const url = new URL(base);
    const path = trimTrailingSlashes(url.pathname).replace(/\/(v1|api)$/i, "");
    url.pathname = path || "/";
    // Drop the lone root slash only: a slash that ends the query must stay.
    return url.pathname === "/" ? url.toString().replace(/\/(?=\?|#|$)/, "") : url.toString();
  } catch {
    return trimTrailingSlashes(base).replace(/\/(v1|api)$/i, "");
  }
}

async function requestJson(fetcher: WebFetcher, url: string, headers: Record<string, string>, body?: object): Promise<unknown> {
  const controller = new AbortController();
  try {
    const response = await withTimeout(
      fetcher(
        {
          url,
          method: body ? "POST" : "GET",
          headers: body ? { ...headers, "Content-Type": "application/json" } : headers,
          body: body ? JSON.stringify(body) : undefined,
        },
        controller.signal,
      ),
      PROBE_TIMEOUT_MS,
    );
    if (response.status < 200 || response.status >= 300) return undefined;
    return JSON.parse(response.text) as unknown;
  } catch {
    controller.abort();
    return undefined;
  }
}

/**
 * The rejected-field token for a Responses gateway that refused the
 * `reasoning` payload field (#587). One name for the retry drop
 * (`stream-runtime`), the menu (`thinkingChoices`), and the built model
 * (`buildModel`), so the three can never disagree.
 */
export const RESPONSES_REASONING_TOKEN = "reasoning";

/**
 * Remember that the provider rejected a request field for this model on one
 * API format; later requests on that format leave it out. The probe cache key
 * above stays format-free (capabilities do not depend on the format); the
 * rejected-field key adds the API, so a rejection under Chat Completions never
 * changes the Responses model for the same gateway and model (#587). Returns
 * true only the first time a field is recorded, so callers can notice once.
 */
export function markRejectedField(
  provider: string,
  baseUrl: string,
  modelId: string,
  api: string,
  field: string,
  profileId?: string,
): boolean {
  const key = rejectedKey(provider, baseUrl, modelId, api, profileId);
  const fields = rejected.get(key) ?? new Set<string>();
  if (fields.has(field)) return false;
  fields.add(field);
  rejected.set(key, fields);
  // A rejection changes what the model offers (a Responses model built after
  // it stops offering thinking levels): bump the generation so cached level
  // lists and the UI catch up, as after a probe lands.
  changed();
  return true;
}

export function rejectedFields(
  provider: string,
  baseUrl: string,
  modelId: string,
  api: string,
  profileId?: string,
): ReadonlySet<string> {
  return rejected.get(rejectedKey(provider, baseUrl, modelId, api, profileId)) ?? new Set();
}

/** The request fields a built model's server refused before. */
export function rejectedFieldsOf(model: { provider: string; baseUrl: string; id: string; api: string; profileId?: string }): ReadonlySet<string> {
  return rejectedFields(model.provider, model.baseUrl, model.id, model.api, model.profileId);
}

function rejectedKey(provider: string, baseUrl: string, modelId: string, api: string, profileId?: string): string {
  return `${cacheKey(provider, baseUrl, modelId, profileId)}|${api}`;
}

/** Load the saved answers; returns how many were added. */
async function loadFile(): Promise<number> {
  const adapter = env?.adapter;
  const path = env?.path;
  if (!adapter || !path) return 0;
  let count = 0;
  try {
    if (!(await adapter.exists(path))) return 0;
    const parsed: unknown = JSON.parse(await adapter.read(path));
    if (!isRecord(parsed) || parsed.version !== CACHE_VERSION || !isRecord(parsed.entries)) return 0;
    for (const [key, entry] of Object.entries(parsed.entries)) {
      if (isEntry(entry) && !entries.has(key)) {
        entries.set(key, entry);
        count += 1;
      }
    }
    for (const [key, list] of Object.entries(isRecord(parsed.modelLists) ? parsed.modelLists : {})) {
      if (isSavedModelList(list) && !gatewayModelLists.has(key)) {
        gatewayModelLists.set(key, { fetchedAt: list.fetchedAt, env: list.env, ids: new Set(list.ids) });
        count += 1;
      }
    }
  } catch {
    // A missing or broken file is a cold cache.
  }
  return count;
}

function isEntry(value: unknown): value is Entry {
  return (
    isRecord(value) &&
    typeof value.fetchedAt === "number" &&
    typeof value.found === "boolean" &&
    isRecord(value.capabilities) &&
    typeof value.capabilities.reasoning === "string" &&
    isRecord(value.capabilities.sources)
  );
}

function isSavedModelList(value: unknown): value is SavedModelList {
  return (
    isRecord(value) &&
    typeof value.fetchedAt === "number" &&
    typeof value.env === "number" &&
    Array.isArray(value.ids) &&
    value.ids.every((id) => typeof id === "string")
  );
}

/**
 * Writes run one after another, so an older snapshot never lands after a newer one.
 * Owner: this module, like the maps above (one per plugin realm). Reset by the test reset below.
 */
let writeQueue: Promise<void> = Promise.resolve();

function writeFile(): Promise<void> {
  writeQueue = writeQueue.then(writeFileNow);
  return writeQueue;
}

async function writeFileNow(): Promise<void> {
  const adapter = env?.adapter;
  const path = env?.path;
  if (!adapter || !path) return;
  // Only answers go to disk: a miss (a half-typed base URL, a server that
  // was down) is retried within the hour anyway and would only pile up.
  const saved = [...entries].filter(([, entry]) => entry.found || Object.keys(entry.capabilities.sources).length > 0);
  const lists = [...gatewayModelLists].map(([key, list]): [string, SavedModelList] => [key, { fetchedAt: list.fetchedAt, env: list.env, ids: [...list.ids] }]);
  const file: CacheFile = { version: CACHE_VERSION, entries: Object.fromEntries(saved), modelLists: Object.fromEntries(lists) };
  try {
    await adapter.write(path, JSON.stringify(file));
  } catch {
    // The cache is an optimization; the next start probes again.
  }
}

/** Tests only: forget everything. */
export function resetCapabilityStoreForTests(): void {
  env = null;
  loaded = null;
  entries.clear();
  gatewayModelLists.clear();
  writeQueue = Promise.resolve();
  inFlight.clear();
  listeners.clear();
  rejected.clear();
}
