import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import manifest from "../../package.json";

/**
 * What publishing requires, checked here rather than discovered on the Marketplace.
 *
 * Everything in this file is a thing that packages cleanly, installs cleanly, and is
 * wrong anyway: a command in the palette with nothing behind it, an icon the gallery
 * will not take, a `main` pointing at a file the build does not emit, a dependency that
 * was only ever a dev dependency. None of them can be caught by running the extension,
 * because the extension runs from `out/` and the gallery reads the manifest.
 */

const root = resolve(__dirname, "../..");
const read = (name: string) => readFileSync(resolve(root, name), "utf8");

/** The one name the package is written under, and published from. */
const PACKAGE = "eden-ai.vsix";

describe("what the Marketplace is given", () => {
	it("carries the fields a listing is built from", () => {
		// The identifier is `publisher.name` and it is permanent: a typo here is a new
		// listing, without the installs or the ratings of the old one.
		expect(manifest.publisher).toBe("edenai");
		expect(manifest.name).toBe("eden-ai");
		expect(manifest.displayName).toBe("Eden AI");
		expect(manifest.description.length).toBeGreaterThan(40);
		expect(manifest.license).toBe("MIT");
		expect(manifest.repository.url).toMatch(/^https:\/\/github\.com\/.+\.git$/);
		expect(manifest.version).toMatch(/^\d+\.\d+\.\d+$/);
	});

	it("keeps the keyword that puts it behind the Install Model Providers button", () => {
		// The one keyword with a function rather than a hope: it is what files the
		// extension under the editor's own model provider list.
		expect(manifest.keywords).toContain("language-models");
		// The gallery indexes the first five and ignores the rest, so the ones that
		// matter have to be at the front rather than merely present.
		expect(manifest.keywords.slice(0, 5)).toContain("language-models");
	});

	it("ships an icon the gallery will accept", () => {
		expect(manifest.icon).toBe("assets/icon.png");
		const bytes = readFileSync(resolve(root, manifest.icon));
		// PNG, read from the header rather than from the file name.
		expect(bytes.subarray(1, 4).toString("ascii")).toBe("PNG");
		const width = bytes.readUInt32BE(16);
		const height = bytes.readUInt32BE(20);
		expect(width).toBe(height);
		expect(width).toBeGreaterThanOrEqual(128);
	});

	it("points `main` at something the build emits", () => {
		expect(manifest.main).toBe("./out/extension.js");
		// Not the file itself: it is gitignored, and a test that needed a build to
		// pass would fail on a clean checkout. What is checked is that the compiler
		// is pointed at the source it names.
		expect(read("src/extension.ts")).toContain("export function activate");
		// The build config narrows the base one rather than redeclaring it, so the
		// output directory is read from where it is actually set.
		const build = JSON.parse(read("tsconfig.build.json")) as { extends: string };
		expect(build.extends).toBe("./tsconfig.json");
		const base = JSON.parse(read("tsconfig.json")) as { compilerOptions: { outDir: string } };
		// Written without the leading dot, which `main` has: both name `out/`.
		expect(base.compilerOptions.outDir.replace(/^\.\//, "")).toBe("out");
	});

	describe("what ends up in the package", () => {
		const lines = read(".vscodeignore")
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line.length > 0 && !line.startsWith("#"));
		const allowed = lines.filter((line) => line.startsWith("!")).map((line) => line.slice(1));

		it("leaves everything out before letting anything in", () => {
			// An allowlist, and the order matters: the first line has to exclude the
			// repository, or the negations below it are exceptions to nothing. Written
			// the other way round, a file added to this repository ships by default
			// and the first anyone hears of it is that it is on the Marketplace.
			expect(lines[0]).toBe("**");
			expect(lines.slice(1).every((line) => line.startsWith("!"))).toBe(true);
		});

		it("lets in what the listing and the editor need, and names each one", () => {
			// Each of these is referenced by something: three by the gallery, one by
			// the manifest, one by `main`.
			expect(allowed).toEqual([
				"package.json",
				"README.md",
				"CHANGELOG.md",
				"LICENSE",
				manifest.icon,
				"out/**/*.js",
			]);
		});

		// What is actually inside the archive is checked by `scripts/verify-package.mjs`
		// after it is built. A pattern cannot answer it: `out/**/*.js` says nothing
		// about whether `out/test/` exists on the machine that packaged it.
	});

	it("bundles no dependencies it does not have", () => {
		// Everything under `dependencies` is copied into the package. This extension
		// has none, and the day it does is the day that should be noticed.
		expect(manifest).not.toHaveProperty("dependencies");
	});

	it("says what changed, under the version it is about to publish", () => {
		// A whole line, not a prefix of one: `## 0.1.0` is contained in `## 0.1.01`.
		const headings = read("CHANGELOG.md")
			.split("\n")
			.filter((line) => line.startsWith("## "));
		expect(headings).toContain(`## ${manifest.version}`);
		// And it is the one at the top, so the notes being read are this release's.
		expect(headings[0]).toBe(`## ${manifest.version}`);
	});
});

interface Step {
	readonly name?: string;
	readonly id?: string;
	readonly run?: string;
	readonly uses?: string;
	readonly with?: Record<string, unknown>;
	readonly env?: Record<string, string>;
	readonly if?: string;
	readonly "continue-on-error"?: boolean;
}
interface Job {
	readonly steps: readonly Step[];
	readonly if?: string;
	readonly environment?: string;
	readonly permissions?: Record<string, string>;
	readonly needs?: string | readonly string[];
}
interface Workflow {
	readonly on: Record<string, unknown>;
	readonly permissions?: Record<string, string>;
	readonly concurrency?: { readonly group: string; readonly "cancel-in-progress": boolean };
	readonly jobs: Record<string, Job>;
}

describe("what the workflows do", () => {
	// Parsed, not matched. Indentation and a count of mentions pass against a secret
	// moved to another step, a trigger added beside the one that was checked, and a
	// step turned off with `if: false`.
	const ci = parse(read(".github/workflows/ci.yml")) as Workflow;
	const release = parse(read(".github/workflows/release.yml")) as Workflow;
	const commands = (job: Job) =>
		job.steps
			.filter((step) => step.if === undefined && step["continue-on-error"] !== true)
			.map((step) => step.run ?? "")
			.filter((run) => run.length > 0);
	const secretsIn = (value: unknown): string[] =>
		[...JSON.stringify(value ?? null).matchAll(/secrets\.(\w+)/g)].map((match) => match[1] ?? "");

	it("holds no publishing secret at all", () => {
		// There is nothing to hold. The credential is the run: GitHub signs a token
		// saying which repository, which workflow file and which environment asked,
		// and the Marketplace trades it for one that lasts fifteen minutes against a
		// policy on the publisher. Nothing is stored, so nothing expires with a person
		// or leaks out of a log. A secret appearing here again is a step backwards.
		expect(secretsIn(release)).toEqual([]);
		expect(secretsIn(ci)).toEqual([]);
	});

	it("asks for the identity token in the gated job, and nowhere else", () => {
		// `id-token: write` is the right to speak as this repository. The build job
		// runs everything in this repository and must not have it; the publish job
		// does nothing but publish and is the only one that does.
		const publish = release.jobs["publish"] as Job;
		expect(publish.permissions).toEqual({ contents: "read", "id-token": "write" });
		const build = release.jobs["build"] as Job;
		expect(build.permissions?.["id-token"]).toBeUndefined();
		for (const job of Object.values(ci.jobs)) {
			expect(job.permissions?.["id-token"]).toBeUndefined();
		}
	});

	it("publishes through the policy rather than through a token", () => {
		const publish = release.jobs["publish"] as Job;
		const publishing = commands(publish).find((run) => run.includes("--packagePath"));
		expect(publishing).toContain("--oidc");
		// Pinned to the exact version that speaks it: `--oidc` does not exist before
		// vsce 4, and an unpinned install would decide at release time.
		expect(commands(publish).join("\n")).toMatch(/@vscode\/vsce@\d+\.\d+\.\d+/);
	});

	it("approves a finished package rather than a tag", () => {
		// The gate is what a person is asked to agree to. On one job it opens before
		// anything is built, so they approve a commit and authorise whatever comes out
		// of it. Split, they approve a file that already exists and can be looked at.
		const gated = Object.entries(release.jobs).filter(([, job]) => job.environment !== undefined);
		expect(gated).toHaveLength(1);
		const [name, job] = gated[0] as [string, Job];
		expect(job.environment).toBe("marketplace");
		// It builds nothing: it takes what the ungated job produced. Both spellings,
		// because the repository's own packaging command is the likelier one to creep
		// back in here.
		for (const run of commands(job)) {
			expect(run).not.toContain("vsce package");
			expect(run).not.toContain("npm run package");
		}
		const download = job.steps.find((step) =>
			step.uses?.startsWith("actions/download-artifact"),
		);
		expect(download).toBeDefined();
		// A step carrying a condition is a step that may not run.
		expect(download?.if).toBeUndefined();
		// Into a directory of its own. Unpacked over the working directory, anything
		// that arrived beside the package lands where npm will later read it.
		expect(download?.with?.["path"]).toBe("package");
		const builder = Object.entries(release.jobs).find(([other]) => other !== name)?.[1];
		expect(builder?.environment).toBeUndefined();
		expect([job.needs ?? []].flat()).toContain(
			Object.keys(release.jobs).find((other) => other !== name),
		);
	});

	it("publishes the file it checked, identified by what it contains", () => {
		const publish = Object.values(release.jobs).find((job) => job.environment !== undefined);
		const run = commands(publish as Job).join("\n");
		// The digest is what ties the approved artifact to the published one: an
		// artifact name is a label and can be rewritten.
		expect(run).toContain("sha256sum --check --strict");
		expect(run).toContain("--packagePath");
		expect(run).toContain(PACKAGE);
		// And the artifact is required to be that one file, alone and not a link.
		expect(run).toContain("-L package/eden-ai.vsix");
	});

	it("builds, checks and opens the package before anyone is asked to approve it", () => {
		const builder = Object.values(release.jobs).find((job) => job.environment === undefined);
		const run = commands(builder as Job);
		for (const command of ["npm ci", "npm run typecheck", "npm test", "npm run package"]) {
			expect(
				run.some((one) => one.includes(command)),
				`${command} is missing from the release build`,
			).toBe(true);
		}
		// And the package is opened and read, because everything above it checked the
		// working tree rather than the file that will be published from it.
		expect(run.some((one) => one.includes("verify-package"))).toBe(true);
	});

	it("releases on a tag and on nothing else at all", () => {
		expect(Object.keys(release.on)).toEqual(["push"]);
		expect(release.on["push"]).toEqual({ tags: ["v*"] });
	});

	it("refuses a tag that was never on the default branch", () => {
		// Everything else in the release is read out of the tagged commit: the tests,
		// the manifest, the changelog and the workflow itself. Three strings from one
		// commit agreeing with each other is not review. The one fact that comes from
		// outside it is whether the branch everyone reviews can reach it.
		const builder = Object.values(release.jobs).find((job) => job.environment === undefined);
		const run = commands(builder as Job).join("\n");
		expect(run).toContain("merge-base");
		// Ancestry needs history, and a checkout is shallow unless it is told not to.
		const checkout = (builder as Job).steps.find((step) =>
			step.uses?.startsWith("actions/checkout"),
		);
		expect(checkout?.with?.["fetch-depth"]).toBe(0);
	});

	it("refuses to carry forward a digest it did not read", () => {
		// `echo "sha=$(sha256sum ...)"` reports what echo did, not what the hasher
		// did: a failed read leaves a step that succeeded and an output that is
		// empty, and the first anyone would hear of it is a check after approval.
		const build = release.jobs["build"] as Job;
		const digest = build.steps.find((step) => step.id === "digest");
		expect(digest?.run).toContain("set -euo pipefail");
		expect(digest?.run).toMatch(/\[0-9a-f\]\{64\}/);
	});

	it("does not let two releases of one version race", () => {
		expect(release.concurrency?.["cancel-in-progress"]).toBe(false);
		// Cancelling the second would leave a half-published version behind; queuing
		// it means the second one finds the number already spent and says so.
		expect(release.concurrency?.group).toContain("github.ref");
	});

	it("treats a deleted tag as nothing to publish", () => {
		// The condition itself, and its polarity. A substring search anywhere in the
		// file passes just as well on the opposite condition.
		expect(release.jobs["build"]?.if).toBe("${{ !github.event.deleted }}");
	});

	it("does each thing in the order that makes it mean anything", () => {
		// Presence is not order. Reading the package before building it, or publishing
		// before checking what is about to go out, satisfies every test that only asks
		// whether a command is somewhere in the list.
		const build = commands(release.jobs["build"] as Job);
		const at = (needle: string) => build.findIndex((run) => run.includes(needle));
		expect(at("npm test")).toBeLessThan(at("npm run package"));
		expect(at("npm run package")).toBeLessThan(at("verify-package"));
		expect(at("verify-package")).toBeLessThan(at("sha256sum"));

		const publish = commands(release.jobs["publish"] as Job);
		const checked = publish.findIndex((run) => run.includes("sha256sum --check"));
		const published = publish.findIndex((run) => run.includes("--packagePath"));
		expect(checked).toBeGreaterThanOrEqual(0);
		expect(published).toBeGreaterThan(checked);
		// And the last thing before the token is spent is that same check again, not
		// an install three steps earlier.
		expect(publish[published]).toContain("sha256sum --check");
	});

	it("runs the same checks on a change, and packages there too", () => {
		const run = commands(ci.jobs["check"] as Job);
		for (const command of ["npm ci", "npm run typecheck", "npm test", "npm run package"]) {
			expect(run.some((one) => one.includes(command))).toBe(true);
		}
		expect(run.some((one) => one.includes("verify-package"))).toBe(true);
	});

	it("pins every action to a commit, not to a name that can move", () => {
		// A tag is a label the action's owner can repoint at any time, so `@v4` is a
		// standing agreement to run whatever that account publishes next, in a job
		// that holds the right to publish under the company's name. The compliance
		// scanner treats a bare tag as high severity, and it is right to.
		for (const [file, workflow] of [
			[".github/workflows/ci.yml", ci],
			[".github/workflows/release.yml", release],
		] as const) {
			const raw = read(file);
			const used = Object.values(workflow.jobs).flatMap((job) =>
				job.steps.map((step) => step.uses).filter((one): one is string => one !== undefined),
			);
			expect(used.length).toBeGreaterThan(0);
			for (const uses of used) {
				expect(uses, `${file} runs ${uses}`).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
				// And the version it corresponds to is written beside it, because a
				// line of hexadecimal tells a reader nothing about what it pins.
				expect(raw).toMatch(new RegExp(`${uses.replace("/", "\\/")} # v\\d`));
			}
		}
	});

	it("gives every path an owner", () => {
		// A pull request nobody is asked to review is one that waits for somebody to
		// notice it. The team has to have access to the repository, which is a
		// setting rather than a file: GitHub ignores a code owner that does not.
		const owners = read(".github/CODEOWNERS")
			.split("\n")
			.filter((line) => line.trim().length > 0 && !line.startsWith("#"))
			.map((line) => line.trim().split(/\s+/));
		expect(owners).toHaveLength(1);
		expect(owners[0]).toEqual(["*", "@edenai/engineering"]);
	});

	it("watches its own dependencies and its own actions", () => {
		// Required by the organisation's compliance scanner, and worth having anyway:
		// the actions are referenced by movable major tags, so this is what keeps them
		// from drifting without anyone looking.
		const dependabot = parse(read(".github/dependabot.yml")) as {
			version: number;
			updates: { "package-ecosystem": string }[];
		};
		expect(dependabot.version).toBe(2);
		expect(dependabot.updates.map((one) => one["package-ecosystem"]).sort()).toEqual([
			"github-actions",
			"npm",
		]);
	});

	it("asks for no more of the repository than it reads", () => {
		for (const workflow of [ci, release]) {
			expect(workflow.permissions).toEqual({ contents: "read" });
			for (const [name, job] of Object.entries(workflow.jobs)) {
				// One job widens this, and only in the one direction it needs: the
				// right to be vouched for, never the right to write anything here.
				const allowed =
					name === "publish" && workflow === release
						? { contents: "read", "id-token": "write" }
						: { contents: "read" };
				expect(job.permissions ?? { contents: "read" }).toEqual(allowed);
			}
		}
	});

	it("leaves no checked-out credentials behind for a later step", () => {
		for (const workflow of [ci, release]) {
			for (const job of Object.values(workflow.jobs)) {
				for (const step of job.steps) {
					if (step.uses?.startsWith("actions/checkout")) {
						expect(step.with?.["persist-credentials"]).toBe(false);
					}
				}
			}
		}
	});
});

describe("what the editor is given", () => {
	const source = read("src/extension.ts");
	const registered = [...source.matchAll(/registerCommand\(\s*"([^"]+)"/g)].map(
		(match) => match[1],
	);
	const contributed = manifest.contributes.commands.map((command) => command.command);

	it("registers every command it contributes, and contributes every one it registers", () => {
		// A contributed command with nothing behind it appears in the palette and
		// fails when it is run. One registered but not contributed cannot be found at
		// all. Both package without a word.
		expect([...registered].sort()).toEqual([...contributed].sort());
	});

	it("names a management command the editor can actually run", () => {
		// The editor puts this behind the gear in the Language Models view. Pointing
		// it at a command that does not exist is a dead button.
		const [provider] = manifest.contributes.languageModelChatProviders;
		expect(provider?.vendor).toBe("edenai");
		expect(contributed).toContain(provider?.managementCommand);
		expect(source).toContain(`registerLanguageModelChatProvider(VENDOR`);
	});

	it("activates on the vendor it registers", () => {
		// The provider is registered on activation, so the editor has to be told to
		// activate when something asks for that vendor.
		expect(manifest.activationEvents).toEqual([
			`onLanguageModelChatProvider:${manifest.contributes.languageModelChatProviders[0]?.vendor}`,
		]);
	});

	it("declares every setting the code reads", () => {
		// A setting read but not contributed has no default, no description and no
		// entry in the settings editor: it exists only for whoever read the source.
		const declared = Object.keys(manifest.contributes.configuration.properties);
		const state = read("src/host/state.ts");
		const section = /CONFIG_SECTION = "([^"]+)"/.exec(state)?.[1];
		// The section is named by the same shape of constant, and it is not a key.
		const keys = [...state.matchAll(/CONFIG_(?!SECTION)[A-Z]+ = "([^"]+)"/g)].map(
			(match) => match[1],
		);
		expect(section).toBe("edenai");
		for (const key of keys) {
			expect(declared).toContain(`${section}.${key}`);
		}
		expect(declared).toHaveLength(keys.length);
	});
});
