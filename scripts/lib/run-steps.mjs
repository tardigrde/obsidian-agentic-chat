/**
 * Run a lane's steps in order and stop at the first failure (verify.mjs).
 *
 * A step marked `concurrent` starts in the background with its output held
 * (`quiet`) and the next steps go on. It is joined before the next step marked
 * `join`, and at the end. The lane fails when any step fails; a sequential
 * failure stops the running concurrent steps. A step that throws or rejects
 * stops them too, and runSteps rejects with its error. `check` uses this to run
 * the unit suite alongside the static checks.
 *
 * @param {Array<{ concurrent?: boolean, join?: boolean }>} steps
 * @param {(step: any, options: { quiet: boolean, signal?: AbortSignal }) => Promise<any>} runOne
 * @param {{ passed: (result: any) => boolean, onDone?: (result: any) => void }} hooks
 */
/**
 * Start a step now and handle its outcome at once, so a rejection before its
 * join is not unhandled. A synchronous throw becomes the same outcome.
 */
function settle(start) {
  try {
    return Promise.resolve(start()).then((value) => ({ value }), (error) => ({ error }));
  } catch (error) {
    return Promise.resolve({ error });
  }
}

export async function runSteps(steps, runOne, { passed, onDone = () => {} }) {
  const results = [];
  const pending = [];
  const controller = new AbortController();
  let failed;
  let crashed; // the first runner bug (a throw or a rejection)

  const finish = (index, result) => {
    results[index] = result;
    onDone(result);
    if (!failed && !passed(result)) failed = result;
  };
  // Take each step off the list only after it settled, so a throw leaves the
  // rest for the catch below to wait on.
  const join = async () => {
    while (pending.length > 0) {
      const outcome = await pending[0].settled;
      const { index } = pending.shift();
      if ("error" in outcome) throw outcome.error;
      finish(index, outcome.value);
    }
  };

  try {
    for (const [index, step] of steps.entries()) {
      if (step.join) await join();
      if (crashed) throw crashed.error;
      if (failed) break;
      if (step.concurrent) {
        const settled = settle(() => runOne(step, { quiet: true, signal: controller.signal })).then((outcome) => {
          if ("error" in outcome) {
            crashed ??= outcome; // no new step starts
            controller.abort(); // a runner bug stops the other steps now
          }
          return outcome;
        });
        pending.push({ index, settled });
        continue;
      }
      finish(index, await runOne(step, { quiet: false }));
      if (failed) break;
    }
    if (failed) controller.abort();
    await join();
  } catch (error) {
    // A runner bug (a throw or a rejection) stops every running step, then surfaces.
    controller.abort();
    await Promise.all(pending.splice(0).map(({ settled }) => settled));
    throw error;
  }
  return { results: results.filter(Boolean), failed };
}
