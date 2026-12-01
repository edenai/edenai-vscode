import { readdirSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * The shape of the code, asserted rather than described.
 *
 * Every rule here is already written down somewhere as a comment: that `core` speaks to
 * nobody, that only the host side knows there is an editor, that `host/ui.ts` is the one
 * place that opens anything on screen, that nothing reaches back into the composition
 * root. A comment does not fail a build. These do.
 *
 * The rules are what make the rest of the suite possible: the catalogue, the chat loop
 * and the token estimator are tested without an editor and without a network only for as
 * long as they cannot reach either one. The day one of them imports `vscode`, the tests
 * that prove it portable quietly stop proving it.
 *
 * This is built on the compiler rather than on a search of the text, and the difference
 * is not pedantry. The first version of this file matched imports with a regular
 * expression, and a regular expression anchored to one line cannot see an import spread
 * over several, which is how this codebase writes its longer ones. It was blind to an
 * edge in three files on the day it was written, and it would have been blind to a
 * re-export, to `import()`, and to a specifier that resolves somewhere other than where
 * its text points. A rule that cannot see the violation is worse than no rule, because
 * it is read as evidence.
 */

const root = resolve(__dirname, "../..");

/** The editor's own typings, vendored. Declarations, not a module we wrote. */
const TYPINGS = "src/vscode.d.ts";
const ROOT_MODULE = "src/extension.ts";
const DIALOGS = "src/host/ui.ts";

const rel = (file: string) => relative(root, file).replaceAll("\\", "/");

/**
 * The production program, exactly as the build sees it. Taken from the build's own
 * configuration rather than from a walk of our own, so that a file the build compiles
 * can never be a file these rules forgot to judge.
 */
function productionProgram(): ts.Program {
	const configPath = resolve(root, "tsconfig.build.json");
	const read = ts.readConfigFile(configPath, ts.sys.readFile);
	expect(read.error, "tsconfig.build.json did not parse").toBeUndefined();
	const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, root);
	expect(parsed.errors.filter((e) => e.category === ts.DiagnosticCategory.Error)).toEqual([]);
	return ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options });
}

const program = productionProgram();
const checker = program.getTypeChecker();

/** Every module the build compiles, declaration files excluded. */
const modules: readonly ts.SourceFile[] = program
	.getSourceFiles()
	.filter((file) => !file.isDeclarationFile)
	.filter((file) => rel(file.fileName).startsWith("src/"))
	.sort((a, b) => a.fileName.localeCompare(b.fileName));

const paths = modules.map((file) => rel(file.fileName));

interface Edge {
	/** What the source wrote. */
	readonly specifier: string;
	/** Where it resolves inside this repository, when it resolves to one of our files. */
	readonly target: string | undefined;
	/** True when the whole import was erased at compile time. */
	readonly typeOnly: boolean;
}

/**
 * Every module one file names, in any of the forms TypeScript accepts, resolved the way
 * the compiler resolves them. A specifier is never turned into a path by appending an
 * extension to it: that guesses, and a barrel or an alias makes the guess wrong.
 */
function edgesOf(file: ts.SourceFile): readonly Edge[] {
	const found: Edge[] = [];
	const add = (specifier: ts.Expression | undefined, typeOnly: boolean) => {
		if (specifier === undefined || !ts.isStringLiteral(specifier)) return;
		const resolved = ts.resolveModuleName(
			specifier.text,
			file.fileName,
			program.getCompilerOptions(),
			ts.sys,
		).resolvedModule;
		const name = resolved ? rel(resolved.resolvedFileName) : undefined;
		found.push({
			specifier: specifier.text,
			target: name !== undefined && name.startsWith("src/") ? name : undefined,
			typeOnly,
		});
	};

	const visit = (node: ts.Node): void => {
		if (ts.isImportDeclaration(node)) {
			add(node.moduleSpecifier, node.importClause?.isTypeOnly === true);
		} else if (ts.isExportDeclaration(node)) {
			// A re-export is an incoming edge on the module it names and an outgoing one
			// here. The first version of this file could not see one at all.
			add(node.moduleSpecifier, node.isTypeOnly);
		} else if (ts.isImportEqualsDeclaration(node)) {
			if (ts.isExternalModuleReference(node.moduleReference)) {
				add(node.moduleReference.expression, false);
			}
		} else if (
			ts.isCallExpression(node) &&
			node.expression.kind === ts.SyntaxKind.ImportKeyword
		) {
			add(node.arguments[0], false);
		}
		ts.forEachChild(node, visit);
	};
	visit(file);
	return found;
}

const edges = new Map<string, readonly Edge[]>(
	modules.map((file) => [rel(file.fileName), edgesOf(file)] as const),
);

const edgesFor = (path: string): readonly Edge[] => edges.get(path) ?? [];

/**
 * Calls that open something in the editor, found by where the member is declared rather
 * than by how the call is spelled. `vscode.window.showX()` and a `window` pulled out of
 * it beforehand are the same call, and neither a comment nor a string can be one.
 */
