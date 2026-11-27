import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	CatalogSource,
	EuropeanAvailability,
	GatewayScope,
	ManageUi,
	ModelDescriptor,
	Region,
} from "../core/contracts";
import { GatewayFailure } from "../core/failure";
import { chooseModels, manage } from "../host/manage";

/** A scripted editor: each call takes the next scripted answer. */
interface Options {
	readonly title: string;
	readonly placeHolder: string;
}

function ui(script: {
	picks?: unknown[];
	keys?: (string | undefined)[];
	/** One entry per multi-select: the labels to tick, or undefined to dismiss it. */
	many?: (readonly string[] | undefined)[];
	/** Runs while the multi-select is open, as a second window or a hand edit would. */
	whilePicking?: () => void | Promise<void>;
	/**
	 * The same, for a menu: these stay open as long as the user leaves them open.
	 * Told which menu it is, counted from one, because the flow opens two and a hook
	 * that fired on both would move the setting before the second one reads it.
	 */
	whileChoosing?: (opened: number) => void | Promise<void>;
}) {
	const picks = [...(script.picks ?? [])];
	const keys = [...(script.keys ?? [])];
	const many = [...(script.many ?? [])];
	const offered: unknown[][] = [];
	const offeredMany: { label: string; description?: string; picked?: boolean }[][] = [];
	const optionsMany: Options[] = [];
	const spy: ManageUi & {
		offered: unknown[][];
		offeredMany: { label: string; description?: string; picked?: boolean }[][];
		optionsMany: Options[];
	} = {
		offered,
		offeredMany,
		optionsMany,
		async pick(items) {
			offered.push([...items]);
			await script.whileChoosing?.(offered.length);
			const next = picks.shift();
			if (next === undefined) {
				return undefined; // the script ran out: the user dismissed the menu
			}
			// A script names the action it wants; the flow is what maps it to an item.
			const found = items.find((item) => JSON.stringify(item).includes(String(next)));
			if (found === undefined) {
				// Returning undefined here would let a test pass by dismissal, which is
				// how a menu that lost an item goes unnoticed.
				throw new Error(`nothing in the menu answers to ${String(next)}`);
			}
			return found;
		},
		async pickMany(items, options) {
			offeredMany.push([...items]);
			optionsMany.push(options);
			await script.whilePicking?.();
			const next = many.shift();
			if (next === undefined) {
				return undefined;
			}
			// By id, not by label: two routed names can share a display name, and a
			// script that matched labels could tick a row it did not mean, or count a
			// missing answer as found.
			return next.map((wanted) => {
				const matches = items.filter((item) => identify(item) === wanted);
				if (matches.length !== 1) {
					throw new Error(`${matches.length} rows answer to ${wanted}`);
				}
				return matches[0] as (typeof items)[number];
			});
		},
		async askForKey() {
			return keys.shift();
		},
		info: vi.fn(),
		warn: vi.fn(),
	};
	return spy;
}

/** What a row stores, which is the id when it has one and the label otherwise. */
function identify(item: { readonly label: string }): string {
	return (item as { readonly id?: string }).id ?? item.label;
}

function credentials(initial: { key?: string; failing?: boolean } = {}) {
	let stored = initial.key;
	return {
		store: () => stored,
		hasCredential: vi.fn(async () => {
			if (initial.failing) {
				throw new Error("secure storage unavailable");
			}
			return stored !== undefined;
		}),
		storeCredential: vi.fn(async (key: string) => {
			stored = key;
		}),
		clearCredential: vi.fn(async () => {
			stored = undefined;
		}),
		read: () => stored,
	};
}

function regionPreference(current: { region: Region; malformed: boolean }) {
	return {
		currentRegion: () => current,
		setRegion: vi.fn(async (region: Region) => {
			current = { region, malformed: false };
		}),
	};
}

function selectionStore(initial: readonly string[] = []) {
	let ids = initial;
	return {
		selectedIds: () => ids,
		setSelectedIds: vi.fn(async (next: readonly string[]) => {
			ids = next;
		}),
		read: () => ids,
	};
}

function model(
	id: string,
	family = "test",
	name = id,
	servedInEurope: EuropeanAvailability = "yes",
): ModelDescriptor {
	return {
		id,
		name,
		family,
		version: "1",
		maxInputTokens: 100_000,
		maxOutputTokens: 8_000,
		toolCalling: true,
		imageInput: false,
		servedInEurope,
	};
}

