import type {
	CatalogSource,
	CredentialPresence,
	CredentialWriter,
	GatewayScope,
	ManageUi,
	ModelDescriptor,
	ModelSelectionReader,
	ModelSelectionWriter,
	Region,
	RegionPreference,
} from "../core/contracts";
import { GatewayFailure } from "../core/failure";
import { REGION_UNREADABLE, describeRegion } from "../core/region";
import { applySelection } from "../core/selection";

export interface ManageDependencies {
	readonly credentials: CredentialPresence & CredentialWriter;
	readonly region: RegionPreference;
	readonly selection: ModelSelectionReader & ModelSelectionWriter;
	readonly catalog: CatalogSource;
	/** Read per call, so the list always comes from the host in force right now. */
	readonly scope: () => GatewayScope;
	readonly ui: ManageUi;
}

/**
 * How long the model list may take before the command gives up. The user is sitting in
 * front of a menu that opened on their click: a wait with no end is worse than a
 * refusal they can act on.
 */
const LIST_TIMEOUT_MS = 20_000;

type Action = "setKey" | "clearKey" | "setRegion" | "chooseModels";

interface ManageItem {
	readonly label: string;
	readonly description?: string;
	readonly detail?: string;
	readonly action: Action;
}

/**
 * The flow behind the manifest's `managementCommand`. It imports no editor API: every
 * interaction goes through the ManageUi port, so the whole flow is testable as a
 * sequence of answers.
 */
export async function manage(deps: ManageDependencies): Promise<void> {
	const { credentials, region, selection, ui } = deps;

	// A storage failure must not take the region action down with it: those two settings
	// have nothing to do with each other, and the user may be here for the other one.
	let hasKey: boolean | undefined;
	try {
		hasKey = await credentials.hasCredential();
	} catch {
		hasKey = undefined;
		ui.warn("Eden AI could not read secure storage, so the stored key is unknown.");
	}

	const current = region.currentRegion();
	const chosen = selection.selectedIds().length;
	const items: ManageItem[] = [
		{
			label: "$(key) Set API Key",
			description: hasKey === undefined ? "Unknown" : hasKey ? "A key is stored" : "No key stored",
			detail: "Kept in VS Code secure storage, never written to a settings file.",
			action: "setKey",
		},
		{
			label: "$(checklist) Choose Models",
			description: chosen === 0 ? "None chosen" : `${chosen} chosen`,
			detail: "Only the models you choose appear in the chat picker.",
			action: "chooseModels",
		},
		{
			label: "$(globe) Choose Region",
			description: current.malformed
				? "Setting unreadable"
				: current.region === "eu"
					? "Europe"
					: "Global",
			// Not `describeRegion` while the setting is unreadable: it would describe
			// the host the value resolves to, which is a region the user never chose
			// and the row has just said is unknown.
			detail: current.malformed
				? 'The setting holds something that is neither "global" nor "eu". Nothing is sent until it does.'
				: describeRegion(current.region),
			action: "setRegion",
		},
	];
	if (hasKey !== false) {
		items.push({
			label: "$(trash) Remove API Key",
			description: "Forget the stored key",
			action: "clearKey",
		});
	}

	const picked = await ui.pick(items, {
		title: "Eden AI",
		placeHolder: "Manage your key, your models and the region your requests run in",
	});
	if (picked === undefined) {
		return;
	}

	switch (picked.action) {
		case "setKey":
			return setKey(deps);
		case "chooseModels":
			return chooseModels(deps);
		case "clearKey":
			await credentials.clearCredential();
			ui.info("Eden AI key removed.");
			return;
		case "setRegion":
			return setRegion(deps);
	}
}

async function setKey(deps: ManageDependencies): Promise<void> {
	const { credentials, ui } = deps;
	const entered = await ui.askForKey();
	if (entered === undefined) {
		return;
	}
	const key = entered.trim();
	if (key.length === 0) {
		ui.warn("No key entered, nothing was changed.");
		return;
	}
	await credentials.storeCredential(key);
	ui.info("Eden AI key saved to VS Code secure storage.");
	// A key on its own shows nothing: the picker stays empty until something is chosen.
	// Leaving the user to find a second command for that is how a working key looks
	// like a broken extension.
	return chooseModels(deps);
}

/**
 * The visible set, chosen by hand.
 *
 * The global host lists several hundred routed names and the European one a subset of
 * them. There is no small default worth defending: no filter the listing supports comes
 * down to a handful, and a
 * list of names written into this repository is the thing the extension exists to
 * remove. So the user chooses, and the choice is crossed with the listing of the moment.
 */
