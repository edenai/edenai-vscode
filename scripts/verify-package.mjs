// Opens the built .vsix and checks what is actually inside it.
//
// Everything else in this repository checks the working tree. This checks the file that
// will be published, which is not the same thing: the compiler does not delete the output
// of a source that was removed, the manifest is read from the archive rather than from
// disk, and `--packagePath` publishes whatever is at that path.
//
// It validates the whole archive, not the part of it that looks interesting. A file
// outside `extension/` is still a file that ships.

import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";

const archive = process.argv[2] ?? "eden-ai.vsix";
const expected = JSON.parse(readFileSync("package.json", "utf8"));

function fail(why) {
	console.error(`verify-package: ${why}`);
	process.exit(1);
}

if (!existsSync(archive)) {
	fail(`${archive} does not exist. Run npm run package first.`);
}

/** Reads one entry out of the archive. The limit is generous and explicit. */
function entry(name) {
	return execFileSync("unzip", ["-p", archive, name], {
		encoding: "utf8",
		maxBuffer: 32 * 1024 * 1024,
	});
}

// Names are taken as the archive spells them. Trimming would hide a name with a space at
// the end, which is a different file from the one without.
const names = execFileSync("unzip", ["-Z1", archive], { encoding: "utf8" })
	.split("\n")
	.filter((line) => line.length > 0 && !line.endsWith("/"));

const duplicates = names.filter((name, at) => names.indexOf(name) !== at);
if (duplicates.length > 0) {
	fail(`the archive holds the same path twice: ${[...new Set(duplicates)].join(", ")}`);
}
for (const name of names) {
	if (name.includes("..") || name.startsWith("/") || name.includes("\\")) {
		fail(`the archive holds an entry with an ambiguous path: ${JSON.stringify(name)}`);
	}
}

// The container's own metadata, which the packer writes and the gallery reads.
const CONTAINER = ["[Content_Types].xml", "extension.vsixmanifest"];
// The packer lowercases the readme and the changelog and renames the licence, so these
// are the names in the archive rather than the names on disk. Exact, not folded: on
// Linux `assets/ICON.PNG` and `assets/icon.png` are two different files, and the
// manifest points at one of them.
const REQUIRED = [
	"extension/package.json",
	"extension/readme.md",
	"extension/changelog.md",
	"extension/LICENSE.txt",
	`extension/${expected.icon}`,
];

for (const name of [...CONTAINER, ...REQUIRED]) {
	if (!names.includes(name)) {
		fail(`${name} is not in the package, and a listing without it is not a listing`);
	}
}

const compiled = (name) => name.startsWith("extension/out/") && name.endsWith(".js");
const unexpected = names.filter(
	(name) => !CONTAINER.includes(name) && !REQUIRED.includes(name) && !compiled(name),
);
if (unexpected.length > 0) {
	fail(`these files are in the package and should not be:\n  ${unexpected.join("\n  ")}`);
}

const tests = names.filter((name) => /\.(test|spec)\.js$/.test(name) || /\/(test|tests|__tests__|fixtures)\//.test(name));
if (tests.length > 0) {
	fail(`test code is in the package:\n  ${tests.join("\n  ")}`);
}

// The identity, read out of the archive rather than off disk. The publisher and the name
// are permanent once published, and `--packagePath` means the file and the working tree
// can disagree about them.
const packed = JSON.parse(entry("extension/package.json"));
for (const field of ["publisher", "name", "version", "main", "icon", "engines", "activationEvents"]) {
	if (JSON.stringify(packed[field]) !== JSON.stringify(expected[field])) {
		fail(
			`the packed ${field} is ${JSON.stringify(packed[field])}, ` +
				`not ${JSON.stringify(expected[field])}`,
		);
	}
}

// And the container's manifest, which is what the gallery actually indexes. It is
// written from the same source, so a disagreement here means the archive was edited.
const container = entry("extension.vsixmanifest");
for (const [what, value] of [
	["publisher", packed.publisher],
	["extension id", packed.name],
	["version", packed.version],
]) {
	if (!container.includes(`"${value}"`)) {
		fail(`the vsix manifest does not carry the ${what} ${value} that the package does`);
	}
}

// What the manifest points at has to be in there. A `main` that resolves to nothing is
// an extension that installs and then does nothing at all.
const main = `extension/${packed.main.replace(/^\.\//, "")}`;
if (!names.includes(main)) {
	fail(`main points at ${packed.main}, which is not in the package`);
}

// A source map inlined into a shipped file carries the source with it. Checked as the
// directive it is, so that a file merely naming it in a comment is not refused.
for (const name of names.filter(compiled)) {
	for (const line of entry(name).split("\n")) {
		if (/^\s*\/[/*][#@]\s*sourceMappingURL=data:/.test(line)) {
			fail(`${name} carries an inline source map`);
		}
	}
}

const tagged = process.env.RELEASE_VERSION;
if (tagged !== undefined && tagged !== packed.version) {
	fail(`the package holds version ${packed.version}, and the tag says ${tagged}`);
}

console.log(
	`verify-package: ${packed.publisher}.${packed.name} ${packed.version}, ` +
		`${names.length} entries, entry point ${packed.main}`,
);
