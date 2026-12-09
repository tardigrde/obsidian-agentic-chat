import { BUILTIN_SKILL_LOCATION, builtinSkills } from "../skills/builtin-skills";
import { deprecated } from "../deprecations";
import type { LoadedPlugin } from "./loader";

/** The package row for the skills that ship with the plugin (#498). */
export const BUILTIN_PACKAGE_NAME = "builtins";

/**
 * Add the built-in skills to a scanned package list as one `builtins` row, so
 * the user turns them on and off like any other package. They are served from
 * code, so the row is on unless the user stored an explicit `false`.
 *
 * Versions 0.35 to 0.x wrote a `builtins` folder into the vault; 1.0.0 stopped,
 * but never deleted it. Such a folder is dropped here (its skills are old
 * copies, unless the user edited one) and the row names its path and says to
 * move an edited skill to `my-skills` before deleting the folder.
 */
export function withBuiltinPackage(
  plugins: readonly LoadedPlugin[],
  enabled: Readonly<Record<string, boolean>>,
  webEnabled: boolean,
): LoadedPlugin[] {
  const leftovers = plugins.filter((plugin) => plugin.name === BUILTIN_PACKAGE_NAME);
  if (leftovers.length > 0) deprecated("plugins-legacy-builtins-folder");
  const row: LoadedPlugin = {
    rootPath: BUILTIN_SKILL_LOCATION,
    name: BUILTIN_PACKAGE_NAME,
    description: "Skills that ship with the plugin.",
    enabled: enabled[BUILTIN_PACKAGE_NAME] !== false,
    builtin: true,
    manifestProblem: null,
    // The skills offered under the current web setting, so counts match what the runtime offers.
    skills: builtinSkills(webEnabled),
    skillReports: [],
    mcpValidation: null,
    mcpServers: [],
    reports: leftovers.map((leftover) => ({
      severity: "info" as const,
      message: `The folder ${leftover.rootPath} is a leftover from an old version and is ignored. If you edited a skill there, move it to my-skills first; then you can delete the folder.`,
    })),
    auditStatus: "ok",
  };
  return [...plugins.filter((plugin) => plugin.name !== BUILTIN_PACKAGE_NAME), row];
}
