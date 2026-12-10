export interface ComplexityMeasure {
  fileLines: Record<string, number>;
  mutableState: Record<string, number>;
  importEdges: string[];
}
export interface ComplexityBudget extends ComplexityMeasure {
  maxNewFileLines: number;
}
export const SOURCE_DIR: string;
export const BUDGET_FILE: string;
export function measure(root?: string): ComplexityMeasure;
export function budgetFrom(measured: ComplexityMeasure, maxNewFileLines: number): ComplexityBudget;
export function compareBudget(measured: ComplexityMeasure, budget: ComplexityBudget): { over: string[]; stale: string[] };
export function tightenBudget(measured: ComplexityMeasure, budget: ComplexityBudget): ComplexityBudget;