export async function chooseModels(deps: ManageDependencies): Promise<void> {
	const { credentials, selection, ui } = deps;

	let hasKey: boolean | undefined;
	try {
		hasKey = await credentials.hasCredential();
	} catch {
		hasKey = undefined;
	}
	if (hasKey !== true) {
		// Nothing to list with, so nothing is asked of the host.
		ui.warn(
			hasKey === false
				? "Set your Eden AI API key first: the list of models comes from your account."
				: "Eden AI could not read secure storage, so the model list cannot be read.",
		);
		return;
	}

	// Before any host is asked. The scope below would resolve to the default, which
	// is the one answer a region we could not read must never produce.
	if (deps.region.currentRegion().malformed) {
		ui.warn(REGION_UNREADABLE);
		return;
	}

	// Read once and carried: the region can move while the list is on its way, and
	// everything said about these rows has to name the host that produced them.
	const scope = deps.scope();
	const models = await listModels(deps, scope);
	if (models === undefined) {
		return; // the reason has already been shown
	}

	// What the user is about to see ticked. Everything below is expressed as a change
	// against this, never as a list to write over whatever is there now.
	const before = new Set(selection.selectedIds());
	const listed = new Set(models.map((model) => model.id));
	const unavailable = [...before].filter((id) => !listed.has(id));

	// Chosen first: reviewing a choice means seeing it, and it is a handful of lines out
	// of several hundred. The rest by provider, then by name, because the order the host
	// lists in reads as no order at all once there are five hundred of them.
	const ordered = [...models].sort((left, right) => {
		const byChoice = Number(before.has(right.id)) - Number(before.has(left.id));
		return byChoice !== 0
			? byChoice
			: compare(left.family, right.family) || compare(left.name, right.name);
	});
	const picked = await ui.pickMany(
		ordered.map((model) => toItem(model, before.has(model.id), scope)),
		{
			// Named, because the two hosts list different things and a choice reviewed
			// against the wrong list is a choice made blind.
			title: `Eden AI Models · ${hostLabel(scope)}`,
			placeHolder:
				unavailable.length > 0
					? `Search by name, id or provider. ${count(unavailable.length, "chosen model")} not listed here will be kept.`
					: "Search by name, id or provider. Only what you tick appears in the chat picker.",
		},
	);
	if (picked === undefined) {
		return;
	}

	// The picker may have been open for minutes. Another window, a settings sync or a
	// hand edit can have moved the setting in that time, so what is written is the
	// change the user made, applied to the list as it stands now. Writing back what was
	// on screen would silently undo everything that happened meanwhile.
	const ticked = new Set(picked.map((item) => item.id));
	const added = [...ticked].filter((id) => !before.has(id));
	const removed = new Set(
		[...listed].filter((id) => before.has(id) && !ticked.has(id)),
	);
	const latest = selection.selectedIds();
	const next = [
		...latest.filter((id) => !removed.has(id)),
		...added.filter((id) => !latest.includes(id)),
	];

	// Nothing to write when the list already says this, which covers both an accepted
	// picker nobody touched and another window that made the same change first. A
	// setting rewritten for nothing would also quietly normalise a file we were not
	// asked to touch.
	//
	// Between this read and this write another window can still commit its own list,
	// and the last one wins: the editor offers no conditional write, so this is best
	// effort and not a lock.
	if (!same(latest, next)) {
		await selection.setSelectedIds(next);
	}

	report(next, models, scope, ui);
}

function report(
	next: readonly string[],
	models: readonly ModelDescriptor[],
	scope: GatewayScope,
	ui: ManageUi,
): void {
	if (next.length === 0) {
		ui.info("No Eden AI model is selected, so the chat picker will be empty.");
		return;
	}
	// Counted the way the provider will count it, and named after the host that
	// answered. Saying "here" would be a guess about a region that may have moved.
	const visible = applySelection(models, next).visible;
	const shown = visible.length;
	const head =
		shown === next.length
			? `Eden AI will show ${count(shown, "model")} on ${hostLabel(scope)}.`
			: `Eden AI will show ${shown} of your ${count(next.length, "chosen model")} on ${hostLabel(scope)}.`;
	// What the switch would cost them, counted among what they can actually see here.
	// Models chosen but not listed on this host are left out of it: this host said
	// nothing about those, and a count that mixed the two would be a guess.
	const refused = visible.filter((model) => refusedInEurope(model, scope)).length;
	ui.info(
		refused === 0
			? head
			: `${head} ${refused === 1 ? "1 of them is" : `${refused} of them are`} not served in Europe.`,
	);
}

function hostLabel(scope: GatewayScope): string {
	return scope.region === "eu" ? "Europe" : "Global";
}

/**
 * Whether this row is worth marking as one the European host will not serve.
 *
 * Only ever said away from Europe, and the guard is not about noise: measured, every
 * row the European host lists carries the European code, so the mark would appear on
 * none of them anyway. It is there for the day one does not. A host listing a model is
 * better evidence that it serves it than its own record saying otherwise, so on that
 * host the listing wins and nothing is marked.
 *
 * Nothing is filtered on this. It is the listing's own claim about another host, shown
 * where it can still change a decision.
 */
function refusedInEurope(model: ModelDescriptor, scope: GatewayScope): boolean {
	return scope.region !== "eu" && model.servedInEurope === "no";
}