const CATALOGUE = [model("alpha", "zeta"), model("beta", "acme"), model("gamma", "zeta")];

function catalogOf(models: readonly ModelDescriptor[] = CATALOGUE): CatalogSource & {
	scopes: GatewayScope[];
} {
	const scopes: GatewayScope[] = [];
	return {
		scopes,
		async list(scope) {
			scopes.push(scope);
			return models;
		},
	};
}

/** Everything the flow needs, with the pieces a test does not care about defaulted. */
function deps(options: {
	ui: ManageUi;
	credentials?: ReturnType<typeof credentials>;
	region?: ReturnType<typeof regionPreference>;
	selection?: ReturnType<typeof selectionStore>;
	catalog?: CatalogSource;
}) {
	const region = options.region ?? regionPreference({ region: "global", malformed: false });
	return {
		credentials: options.credentials ?? credentials(),
		region,
		selection: options.selection ?? selectionStore(),
		catalog: options.catalog ?? catalogOf(),
		// Follows the preference, as the real one does. A fixed scope would let a test
		// about which host is named pass against a mismatch it created itself.
		scope: (): GatewayScope => {
			const current = region.currentRegion().region;
			return {
				region: current,
				baseUrl:
					current === "eu" ? "https://api.eu.edenai.run" : "https://api.edenai.run",
			};
		},
		ui: options.ui,
	};
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.useRealTimers());

