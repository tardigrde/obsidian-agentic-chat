import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { E2EStreamOptions } from "./e2e-stream";

export type {
  E2EStreamOptions,
  E2EStreamTarget,
  E2EStreamTurn,
} from "./e2e-stream";

export function createWindowE2EStreamFn(_options: E2EStreamOptions): StreamFn | undefined {
  return undefined;
}

export function e2eAgentWiring(_options: E2EStreamOptions): { streamFn: StreamFn | undefined; loopGuardDisabled: boolean } {
  return { streamFn: undefined, loopGuardDisabled: false };
}

export function installE2ECodemodeProbe(_options: { enabled: boolean }): void {}
