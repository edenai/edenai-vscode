import { readFileSync, readdirSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The shape of the code, asserted rather than described.
 *
 * Every rule here is already written down somewhere as a comment: that `core` speaks to
 * nobody, that only the host side knows there is an editor, that `ui.ts` is the one place
 * that opens anything on screen, that nothing reaches back into the composition root.
 * A comment does not fail a build. These do.
 *
 * The rules are what make the rest of the suite possible: the catalogue, the chat loop
 * and the token estimator are tested without an editor and without a network only for as
 * long as they cannot reach either one. The day one of them imports `vscode`, the tests
 * that prove it portable quietly stop proving it.
 */

const root = resolve(__dirname, "../..");
const sourceRoot = resolve(root, "src");

/** The editor's own typings, vendored. It is a declaration file, not a module we wrote. */
const VENDORED_TYPINGS = "src/vscode.d.ts";

function sourceFiles(): readonly string[] {
	const found: string[] = [];
	const walk = (dir: string) => {
		for (const entry of readdirSync(dir).sort()) {
			const full = resolve(dir, entry);
			if (statSync(full).isDirectory()) {
				// The tests themselves are held to none of this: a double exists
				// precisely to stand in for the editor, so it must be allowed to
				// describe one.
				if (entry !== "test") walk(full);
				continue;
			}
			if (!entry.endsWith(".ts")) continue;
			const path = relative(root, full).replaceAll("\\", "/");
			if (path !== VENDORED_TYPINGS) found.push(path);
		}
	};
	walk(sourceRoot);
	return found;
}

const IMPORT = /^\s*import\s+(?:type\s+)?(?:.+?\s+from\s+)?["']([^"']+)["']/gm;

/** Every module this file names, relative paths resolved to repository paths. */
function importsOf(path: string): readonly string[] {
	const text = readFileSync(resolve(root, path), "utf8");
	const found: string[] = [];
	for (const [, specifier] of text.matchAll(IMPORT)) {
		if (specifier === undefined) continue;
		if (!specifier.startsWith(".")) {
			found.push(specifier);
			continue;
		}
		const from = resolve(root, path, "..");
		const target = relative(root, resolve(from, specifier)).replaceAll("\\", "/");
		found.push(`${target}.ts`);
	}
	return found;
}

const files = sourceFiles();

describe("the shape the rest of the suite depends on", () => {
	it("finds the modules it is supposed to be checking", () => {
		// Without this, a walk that silently returned nothing would make every rule
		// below pass by having nothing to judge.
		expect(files.length).toBeGreaterThan(15);
		expect(files).toContain("src/extension.ts");
		expect(files).toContain("src/core/contracts.ts");
		expect(files).not.toContain(VENDORED_TYPINGS);
	});

	it("keeps the editor on the host side", () => {
		// `vscode` is only resolvable inside a running editor. A module that imports it
		// cannot be exercised by this suite at all, so this is the line between the code
		// that is tested and the code that is only adapted.
		const importers = files.filter((file) => importsOf(file).includes("vscode"));
		for (const file of importers) {
			expect(
				file === "src/extension.ts" || file.startsWith("src/host/"),
				`${file} imports vscode and is neither the composition root nor a host adapter`,
			).toBe(true);
		}
		// The host side exists to do this, so finding none of them would mean the walk
		// or the regular expression stopped working, not that the code got purer.
		expect(importers.length).toBeGreaterThan(0);
	});

	it("leaves core depending on nothing", () => {
		// The vocabulary is what every other layer imports. The moment it imports one of
		// them back, the direction of the whole thing is gone and the cycle is legal.
		for (const file of files.filter((f) => f.startsWith("src/core/"))) {
			for (const target of importsOf(file)) {
				expect(
					target.startsWith("src/core/"),
					`core/${file} reaches outside core, to ${target}`,
				).toBe(true);
			}
		}
	});

	it("lets nothing import the composition root", () => {
		// It constructs everything. A module that imports it would be importing its own
		// construction, and the cycle would be the least of it: the root is also the one
		// file that may call the editor's registration API.
		for (const file of files) {
			expect(
				importsOf(file).includes("src/extension.ts"),
				`${file} imports the composition root`,
			).toBe(false);
		}
	});

	it("opens dialogs in one place only", () => {
		// What this caught when it was written: the composition root had its own copy of
		// `showWarningMessage`, so the same call existed twice and `ui.ts` saying it was
		// the only module that opens anything on screen had quietly become false.
		const DIALOG = /vscode\.window\.show[A-Za-z]*\(/;
		for (const file of files) {
			const text = readFileSync(resolve(root, file), "utf8");
			if (!DIALOG.test(text)) continue;
			expect(file, `${file} opens a dialog, which belongs in src/host/ui.ts`).toBe(
				"src/host/ui.ts",
			);
		}
		// The adapter is supposed to contain them, so zero matches means the pattern
		// stopped matching rather than the dialogs moving.
		expect(DIALOG.test(readFileSync(resolve(root, "src/host/ui.ts"), "utf8"))).toBe(true);
	});

	it("has no cycle between modules", () => {
		// Each of the rules above forbids one direction. This forbids the shape they all
		// exist to prevent, including between two files of the same layer, where none of
		// the others would see it.
		const seen = new Set<string>();
		const stack: string[] = [];
		const cycles: string[][] = [];
		const visit = (node: string) => {
			const open = stack.indexOf(node);
			if (open !== -1) {
				cycles.push([...stack.slice(open), node]);
				return;
			}
			if (seen.has(node)) return;
			seen.add(node);
			stack.push(node);
			for (const target of importsOf(node)) {
				if (files.includes(target)) visit(target);
			}
			stack.pop();
		};
		for (const file of files) visit(file);
		expect(cycles.map((cycle) => cycle.join(" -> "))).toEqual([]);
	});
});
