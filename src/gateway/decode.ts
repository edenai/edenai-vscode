import type { EuropeanAvailability, ModelDescriptor } from "../core/contracts";
import { GatewayFailure } from "../core/failure";

/**
 * Turns the answer of `GET /v3/models?view=models` into the vocabulary the rest of the
 * extension speaks. Pure: no editor, no network, no clock. Every rule here exists
 * because the live catalogue made it necessary, and each one is pinned by a test
 * against a recorded answer.
 */

/**
 * The window assumed when a record publishes nothing usable. It is an estimate, not
 * something the listing established, and it is deliberately small: the editor trimming
 * a prompt early is recoverable, a request refused after it was written is not.
 */
const ASSUMED_CONTEXT_WINDOW = 8_192;

/** The family reported when the record names no owner. */
const UNKNOWN_FAMILY = "eden-ai";

export function decodeCatalog(payload: unknown): readonly ModelDescriptor[] {
	const records = readRecords(payload);
	const models: ModelDescriptor[] = [];
	for (const record of records) {
		const model = decodeModel(record);
		if (model !== undefined) {
			models.push(model);
		}
	}
	return models;
}

/**
 * A missing list is not an empty catalogue. One empties the picker without a word, the
 * other has to reach the user, so the two must not resolve to the same value.
 */
function readRecords(payload: unknown): readonly unknown[] {
	if (!isRecord(payload) || !Array.isArray(payload["data"])) {
		throw new GatewayFailure(
			"unexpected",
			"The model listing did not come back in the expected shape.",
		);
	}
	return payload["data"];
}

/** Returns undefined for a record this build cannot turn into a usable chat model. */
function decodeModel(value: unknown): ModelDescriptor | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	const id = value["id"];
	if (typeof id !== "string" || id.length === 0) {
		return undefined;
	}
	const mode = value["mode"];
	// Today every routed name in this view is a chat model. The day another kind
	// appears, it belongs to the expert-model surface, not to the chat picker.
	if (typeof mode === "string" && mode !== "chat") {
		return undefined;
	}

	const published = value["endpoints"];
	const endpoints = Array.isArray(published) ? published.filter(isRecord) : [];
	// `[].every(...)` is true, so anything we cannot read would otherwise pass for an
	// endpoint that agrees. Unreadable is not agreement, and a field of the wrong
	// shape is not the same as a record that publishes no endpoints at all.
	const endpointsAreReadable =
		published === undefined || published === null
			? true
			: Array.isArray(published) && published.length === endpoints.length;
	const budget = budgetFor(value, endpoints);
	const owner = value["owned_by"];

	return {
		id,
		name: id,
		family: typeof owner === "string" && owner.length > 0 ? owner : UNKNOWN_FAMILY,
		version: versionOf(value),
		maxInputTokens: budget.maxInputTokens,
		maxOutputTokens: budget.maxOutputTokens,
		toolCalling: endpointsAreReadable && everyEndpointAgrees(value, endpoints, supportsTools),
		imageInput: endpointsAreReadable && everyEndpointAgrees(value, endpoints, acceptsImages),
		servedInEurope: europeanAvailabilityOf(value),
	};
}

/** The one code that answers the question. Compared trimmed and in one case. */
const EUROPEAN_CODE = "eu";

/**
 * What the record says about the European host.
 *
 * The codes name data regions, and `global` is one of them rather than the union of
 * them: a record carrying `global` alone is not served in Europe, and reading it as
 * "everywhere" would be the one mistake this field can cause. Measured on 27 November
 * 2026, the 245 records whose codes include `eu` are exactly the 245 the European host
 * lists, which is what makes the field worth reading.
 *
 * A record we cannot read says so. Anything less than a list we can read end to end is
 * unknown, because the entry we could not read could be the European one.
 */
function europeanAvailabilityOf(record: Record<string, unknown>): EuropeanAvailability {
	const published = record["regions"];
	if (!Array.isArray(published) || published.length === 0) {
		return "unknown";
	}
	let readable = 0;
	for (const entry of published) {
		const code = isRecord(entry) ? entry["code"] : undefined;
		// Normalised before it is counted, not after: a code of spaces is a string we
		// can read the type of and not the value of, and counting it as a region that
		// is not Europe turns a record that says nothing into evidence against the
		// one thing it does not say.
		const named = typeof code === "string" ? code.trim().toLowerCase() : "";
		if (named.length === 0) {
			continue;
		}
		readable += 1;
		if (named === EUROPEAN_CODE) {
			// One readable `eu` settles it, whatever we could not read beside it. The
			// asymmetry is the point: an entry we cannot read can keep us from proving
			// Europe is absent, it cannot undo Europe being there in writing.
			return "yes";
		}
	}
	return readable === published.length ? "no" : "unknown";
}

