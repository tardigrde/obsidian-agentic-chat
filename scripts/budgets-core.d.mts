export interface BudgetLimit { limit: number; label: string }
export interface BudgetRow extends BudgetLimit { id: string; value: number; over: boolean }
export function compareBudgets(limits: Record<string, BudgetLimit>, measured: Record<string, number>): BudgetRow[];
export function renderTable(rows: readonly BudgetRow[]): string;
