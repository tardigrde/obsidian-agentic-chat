import type { ChildProcess } from "node:child_process";

export interface XServer {
  child: ChildProcess;
  display: number;
}

export function needsHiddenDisplay(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean;
export function displayEnv(env: NodeJS.ProcessEnv, display: number): NodeJS.ProcessEnv;
export function startXvfb(): Promise<XServer>;
export function startXServer(binary: string, args: string[], timeoutMs?: number): Promise<XServer>;