/**
 * VS Code asks for two numbers that are spent at the same time; our listing publishes
 * the window, the largest input if nothing is written back, and the largest output.
 * Taken literally, the last two add up to more than the window for 340 of the 555
 * routed names, so the split is computed here rather than copied.
 *
 * Across the endpoints behind one routed name we take the smallest of each number. The
 * router chooses the endpoint, we do not know which one it will be, and a window that
 * turns out too small only trims a prompt early, where one that turns out too large
 * fails the request after the user has written it.
 */
function budgetFor(
	record: Record<string, unknown>,
	endpoints: readonly Record<string, unknown>[],
): { maxInputTokens: number; maxOutputTokens: number } {
	// A window of one token cannot hold a question and an answer. Dropping those
	// before the comparison matters: left in, the smallest published window would be
	// an unusable one, and the endpoint that does publish a usable window is never
	// looked at.
	const windows = positiveIntegers(record, endpoints, "context_length").filter(
		(value) => value >= 2,
	);
	const declaredInput = smallest(positiveIntegers(record, endpoints, "max_input_tokens"));
	const declaredOutput = smallest(positiveIntegers(record, endpoints, "max_output_tokens"));

	const window = windowOf(smallest(windows), declaredInput, declaredOutput);
	const half = Math.max(1, Math.floor(window / 2));

	// Half the window is the split taken when the record says nothing about how much
	// of it the question may use. Published limits are preferred to it on both sides,
	// and the rule the result always keeps is that input and output fit in the window
	// and neither exceeds what the record allows it.
	let maxOutputTokens = declaredOutput === undefined ? half : Math.min(declaredOutput, half);
	let maxInputTokens = Math.min(window - maxOutputTokens, declaredInput ?? window);

	// When the input limit, not the window, is what binds, the room it leaves over
	// belongs to the answer rather than to nobody.
	const spare = window - maxInputTokens - maxOutputTokens;
	if (spare > 0 && declaredOutput !== undefined) {
		maxOutputTokens = Math.min(declaredOutput, maxOutputTokens + spare);
	}

	maxInputTokens = Math.max(1, maxInputTokens);
	maxOutputTokens = Math.max(1, maxOutputTokens);
	return { maxInputTokens, maxOutputTokens };
}

/**
 * A published window is taken as it is, once windows too small to hold anything have
 * been discarded. Without one, the largest single limit is the
 * only thing the record establishes: an input limit of 131 072 and an output limit of
 * 32 768 are both satisfied by a window of 131 072, and adding them up would promise
 * 163 840 tokens on the strength of nothing.
 *
 * A window too small to hold a question and an answer is data we cannot use, so it
 * falls back to the assumption rather than producing an impossible model.
 */
function windowOf(
	published: number | undefined,
	declaredInput: number | undefined,
	declaredOutput: number | undefined,
): number {
	const candidates = [published, declaredInput, declaredOutput].filter(
		(value): value is number => value !== undefined,
	);
	const window = published ?? (candidates.length > 0 ? Math.max(...candidates) : undefined);
	return window === undefined || window < 2 ? ASSUMED_CONTEXT_WINDOW : window;
}

/** A capability is claimed only when the record and every endpoint behind it agree. */
function everyEndpointAgrees(
	record: Record<string, unknown>,
	endpoints: readonly Record<string, unknown>[],
	has: (capabilities: Record<string, unknown>) => boolean,
): boolean {
	if (!has(capabilitiesOf(record))) {
		return false;
	}
	return endpoints.every((endpoint) => has(capabilitiesOf(endpoint)));
}

function supportsTools(capabilities: Record<string, unknown>): boolean {
	return capabilities["supports_function_calling"] === true;
}

function acceptsImages(capabilities: Record<string, unknown>): boolean {
	const modalities = capabilities["input_modalities"];
	return Array.isArray(modalities) && modalities.includes("image");
}

function capabilitiesOf(record: Record<string, unknown>): Record<string, unknown> {
	const capabilities = record["capabilities"];
	return isRecord(capabilities) ? capabilities : {};
}

/**
 * An opaque string VS Code uses to tell two entries of the same name apart. The
 * creation stamp is the closest thing the record carries, but nothing establishes it
 * as a revision: an entry could be recreated without changing, and an alias could be
 * pointed elsewhere while keeping it. Best effort until the listing publishes a real
 * revision, and nothing here depends on it.
 */
function versionOf(record: Record<string, unknown>): string {
	const created = record["created"];
	return typeof created === "number" && Number.isFinite(created) && created > 0
		? String(created)
		: "1";
}

/** Whole tokens only: 0.5 of a token rounds down to no answer at all. */
function positiveIntegers(
	record: Record<string, unknown>,
	endpoints: readonly Record<string, unknown>[],
	key: string,
): readonly number[] {
	const values: number[] = [];
	for (const source of [record, ...endpoints]) {
		const value = source[key];
		if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
			values.push(value);
		}
	}
	return values;
}

function smallest(values: readonly number[]): number | undefined {
	return values.length === 0 ? undefined : Math.min(...values);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
