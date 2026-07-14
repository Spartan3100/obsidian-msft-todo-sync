// One-shot copy of the already-built plugin into an Obsidian vault plugin folder.
// Auto-bumps the patch version each deploy (pass --no-bump to skip).
// Usage:
//   node scripts/deploy.mjs "C:/path/to/Vault/.obsidian/plugins/msft-todo-sync"
//   OBSIDIAN_PLUGIN_DIR="..." node scripts/deploy.mjs
import fs from "fs";
import path from "path";

const args = process.argv.slice(2).filter((a) => a !== "--no-bump");
const noBump = process.argv.includes("--no-bump");
const dest = args[0] || process.env.OBSIDIAN_PLUGIN_DIR;
if (!dest) {
	console.error(
		"No destination. Pass a path arg or set OBSIDIAN_PLUGIN_DIR.\n" +
			'e.g. node scripts/deploy.mjs "<vault>/.obsidian/plugins/msft-todo-sync"'
	);
	process.exit(1);
}

if (!fs.existsSync("main.js")) {
	console.error("main.js not found — run `npm run build` first.");
	process.exit(1);
}

/** Bump manifest/package patch version + record it in versions.json. */
function bumpVersion() {
	const manifest = JSON.parse(fs.readFileSync("manifest.json", "utf8"));
	const parts = String(manifest.version).split(".").map((n) => parseInt(n, 10) || 0);
	parts[2] = (parts[2] || 0) + 1;
	const version = parts.join(".");

	manifest.version = version;
	fs.writeFileSync("manifest.json", JSON.stringify(manifest, null, 2) + "\n");

	if (fs.existsSync("package.json")) {
		const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
		pkg.version = version;
		fs.writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");
	}

	let versions = {};
	try {
		versions = JSON.parse(fs.readFileSync("versions.json", "utf8"));
	} catch {
		/* start fresh */
	}
	versions[version] = manifest.minAppVersion || "1.5.0";
	fs.writeFileSync("versions.json", JSON.stringify(versions, null, 2) + "\n");

	return version;
}

if (!noBump) {
	const v = bumpVersion();
	console.log(`Bumped version -> ${v}`);
}

fs.mkdirSync(dest, { recursive: true });
let copied = [];
for (const file of ["main.js", "manifest.json", "styles.css"]) {
	if (fs.existsSync(file)) {
		fs.copyFileSync(file, path.join(dest, file));
		copied.push(file);
	}
}
console.log(`Deployed [${copied.join(", ")}] -> ${dest}`);
