import { FakeAdapter } from "./fake-adapter";

/**
 * The "run twice, crash halfway" lens (docs/development/lenses.md) as test
 * helpers over the in-memory adapter.
 *
 * `crashAtEveryStep` runs a write once to count its file operations, then once
 * per operation with a crash at that operation: the process dies there, so no
 * cleanup runs. After each crash it restarts on the files left behind and runs
 * your check, which loads the data and asserts that nothing the user had is
 * lost.
 *
 * The model: a crash happens between file operations, and each adapter
 * operation is whole (no torn write). Every mutating method of FakeAdapter is
 * wrapped; code that needs another adapter method cannot run on the fake.
 */

const MUTATIONS = ["write", "append", "remove", "rename", "mkdir", "trashLocal", "rmdir", "writeBinary"] as const;

export class CrashError extends Error {
  constructor(readonly step: number) {
    super(`crash at file operation ${step}`);
    this.name = "CrashError";
  }
}

export interface CrashOptions {
  /**
   * Behave like an adapter that refuses to rename over an existing file
   * (`DataAdapter.rename` does not promise to overwrite). Default: refuse, like desktop
   * Obsidian (test/support/vault-semantics.ts). Pass `true` for an adapter that overwrites.
   */
  renameOverwrites?: boolean;
}

/** A FakeAdapter that dies at the `crashAt`-th file change and stays dead. */
export class CrashingAdapter extends FakeAdapter {
  operations = 0;
  dead = false;

  constructor(
    files: Map<string, string>,
    folders: Set<string>,
    private readonly crashAt: number,
    private readonly options: CrashOptions = {},
  ) {
    super();
    this.renameOverwrites = options.renameOverwrites === true;
    for (const [path, content] of files) this.seed(path, content);
    for (const folder of folders) this.folders.add(folder);
    for (const name of MUTATIONS) {
      const original = (FakeAdapter.prototype[name] as (...args: unknown[]) => Promise<void>).bind(this);
      this[name] = (async (...args: unknown[]) => {
        this.step();
        return await original(...args);
      }) as never;
    }
    const read = FakeAdapter.prototype.read.bind(this);
    this.read = async (path: string) => {
      if (this.dead) throw new CrashError(this.operations);
      return await read(path);
    };
  }

  private step(): void {
    if (this.dead) throw new CrashError(this.operations);
    this.operations += 1;
    if (this.operations === this.crashAt) {
      this.dead = true;
      throw new CrashError(this.crashAt);
    }
  }

  /** The files after a restart: a live adapter on what the crash left on disk. */
  restart(): FakeAdapter {
    return this.cloneAt(0);
  }

  /** A new adapter on the same files, folders and bytes that crashes at file change `crashAt` (0: never). */
  cloneAt(crashAt: number): CrashingAdapter {
    const next = new CrashingAdapter(this.files, this.folders, crashAt, this.options);
    for (const [path, bytes] of this.binary) next.binary.set(path, bytes.slice());
    return next;
  }
}

export interface CrashScenario {
  /** Files and folders before the write. */
  files?: Record<string, string>;
  folders?: string[];
  /** Work that runs before the write, never crashed (for example create a session). */
  prepare?: (adapter: FakeAdapter) => Promise<void>;
  /** The write under test. It may throw: a crash rejects it. */
  write: (adapter: FakeAdapter) => Promise<unknown>;
  /**
   * After a restart: load and assert that the user's data is intact.
   * `finished` is true on the run where the write completed: assert the new state there.
   */
  check: (adapter: FakeAdapter, step: number, finished: boolean) => Promise<void>;
  options?: CrashOptions;
}

/**
 * Run `write` with a crash at each of its file operations, then `check` the
 * restart; `check` also runs on the finished write (step = steps + 1), so a
 * last step that destroys data fails too. Returns how many crash points ran;
 * zero means the write did no file operation, which is a test bug.
 */
export async function crashAtEveryStep(scenario: CrashScenario): Promise<{ steps: number }> {
  const make = (crashAt: number) => {
    const adapter = new CrashingAdapter(new Map(Object.entries(scenario.files ?? {})), new Set(scenario.folders ?? []), crashAt, scenario.options);
    return adapter;
  };
  const counter = make(0);
  await scenario.prepare?.(counter);
  const before = counter.operations;
  await scenario.write(counter);
  const steps = counter.operations - before;
  if (steps === 0) throw new Error("the write did no file operation: nothing to crash");
  try {
    await scenario.check(counter.restart(), steps + 1, true);
  } catch (error) {
    throw new Error(`after the write finished (${steps} file operations): ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  for (let step = 1; step <= steps; step += 1) {
    const prepared = make(0);
    await scenario.prepare?.(prepared);
    const adapter = prepared.cloneAt(step);
    await scenario.write(adapter).catch((error: unknown) => {
      if (!(error instanceof CrashError) && !adapter.dead) throw error;
    });
    // A write that takes another path on this run would skip the crash: a test bug.
    if (!adapter.dead) throw new Error(`the write finished before file operation ${step} of ${steps}: it does not run the same steps each time`);
    try {
      await scenario.check(adapter.restart(), step, false);
    } catch (error) {
      throw new Error(`after a crash at file operation ${step} of ${steps}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  return { steps };
}

/**
 * Run `write` once and twice on the same start, and return both file maps.
 * Compare them in the test: a write that is safe to repeat leaves the same files.
 */
export async function runOnceAndTwice(
  files: Record<string, string>,
  write: (adapter: FakeAdapter) => Promise<unknown>,
  options: CrashOptions = {},
): Promise<{ once: Record<string, string>; twice: Record<string, string> }> {
  const once = new CrashingAdapter(new Map(Object.entries(files)), new Set(), 0, options);
  await write(once);
  // A write that changes nothing would look safe to repeat: a test bug.
  if (once.operations === 0) throw new Error("the write did no file operation: nothing to compare");
  const twice = new CrashingAdapter(new Map(Object.entries(files)), new Set(), 0, options);
  await write(twice);
  await write(twice);
  return { once: Object.fromEntries(once.files), twice: Object.fromEntries(twice.files) };
}