describe("management flow", () => {
	it("changes nothing when the user dismisses the menu", async () => {
		const creds = credentials();
		const region = regionPreference({ region: "global", malformed: false });
		const selection = selectionStore(["alpha"]);
		await manage(deps({ credentials: creds, region, selection, ui: ui({}) }));
		expect(creds.storeCredential).not.toHaveBeenCalled();
		expect(creds.clearCredential).not.toHaveBeenCalled();
		expect(region.setRegion).not.toHaveBeenCalled();
		expect(selection.setSelectedIds).not.toHaveBeenCalled();
	});

	it("stores a key with its surrounding whitespace removed", async () => {
		const creds = credentials();
		const editor = ui({ picks: ["setKey"], keys: ["  sk-test-value \n"], many: [["alpha"]] });
		await manage(deps({ credentials: creds, ui: editor }));
		expect(creds.storeCredential).toHaveBeenCalledWith("sk-test-value");
		expect(editor.info).toHaveBeenCalled();
	});

	it("says nothing was saved when the key box comes back empty", async () => {
		const creds = credentials();
		const editor = ui({ picks: ["setKey"], keys: ["   "] });
		await manage(deps({ credentials: creds, ui: editor }));
		expect(creds.storeCredential).not.toHaveBeenCalled();
		expect(editor.warn).toHaveBeenCalled();
		expect(editor.info).not.toHaveBeenCalled();
	});

	it("does not offer to remove a key that is not there", async () => {
		const editor = ui({});
		await manage(deps({ ui: editor }));
		expect(JSON.stringify(editor.offered[0])).not.toContain("clearKey");
	});

	it("keeps the region action reachable when secure storage fails", async () => {
		const editor = ui({ picks: ["setRegion", "eu"] });
		const region = regionPreference({ region: "global", malformed: false });
		await manage(deps({ credentials: credentials({ failing: true }), region, ui: editor }));
		expect(editor.warn).toHaveBeenCalled();
		expect(region.setRegion).toHaveBeenCalledWith("eu");
	});

	it("repairs an unreadable region setting even when the user picks the fallback", async () => {
		// The trap: "EU" resolves to global, so marking Global as current would make
		// selecting Global a no-op and leave the broken value in place forever.
		const region = regionPreference({ region: "global", malformed: true });
		const editor = ui({ picks: ["setRegion", "global"] });
		await manage(deps({ credentials: credentials({ key: "k" }), region, ui: editor }));
		expect(region.setRegion).toHaveBeenCalledWith("global");
	});

	it("says what the switch does to a conversation already open", async () => {
		// The one thing a user cannot find out any other way. The editor hands the
		// whole conversation back on every turn, so continuing a chat begun in Europe
		// sends what was said there to the host they just moved to. Said at the moment
		// they switch, which is the only moment it is of any use to them.
		const region = regionPreference({ region: "global", malformed: false });
		const editor = ui({ picks: ["setRegion", "eu"] });
		await manage(deps({ credentials: credentials({ key: "k" }), region, ui: editor }));
		expect(editor.info).toHaveBeenCalledWith(expect.stringContaining("already open"));
	});

	it("writes the region the user picked, not the one in force when the menu opened", async () => {
		// A menu stays open as long as the user leaves it open. Another window, or
		// settings sync, can move the region in that time. Comparing the pick against
		// the value from before the menu opened turns an explicit choice of Europe
		// into a no-op, and leaves the user on the host they just chose to leave.
		const region = regionPreference({ region: "eu", malformed: false });
		const editor = ui({
			picks: ["setRegion", "eu"],
			// On the region menu itself, once it has read what is in force.
			whileChoosing: (opened) => {
				if (opened === 2) {
					void region.setRegion("global");
				}
			},
		});
		await manage(deps({ credentials: credentials({ key: "k" }), region, ui: editor }));
		expect(region.setRegion).toHaveBeenLastCalledWith("eu");
		expect(region.currentRegion().region).toBe("eu");
	});

	it("writes nothing when the region picked is the one already in force", async () => {
		const region = regionPreference({ region: "eu", malformed: false });
		const editor = ui({ picks: ["setRegion", "eu"] });
		await manage(deps({ credentials: credentials({ key: "k" }), region, ui: editor }));
		expect(region.setRegion).not.toHaveBeenCalled();
	});

	it("marks nothing as current while the setting is unreadable", async () => {
		const editor = ui({ picks: ["setRegion"] });
		await manage(
			deps({
				credentials: credentials({ key: "k" }),
				region: regionPreference({ region: "global", malformed: true }),
				ui: editor,
			}),
		);
		expect(JSON.stringify(editor.offered[1])).not.toContain("Current");
	});

	it("forgets the key when asked", async () => {
		const creds = credentials({ key: "sk-old" });
		const editor = ui({ picks: ["clearKey"] });
		await manage(deps({ credentials: creds, ui: editor }));
		expect(creds.clearCredential).toHaveBeenCalled();
		expect(creds.read()).toBeUndefined();
	});

	it("shows in the menu how many models are chosen", async () => {
		const editor = ui({});
		await manage(
			deps({
				credentials: credentials({ key: "k" }),
				selection: selectionStore(["alpha", "beta"]),
				ui: editor,
			}),
		);
		const item = (editor.offered[0] ?? []).find((entry) =>
			JSON.stringify(entry).includes("chooseModels"),
		) as { description?: string } | undefined;
		expect(item?.description).toBe("2 chosen");
	});

	it("goes straight to the model choice once a key has been stored", async () => {
		// A key on its own shows nothing: the picker stays empty until something is
		// chosen. Making the user go and find a second command for that is a trap.
		const editor = ui({ picks: ["setKey"], keys: ["sk-test"], many: [["alpha"]] });
		const selection = selectionStore();
		await manage(deps({ selection, ui: editor }));
		expect(selection.setSelectedIds).toHaveBeenCalledWith(["alpha"]);
	});
});

