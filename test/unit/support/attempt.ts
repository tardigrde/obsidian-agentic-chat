/**
 * Run a call and keep a throw or a rejection as data. A known-bug row uses it so
 * the row fails on the effect it names ("expected 'disk full' to be undefined"),
 * not on an exception that skips every assertion.
 */
export function attempt<T>(run: () => T): { value?: T; error?: string } {
  try {
    return { value: run() };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export async function attemptAsync<T>(run: () => Promise<T>): Promise<{ value?: T; error?: string }> {
  try {
    return { value: await run() };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
