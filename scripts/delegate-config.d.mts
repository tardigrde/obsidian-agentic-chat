export type DelegateRule = { action: string; resource: string; effect: "allow" | "deny" | "ask" };
export type WorkScope = "product" | "tooling";
export function delegatePermissions(options: { mode: "review" | "work"; main: string; dir?: string; edit: string; scope?: WorkScope }): DelegateRule[];
export function protectedPaths(scope?: WorkScope): string[];
export function wildcardMatch(pattern: string, value: string): boolean;
export function decide(rules: DelegateRule[], action: string, ...resources: string[]): "allow" | "deny" | "ask";
export function agentEnv(input: { home: string; pathEnv: string; port: string | number; token: string; permissions: unknown }): Record<string, string>;
export function gitGuardEnv(): Record<string, string>;
export function sandboxArgs(
  options: { main: string; dir: string; home: string; nodeDir: string; toolDirs?: string[]; nodeModules: string; proxySocket?: string; modelsFile?: string; protect?: string[]; env?: Record<string, string> },
  command: string[],
): string[];
export const SANDBOX_SOCKET: string;
export const SANDBOX_MODELS: string;
export const SANDBOX_PORT: number;
export const SANDBOX_PROBES: { name: string; command: string; host: string }[];
export const SANDBOX_CONTROLS: { name: string; command: string }[];
