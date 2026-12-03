/**
 * Run a lane's steps in order and stop at the first failure (verify.mjs).
 *
 * A step marked `concurrent` starts in the background with its output held
 * (`quiet`) and the next steps go on. It is joined before the next step marked
 * `join`, and at the end. The lane fails when any step fails; a sequential
 * failure stops the running concurrent steps. `check` uses this to run the unit
 * suite alongside the static checks.
 *
 * @param {Array<{ concurrent?: boolean, join?: boolean }>} steps
 * @param {(step: any, options: { quiet: boolean, signal?: AbortSignal }) => Promise<any>} runOne
 * @param {{ passed: (result: any) => boolean, onDone?: (result: any) => void }} hooks
 */
export async function runSteps(steps, runOne, { passed, onDone = () => {} }) {
  const results = [];
  const pending = [];
  const controller = new AbortController();
  let failed;

  const finish = (index, result) => {
    results[index] = result;
    onDone(result);
    if (!failed && !passed(result)) failed = result;
  };
  const join = async () => {
    for (const { index, promise } of pending.splice(0)) finish(index, await promise);
  };

  for (const [index, step] of steps.entries()) {
    if (step.join) await join();
    if (failed) break;
    if (step.concurrent) {
      pending.push({ index, promise: runOne(step, { quiet: true, signal: controller.signal }) });
      continue;
    }
    finish(index, await runOne(step, { quiet: false }));
    if (failed) break;
  }
  if (failed) controller.abort();
  await join();
  return { results: results.filter(Boolean), failed };
}
