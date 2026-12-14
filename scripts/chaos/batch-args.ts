/** The flags `chaos:all` reads itself; the rest go to every run. */
export function splitBatchArgs(argv: string[], all: string[]): { charters: string[]; parallel: number; rest: string[] } {
  const rest = [...argv];
  const take = (flag: string): string | undefined => {
    const at = rest.indexOf(flag);
    return at < 0 ? undefined : rest.splice(at, 2)[1];
  };
  const charters = take("--charters")?.split(",").filter(Boolean) ?? all;
  const parallel = Number(take("--parallel") ?? 3);
  if (!Number.isInteger(parallel) || parallel < 1) throw new Error("--parallel must be a positive integer");
  return { charters, parallel, rest };
}
