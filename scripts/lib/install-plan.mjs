/**
 * What `install:local` does with its command line. A plain install builds the
 * production bundle first, so it can never copy a stale `main.js`
 * (2026-12-06: a 2-week-old bundle was installed and a whole test round ran old
 * code). `--no-build` copies the existing bundle; `--watch` builds on its own.
 *
 * @param {string[]} argv arguments after the script name
 * @returns {{ watch: boolean, build: boolean, vaultArg: string | undefined }}
 */
export function planInstall(argv) {
  const args = [...argv];
  const take = (flag) => {
    const index = args.indexOf(flag);
    if (index === -1) return false;
    args.splice(index, 1);
    return true;
  };
  const watch = take("--watch");
  const noBuild = take("--no-build");
  return { watch, build: !watch && !noBuild, vaultArg: args.find((arg) => !arg.startsWith("-")) };
}

/**
 * The `install-local` command for a caller that has just built the bundle
 * itself (`dogfood --once`): it must not build a second time.
 *
 * @param {string} vaultPath
 * @returns {string[]} arguments for `node`
 */
export function installAfterBuildArgs(vaultPath) {
  return ["--import", "tsx", "scripts/install-local.ts", "--no-build", vaultPath];
}
