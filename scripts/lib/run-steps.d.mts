export function runSteps<S extends { concurrent?: boolean; join?: boolean }, R>(
  steps: readonly S[],
  runOne: (step: S, options: { quiet: boolean; signal?: AbortSignal }) => Promise<R>,
  hooks: { passed: (result: R) => boolean; onDone?: (result: R) => void },
): Promise<{ results: R[]; failed: R | undefined }>;
