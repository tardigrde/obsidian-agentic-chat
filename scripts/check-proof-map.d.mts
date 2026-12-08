export function proofMapErrors(input: { map: { required?: string[]; claims?: Record<string, { sabotage?: string[]; exempt?: string }> }; claimIds: Set<string>; corpusIds: Set<string>; caughtIds: Set<string> }): string[];
export function runCheck(root?: string): string[];