describe("choosing models", () => {
	it("does not ask the host for anything without a key", async () => {
		const editor = ui({ many: [["alpha"]] });
		const catalog = catalogOf();
		await chooseModels(deps({ ui: editor, catalog }));
		expect(catalog.scopes).toEqual([]);
		expect(editor.warn).toHaveBeenCalled();
		expect(editor.offeredMany).toEqual([]);
	});

	it("ticks what is already chosen", async () => {
		const editor = ui({ many: [["alpha"]] });
		await chooseModels(
			deps({
				credentials: credentials({ key: "k" }),
				selection: selectionStore(["beta"]),
				ui: editor,
			}),
		);
		const offered = editor.offeredMany[0] ?? [];
		expect(offered.find((item) => item.label === "beta")?.picked).toBe(true);
		expect(offered.find((item) => item.label === "alpha")?.picked).toBe(false);
	});

	it("puts what is already chosen at the top", async () => {
		// Reviewing a choice means seeing it, and it is three lines out of five hundred
		// and fifty-five.
		const editor = ui({ many: [["gamma"]] });
		await chooseModels(
			deps({
				credentials: credentials({ key: "k" }),
				selection: selectionStore(["gamma"]),
				ui: editor,
			}),
		);
		expect((editor.offeredMany[0] ?? []).map((item) => item.label)).toEqual([
			"gamma",
			"beta",
			"alpha",
		]);
	});

	it("groups the rest by provider so that several hundred entries can be read", async () => {
		// The host lists in an order of its own, which reads as no order at all once
		// there are five hundred of them.
		const editor = ui({ many: [[]] });
		await chooseModels(deps({ credentials: credentials({ key: "k" }), ui: editor }));
		expect((editor.offeredMany[0] ?? []).map((item) => item.label)).toEqual([
			"beta",
			"alpha",
			"gamma",
		]);
	});

	it("stores exactly what was ticked", async () => {
		const editor = ui({ many: [["alpha", "gamma"]] });
		const selection = selectionStore(["beta"]);
		await chooseModels(deps({ credentials: credentials({ key: "k" }), selection, ui: editor }));
		expect(selection.read()).toEqual(["alpha", "gamma"]);
		expect(editor.info).toHaveBeenCalled();
	});

	it("keeps a chosen model this host does not list, while writing a real change", async () => {
		// The European host serves a subset. Reviewing the choice there must not throw
		// away the models only the global host serves, or a region switch is a trap.
		// The change is real on purpose: accepting an unchanged picker writes nothing,
		// so it would prove nothing about what a write preserves.
		const editor = ui({ many: [["beta"]] });
		const selection = selectionStore(["alpha", "global-only"]);
		await chooseModels(deps({ credentials: credentials({ key: "k" }), selection, ui: editor }));
		expect([...selection.read()].sort()).toEqual(["beta", "global-only"]);
		expect(editor.info).toHaveBeenCalledWith(expect.stringContaining("1 of your 2"));
	});

	it("asks no host for a list while the region setting names none", async () => {
		// The same refusal the provider makes, in the place the user is most likely
		// to be when the setting is broken: the command that repairs it is one menu
		// away, and listing from a host they did not choose would hide the problem.
		const editor = ui({ many: [["alpha"]] });
		const catalog = catalogOf();
		await chooseModels(
			deps({
				credentials: credentials({ key: "k" }),
				region: regionPreference({ region: "global", malformed: true }),
				catalog,
				ui: editor,
			}),
		);
		expect(catalog.scopes).toEqual([]);
		expect(editor.offeredMany).toEqual([]);
		expect(editor.warn).toHaveBeenCalledWith(expect.stringContaining("edenai.region"));
	});

	describe("choosing on one host for the other", () => {
		const MIXED = [
			model("served", "acme", "served", "yes"),
			model("refused", "acme", "refused", "no"),
			model("silent", "acme", "silent", "unknown"),
		];

		it("marks what Europe will not serve, while the global host is in force", async () => {
			// The list drops from 555 to 245 on the switch. Someone who ticked forty
			// models and finds twelve has no way to know why, unless they were told
			// while they were ticking.
			const editor = ui({ many: [[]] });
			await chooseModels(
				deps({ credentials: credentials({ key: "k" }), catalog: catalogOf(MIXED), ui: editor }),
			);
			const rows = new Map(
				(editor.offeredMany[0] ?? []).map((item) => [
					identify(item),
					(item as { detail?: string }).detail ?? "",
				]),
			);
			expect(rows.get("refused")).toContain("not in Europe");
			// Said of neither the ones Europe serves nor the ones we could not read.
			expect(rows.get("served")).not.toContain("Europe");
			expect(rows.get("silent")).not.toContain("Europe");
		});

		it("says nothing about Europe while Europe is the host", async () => {
			// It lists what it serves, so the mark would be on every row and would
			// mean nothing. The one row we could not read stays unmarked too: it is
			// listed here, which settles it better than its own record does.
			const editor = ui({ many: [[]] });
			await chooseModels(
				deps({
					credentials: credentials({ key: "k" }),
					region: regionPreference({ region: "eu", malformed: false }),
					catalog: catalogOf(MIXED),
					ui: editor,
				}),
			);
			for (const item of editor.offeredMany[0] ?? []) {
				expect((item as { detail?: string }).detail ?? "").not.toContain("Europe");
			}
		});

		it("counts them once the choice is made", async () => {
			const editor = ui({ many: [["served", "refused"]] });
			await chooseModels(
				deps({ credentials: credentials({ key: "k" }), catalog: catalogOf(MIXED), ui: editor }),
			);
			expect(editor.info).toHaveBeenCalledWith(
				expect.stringContaining("1 of them is not served in Europe"),
			);
		});

		it("says nothing of the sort when every choice travels", async () => {
			const editor = ui({ many: [["served"]] });
			await chooseModels(
				deps({ credentials: credentials({ key: "k" }), catalog: catalogOf(MIXED), ui: editor }),
			);
			expect(editor.info).toHaveBeenCalledWith(expect.not.stringContaining("Europe"));
		});
	});

	it("changes nothing when the choice is dismissed", async () => {
		const editor = ui({});
		const selection = selectionStore(["beta"]);
		await chooseModels(deps({ credentials: credentials({ key: "k" }), selection, ui: editor }));
		expect(selection.setSelectedIds).not.toHaveBeenCalled();
		expect(selection.read()).toEqual(["beta"]);
	});

	it("accepts an empty choice as a choice", async () => {
		// Unticking everything is a state the user is allowed to be in, and it has to
		// be stored, not quietly ignored.
		const editor = ui({ many: [[]] });
		const selection = selectionStore(["beta"]);
		await chooseModels(deps({ credentials: credentials({ key: "k" }), selection, ui: editor }));
		expect(selection.read()).toEqual([]);
		expect(editor.info).toHaveBeenCalled();
	});

	it("reports a rejected key instead of throwing out of the command", async () => {
		const editor = ui({ many: [["alpha"]] });
		const failing: CatalogSource = {
			list: () => Promise.reject(new GatewayFailure("unauthorized", "the key was rejected")),
		};
		await expect(
			chooseModels(deps({ credentials: credentials({ key: "k" }), catalog: failing, ui: editor })),
		).resolves.toBeUndefined();
		expect(editor.warn).toHaveBeenCalledWith(expect.stringContaining("rejected"));
		expect(editor.offeredMany).toEqual([]);
	});

	it("gives up on a host that never answers at all", async () => {
		// A source that ignores the signal is the case an abort cannot handle on its
		// own: without a bounded wait the command sits there with nothing on screen.
		vi.useFakeTimers();
		const editor = ui({ many: [["alpha"]] });
		const hanging: CatalogSource = { list: () => new Promise(() => undefined) };
		const pending = chooseModels(
			deps({ credentials: credentials({ key: "k" }), catalog: hanging, ui: editor }),
		);
		await vi.advanceTimersByTimeAsync(19_999);
		expect(editor.warn).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await expect(pending).resolves.toBeUndefined();
		expect(editor.warn).toHaveBeenCalled();
		expect(editor.offeredMany).toEqual([]);
	});

	it("tells the host to stop when it gives up", async () => {
		// The other half: the wait ends for the user, and the request it was waiting
		// on is released rather than left running.
		vi.useFakeTimers();
		let aborted = false;
		const hanging: CatalogSource = {
			list: (_scope, signal) =>
				new Promise(() => {
					signal.addEventListener("abort", () => void (aborted = true));
				}),
		};
		const pending = chooseModels(
			deps({ credentials: credentials({ key: "k" }), catalog: hanging, ui: ui({}) }),
		);
		await vi.advanceTimersByTimeAsync(20_000);
		await pending;
		expect(aborted).toBe(true);
	});

	it("merges with a choice made elsewhere while the picker was open", async () => {
		// Another window, a settings sync, a hand edit. The ticks were drawn minutes
		// ago, so writing the whole list back would quietly undo everything since.
		const selection = selectionStore(["alpha"]);
		const editor = ui({
			many: [["alpha", "beta"]],
			whilePicking: () => void selection.setSelectedIds(["alpha", "gamma"]),
		});
		await chooseModels(deps({ credentials: credentials({ key: "k" }), selection, ui: editor }));
		// beta was ticked here, gamma arrived from elsewhere, neither is lost.
		expect([...selection.read()].sort()).toEqual(["alpha", "beta", "gamma"]);
	});

	it("removes only what was actually unticked", async () => {
		const selection = selectionStore(["alpha", "beta"]);
		const editor = ui({
			many: [["alpha"]],
			whilePicking: () => void selection.setSelectedIds(["alpha", "beta", "gamma"]),
		});
		await chooseModels(deps({ credentials: credentials({ key: "k" }), selection, ui: editor }));
		expect([...selection.read()].sort()).toEqual(["alpha", "gamma"]);
	});

	it("does not bring back a tick the other writer removed", async () => {
		// The user left alpha ticked and added beta; somewhere else alpha was dropped.
		// Leaving a tick alone is not an instruction to keep it: only what the user
		// changed is written.
		const selection = selectionStore(["alpha"]);
		const editor = ui({
			many: [["alpha", "beta"]],
			whilePicking: () => void selection.setSelectedIds([]),
		});
		await chooseModels(deps({ credentials: credentials({ key: "k" }), selection, ui: editor }));
		expect(selection.read()).toEqual(["beta"]);
	});

	it("writes nothing when the other writer already made the same change", async () => {
		// Two windows, one change. The second write would only normalise a setting
		// whose membership is already right.
		const selection = selectionStore(["alpha"]);
		const editor = ui({
			many: [["alpha", "beta"]],
			whilePicking: () => void selection.setSelectedIds(["alpha", "beta"]),
		});
		await chooseModels(deps({ credentials: credentials({ key: "k" }), selection, ui: editor }));
		expect(selection.setSelectedIds).toHaveBeenCalledTimes(1); // the other writer's
	});

	it("names the host that answered, not the one in force when it arrived", async () => {
		// The user switched region while the list was on its way. The rows on screen
		// are the other host's, and labelling them with the new region is a lie about
		// which catalogue is being edited.
		const region = regionPreference({ region: "global", malformed: false });
		const editor = ui({ many: [[]] });
		const catalog: CatalogSource = {
			list: async () => {
				await region.setRegion("eu");
				return CATALOGUE;
			},
		};
		await chooseModels(
			deps({ credentials: credentials({ key: "k" }), region, catalog, ui: editor }),
		);
		expect(editor.optionsMany[0]?.title).toContain("Global");
	});

	it("writes nothing when the picker is accepted unchanged", async () => {
		// Rewriting the setting would also normalise a file the user hand-edited and
		// did not ask us to touch.
		const selection = selectionStore(["alpha"]);
		await chooseModels(
			deps({
				credentials: credentials({ key: "k" }),
				selection,
				ui: ui({ many: [["alpha"]] }),
			}),
		);
		expect(selection.setSelectedIds).not.toHaveBeenCalled();
	});

	it("names the host it is listing", async () => {
		// The two hosts list different things. Editing a choice without knowing which
		// list is on screen is how the European user ticks what Europe does not serve.
		const editor = ui({ many: [[]] });
		await chooseModels(
			deps({
				credentials: credentials({ key: "k" }),
				region: regionPreference({ region: "eu", malformed: false }),
				ui: editor,
			}),
		);
		expect(editor.optionsMany[0]?.title).toContain("Europe");
	});

	it("says what will be kept before anything is accepted", async () => {
		// Said in front of the choice, not after it: "stays chosen" is a surprise if
		// the user only reads it once the picker has closed.
		const editor = ui({ many: [["alpha"]] });
		await chooseModels(
			deps({
				credentials: credentials({ key: "k" }),
				selection: selectionStore(["not-here"]),
				ui: editor,
			}),
		);
		expect(editor.optionsMany[0]?.placeHolder).toContain("1");
	});

	it("shows the id when the display name is not the id", async () => {
		// Two routed names can share a display name, a provider and a shape. The row
		// the user ticks has to say which id it stores.
		const editor = ui({ many: [[]] });
		const catalog = catalogOf([
			model("route-a", "acme", "Shared Name"),
			model("route-b", "acme", "Shared Name"),
		]);
		await chooseModels(
			deps({ credentials: credentials({ key: "k" }), catalog, ui: editor }),
		);
		const descriptions = (editor.offeredMany[0] ?? []).map((item) => item.description);
		expect(descriptions[0]).toContain("route-a");
		expect(descriptions[1]).toContain("route-b");
	});

	it("does not leave a timer running once the list has arrived", async () => {
		// A pending timer keeps the host awake and would abort a request that already
		// finished, which the next caller sharing it would see as a cancellation.
		vi.useFakeTimers();
		await chooseModels(
			deps({ credentials: credentials({ key: "k" }), ui: ui({ many: [["alpha"]] }) }),
		);
		expect(vi.getTimerCount()).toBe(0);
	});
});
