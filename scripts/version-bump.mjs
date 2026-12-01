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
function prepareVersion(path) {
  const text = readFileSync(path, "utf8");
  const current = JSON.parse(text).version;
  const next = text.replace(`"version": "${current}"`, `"version": "${targetVersion}"`);
  // A miss, or a hit on an earlier nested "version", must not pass silently.
  if (JSON.parse(next).version !== targetVersion) {
    throw new Error(`could not set the version in ${path}`);
  }
  return { path, text: next };
}

// Validate every file before the first write: a bad manifest must not leave
// package.json bumped on its own.
const writes = [];
writes.push(prepareVersion("package.json"));
writes.push(prepareVersion("manifest.json"));

const packageLock = JSON.parse(readFileSync("package-lock.json", "utf8"));
packageLock.version = targetVersion;
if (packageLock.packages?.[""]) packageLock.packages[""].version = targetVersion;
writes.push({ path: "package-lock.json", text: JSON.stringify(packageLock, null, 2) + "\n" });

const manifest = JSON.parse(readFileSync("manifest.json", "utf8"));

const versions = JSON.parse(readFileSync("versions.json", "utf8"));
versions[targetVersion] = manifest.minAppVersion;
writes.push({ path: "versions.json", text: JSON.stringify(versions, null, 2) + "\n" });

for (const { path, text } of writes) writeFileSync(path, text);