function same(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((id, index) => id === right[index]);
}

interface ModelItem {
	readonly label: string;
	readonly description: string;
	readonly detail: string;
	readonly picked: boolean;
	readonly id: string;
}

function toItem(model: ModelDescriptor, picked: boolean, scope: GatewayScope): ModelItem {
	const abilities = [
		`${thousands(model.maxInputTokens)} in`,
		`${thousands(model.maxOutputTokens)} out`,
	];
	if (model.toolCalling) {
		abilities.push("tools");
	}
	if (model.imageInput) {
		abilities.push("images");
	}
	if (refusedInEurope(model, scope)) {
		// Said here because this is where it can still change a decision. Afterwards
		// it is a model that quietly vanishes from the picker on a region switch.
		abilities.push("not in Europe");
	}
	return {
		label: model.name,
		// Searched as well as the label. The id is what gets stored, so it is shown
		// whenever it is not already the label: two routed names can share a display
		// name, a provider and a shape, and the rows would be impossible to tell apart.
		description: model.id === model.name ? model.family : `${model.id} · ${model.family}`,
		detail: abilities.join(" · "),
		picked,
		id: model.id,
	};
}

/** Returns undefined once the reason has been shown to the user. */
async function listModels(
	deps: ManageDependencies,
	scope: GatewayScope,
): Promise<readonly ModelDescriptor[] | undefined> {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let timedOut = false;
	// Asking the source to stop is a request, not a guarantee that it will. The wait
	// ends here either way, because on the other side of it a person is looking at a
	// menu that did not open.
	const deadline = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => {
			timedOut = true;
			const reason = new Error("The model list took too long to arrive.");
			// Named so that every layer reads it as a cancellation rather than a failure.
			reason.name = "AbortError";
			controller.abort(reason);
			reject(reason);
		}, LIST_TIMEOUT_MS);
	});

	try {
		// The signal is still what frees the request: the cache stops the shared call
		// only once nobody else is waiting on it, so giving up here never cuts off a
		// refresh the editor is still waiting for.
		return await Promise.race([deps.catalog.list(scope, controller.signal), deadline]);
	} catch (error) {
		deps.ui.warn(
			timedOut
				? `Eden AI did not answer within ${LIST_TIMEOUT_MS / 1_000} seconds, so the model list could not be read.`
				: messageFor(error),
		);
		return undefined;
	} finally {
		// Cleared on every path: a timer left running keeps the extension host awake,
		// and it would abort a request that has already finished.
		clearTimeout(timer);
	}
}

function messageFor(error: unknown): string {
	if (error instanceof GatewayFailure) {
		return error.message; // already written for the person reading it
	}
	if (error instanceof Error) {
		return `Eden AI could not read the model list: ${error.message}`;
	}
	return "Eden AI could not read the model list.";
}

/** Plain code-point order, so the same catalogue reads the same on every machine. */
function compare(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function count(value: number, noun: string): string {
	return `${value} ${noun}${value === 1 ? "" : "s"}`;
}

/** Grouped by hand rather than by locale, so the same number reads the same anywhere. */
function thousands(value: number): string {
	return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}

async function setRegion({ region, ui }: ManageDependencies): Promise<void> {
	interface RegionItem {
		readonly label: string;
		readonly description?: string;
		readonly detail: string;
		readonly region: Region;
	}
	const current = region.currentRegion();
	const item = (label: string, candidate: Region): RegionItem => ({
		label,
		detail: describeRegion(candidate),
		region: candidate,
		// Nothing is marked as current while the setting is unreadable: claiming a
		// current value the user never chose is how a malformed setting gets stuck.
		...(!current.malformed && candidate === current.region ? { description: "Current" } : {}),
	});
	const picked = await ui.pick([item("Global", "global"), item("Europe", "eu")], {
		title: "Eden AI Region",
		placeHolder: "Where your requests are processed",
	});
	if (picked === undefined) {
		return;
	}
	// Read again, because a menu stays open as long as the user leaves it open and
	// another window or a settings sync can move the region in that time. Compared
	// against what was on screen, an explicit choice of Europe made after the setting
	// moved to global would read as a no-op and leave them where they chose to leave.
	const latest = region.currentRegion();
	// Always written when the setting is unreadable, so that choosing the value it
	// already resolves to still repairs it.
	if (!latest.malformed && picked.region === latest.region) {
		return;
	}
	await region.setRegion(picked.region);
	// The second sentence is the one they cannot find out any other way. The editor
	// hands the whole conversation back on every turn and gives us no way to tell a
	// continued one from a new one, so a chat begun on the other host carries what was
	// said there across. Refusing to continue it is not ours to decide; saying so is.
	ui.info(
		`${
			picked.region === "eu"
				? "Eden AI requests will run in Europe."
				: "Eden AI requests will use the global host."
		} A chat already open keeps its history, so start a new one to keep a conversation on one host.`,
	);
}
