// Sync package metadata, manifest.json, and versions.json to the release version.
// Invoked by semantic-release (@semantic-release/exec prepareCmd).
import { readFileSync, writeFileSync } from "node:fs";

const targetVersion = process.argv[2];
if (!targetVersion) {
  console.error("usage: node scripts/version-bump.mjs <version>");
  process.exit(1);
}

// These two are hand-formatted: replace the version string only. Re-serializing
// them would expand their inline objects.
function setVersion(path) {
  const text = readFileSync(path, "utf8");
  const current = JSON.parse(text).version;
  writeFileSync(path, text.replace(`"version": "${current}"`, `"version": "${targetVersion}"`));
}

setVersion("package.json");
setVersion("manifest.json");

const packageLock = JSON.parse(readFileSync("package-lock.json", "utf8"));
packageLock.version = targetVersion;
if (packageLock.packages?.[""]) packageLock.packages[""].version = targetVersion;
writeFileSync("package-lock.json", JSON.stringify(packageLock, null, 2) + "\n");

const manifest = JSON.parse(readFileSync("manifest.json", "utf8"));

const versions = JSON.parse(readFileSync("versions.json", "utf8"));
versions[targetVersion] = manifest.minAppVersion;
writeFileSync("versions.json", JSON.stringify(versions, null, 2) + "\n");