function dialogsIn(file: ts.SourceFile): readonly string[] {
	const hits: string[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
			const access = node.expression;
			if (access.name.text.startsWith("show")) {
				const owner = checker.getTypeAtLocation(access.expression);
				const member = owner.getProperty(access.name.text);
				const declaredIn = member?.declarations?.[0]?.getSourceFile().fileName ?? "";
				if (rel(declaredIn) === TYPINGS) hits.push(access.getText());
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(file);
	return hits;
}

describe("the shape the rest of the suite depends on", () => {
	it("judges every file the build compiles", () => {
		// Two ways of finding the modules, held against each other. A walk that quietly
		// returned nothing, or a configuration that quietly stopped including a folder,
		// would make every rule below pass by having nothing to judge, and neither
		// failure announces itself.
		const walked: string[] = [];
		const walk = (dir: string) => {
			for (const entry of readdirSync(dir).sort()) {
				const full = resolve(dir, entry);
				if (statSync(full).isDirectory()) {
					// The tests are held to none of this: a double exists precisely to
					// stand in for the editor, so it has to be allowed to describe one.
					if (rel(full) !== "src/test") walk(full);
					continue;
				}
				const path = rel(full);
				if (!/\.[cm]?tsx?$/.test(path) || path.endsWith(".d.ts")) continue;
				walked.push(path);
			}
		};
		walk(resolve(root, "src"));

		expect(paths).toEqual(walked.sort());
		expect(paths).toContain(ROOT_MODULE);
		expect(paths).toContain(DIALOGS);
		expect(paths).toContain("src/core/contracts.ts");
		expect(paths).not.toContain(TYPINGS);
		expect(paths.some((p) => p.startsWith("src/test/"))).toBe(false);
	});

	it("resolves every module it is asked about", () => {
		// The rules below are statements about edges. An edge that does not resolve is
		// an edge they cannot judge, so it has to be an error rather than a silence:
		// one unresolved specifier can hide a whole cycle.
		for (const path of paths) {
			for (const edge of edgesFor(path)) {
				if (!edge.specifier.startsWith(".")) continue;
				expect(
					edge.target,
					`${path} names ${edge.specifier}, which resolves nowhere in src/`,
				).toBeDefined();
			}
		}
	});

	it("keeps the editor on the host side", () => {
		// `vscode` only exists inside a running editor. A module that names it cannot be
		// exercised by this suite at all, so this is the line between the code that is
		// tested and the code that is only adapted. Type-only imports count: a port whose
		// vocabulary is the editor's is a port that has stopped being one.
		const importers = paths.filter((path) =>
			edgesFor(path).some((edge) => edge.specifier === "vscode"),
		);
		for (const path of importers) {
			expect(
				path === ROOT_MODULE || path.startsWith("src/host/"),
				`${path} names vscode and is neither the composition root nor a host adapter`,
			).toBe(true);
		}
		// The host side exists to do this. Finding none of them would mean the walk
		// broke, not that the code got purer.
		expect(importers).toContain(DIALOGS);
		expect(importers.length).toBeGreaterThan(1);
	});

	it("leaves core depending on nothing", () => {
		// The vocabulary is what every other layer imports. The moment it imports one of
		// them back, the direction of the whole thing is gone and a cycle becomes legal.
		for (const path of paths.filter((p) => p.startsWith("src/core/"))) {
			for (const edge of edgesFor(path)) {
				expect(
					edge.target !== undefined && edge.target.startsWith("src/core/"),
					`${path} reaches outside core, to ${edge.target ?? edge.specifier}`,
				).toBe(true);
			}
		}
		// Core is not empty of imports: the modules in it do speak to each other.
		expect(
			paths.filter((p) => p.startsWith("src/core/")).flatMap((p) => [...edgesFor(p)]).length,
		).toBeGreaterThan(0);
	});

	it("lets nothing import the composition root", () => {
		// It constructs everything. A module that named it would be importing its own
		// construction, and the cycle is the least of it: the root is also the one file
		// allowed to call the editor's registration API. A re-export counts, which is
		// the form the first version of this file could not see.
		for (const path of paths) {
			for (const edge of edgesFor(path)) {
				expect(
					edge.target !== ROOT_MODULE,
					`${path} imports the composition root through ${edge.specifier}`,
				).toBe(true);
			}
		}
	});

	it("opens dialogs in one place only", () => {
		// What this caught when it was written: the composition root had its own copy of
		// `showWarningMessage`, so the same call existed twice and `ui.ts` saying it was
		// the only module that opens anything on screen had quietly become false.
		for (const file of modules) {
			const path = rel(file.fileName);
			const calls = dialogsIn(file);
			expect(
				calls.length === 0 || path === DIALOGS,
				`${path} opens ${calls.join(", ")}, which belongs in ${DIALOGS}`,
			).toBe(true);
		}
		// The adapter is supposed to hold them, so finding none there means the lookup
		// stopped working rather than the dialogs moving.
		const adapter = modules.find((file) => rel(file.fileName) === DIALOGS);
		expect(adapter && dialogsIn(adapter).length).toBeGreaterThan(2);
	});

	it("has no cycle between modules", () => {
		// Each rule above forbids one direction. This forbids the shape they all exist to
		// prevent, including between two files of the same layer, where none of the
		// others would see it.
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
			for (const edge of edgesFor(node)) {
				if (edge.target !== undefined) visit(edge.target);
			}
			stack.pop();
		};
		for (const path of paths) visit(path);
		expect(cycles.map((cycle) => cycle.join(" -> "))).toEqual([]);
	});
});
