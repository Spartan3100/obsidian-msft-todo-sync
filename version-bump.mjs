// Runs automatically as part of `npm version <patch|minor|major>`.
// Syncs the new version from package.json into manifest.json, and records
// {version: minAppVersion} in versions.json. Files are written with the repo's
// existing 2-space indentation. The `version` npm script then stages them so
// they land in the same commit/tag npm creates.
import { readFileSync, writeFileSync } from "fs";

const targetVersion = process.env.npm_package_version;

const manifest = JSON.parse(readFileSync("manifest.json", "utf8"));
const { minAppVersion } = manifest;
manifest.version = targetVersion;
writeFileSync("manifest.json", JSON.stringify(manifest, null, 2) + "\n");

const versions = JSON.parse(readFileSync("versions.json", "utf8"));
versions[targetVersion] = minAppVersion;
writeFileSync("versions.json", JSON.stringify(versions, null, 2) + "\n");

console.log(`Bumped manifest.json + versions.json to ${targetVersion} (minAppVersion ${minAppVersion}).`);
