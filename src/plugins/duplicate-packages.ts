import type { LoadedPlugin } from "./loader";

/**
 * Keep the first package by sorted folder order for each manifest name and
 * turn later folders with the same name into "not loaded" failed rows (A11-M19).
 */
export function resolveDuplicatePackages(plugins: LoadedPlugin[]): LoadedPlugin[] {
  const firstByName = new Map<string, string>();
  return plugins.map((plugin) => {
    if (plugin.manifestProblem) return plugin;
    const duplicateOf = firstByName.get(plugin.name);
    if (!duplicateOf) {
      firstByName.set(plugin.name, plugin.rootPath);
      return plugin;
    }
    const message = `Duplicate package name "${plugin.name}" (already loaded from ${duplicateOf}); not loaded.`;
    return {
      ...plugin,
      manifestProblem: message,
      skills: [],
      skillReports: [],
      mcpValidation: null,
      mcpServers: [],
      reports: [...plugin.reports, { severity: "error", message }],
      auditStatus: "failed",
    };
  });
}
