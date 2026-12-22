export interface NestedArgs {
  screen: string;
  title: string;
  display: number | undefined;
  hidden: boolean;
  command: string[];
  help: boolean;
}

export function displaySocket(displayNumber: number): string;
export function parseArgs(argv: string[]): NestedArgs;
export function normalizeDisplay(value: string): number;
