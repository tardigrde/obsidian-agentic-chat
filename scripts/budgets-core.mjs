/** Speed and size budgets: a report, never a gate. A missing measurement is an error. */
export function compareBudgets(limits, measured) {
  return Object.entries(limits).map(([id, { limit, label }]) => {
    const value = measured[id];
    if (!(value > 0)) throw new Error(`budgets: ${id} was not measured`);
    return { id, label, value, limit, over: value > limit };
  });
}

export function renderTable(rows) {
  const lines = rows.map((row) => `| ${row.label} | ${row.value} | ${row.limit} | ${row.over ? "**over**" : "ok"} |`);
  return ["| what | measured | budget | |", "|---|---|---|---|", ...lines].join("\n");
}
