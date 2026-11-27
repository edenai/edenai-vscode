import type { CompletionEvent, FinishReason, Log, ToolCall } from "../core/contracts";
import { GatewayFailure, isCancellation } from "../core/failure";

/**
 * One completion, from the first piece to a terminal state.
 *
 * This is where it is decided what a finished answer is. It speaks neither HTTP nor
 * editor: it takes normalised events and hands text to a sink, so every rule below can
 * be exercised without a network and without a window.
 */

export interface CompletionSink {
	text(piece: string): void;
	/** Called once per call, once it is whole. A half-written call is never reported. */
	toolCall(call: ToolCall): void;
}

/**
 * How much of one call's arguments this will hold before giving up on it, counted in
 * characters rather than bytes: it is a bound on what is kept in memory, not on what
 * the host billed. A model stuck in a loop writes until something stops it, and holding
 * all of that to parse it afterwards is how a stuck model takes the editor down with it.
 *
 * The second bound is for the turn as a whole: calls that each fit can still add up.
 */
const ARGUMENTS_LIMIT = 64 * 1024;
const TURN_ARGUMENTS_LIMIT = 128 * 1024;

/** And a bound on how many calls one turn may open, which costs nothing to hold. */
const PENDING_CALLS_LIMIT = 64;

/** One call as it is being written: nothing here is executable yet. */
interface PendingCall {
	id?: string;
	name?: string;
	written: string;
	/** Set when the arguments were given up on, and why. */
	overflowed?: "call" | "turn";
	/** Two calls landed on one slot, so neither can be trusted to be itself. */
	conflicted: boolean;
	/** The number the stream gave, when it gave one. */
	index?: number;
	/** Where it came in the turn, for calls the stream did not number. */
	arrival: number;
}

/** Everything one turn is holding while its calls are being written. */
interface Pending {
	readonly calls: Map<string, PendingCall>;
	/** Characters held across every call, kept as a running total. */
	retained: number;
	opened: number;
}

export interface RunDependencies {
	readonly events: AsyncIterable<CompletionEvent>;
	readonly sink: CompletionSink;
	/** Asked before every piece, so a cancelled run stops at the next one. */
	readonly cancelled?: (() => boolean) | undefined;
	readonly log?: Log | undefined;
}

export async function runCompletion(deps: RunDependencies): Promise<void> {
	const cancelled = deps.cancelled ?? (() => false);
	let answered = { pieces: 0, calls: 0 };
	if (cancelled()) {
		// Asked before the first pull, not after it: a run that was already cancelled
		// must not start a request, and the first pull is what starts one.
		return;
	}

	try {
		answered = await consume(deps, cancelled);
	} catch (error) {
		// Aborting the request is what makes the source reject. Reporting that back as
		// a failure would tell a user who pressed stop that something went wrong.
		if (cancelled() && isCancellation(error)) {
			return;
		}
		throw error;
	}

	// The stream ended without saying why. The gateway is what tells a documented end
	// from a cut connection, so reaching here means it ended properly and simply said
	// nothing about the reason.
	if (answered.pieces === 0 && answered.calls === 0 && !cancelled()) {
		deps.log?.info("The host ended the answer without sending anything.");
	}
}

/**
 * `for await` is what makes the two ways out of here equivalent: breaking returns the
 * iterator, which runs the cleanup that releases the request. Nothing is left reading a
 * stream nobody wants.
 */
interface Consumed {
	readonly pieces: number;
	readonly calls: number;
}

async function consume(deps: RunDependencies, cancelled: () => boolean): Promise<Consumed> {
	let pieces = 0;
	let reason: FinishReason | undefined;
	const pending: Pending = { calls: new Map(), retained: 0, opened: 0 };
	for await (const event of deps.events) {
		if (cancelled()) {
			return { pieces, calls: 0 };
		}
		if (event.kind === "text") {
			if (reason !== undefined) {
				// After the end of the answer. Showing it would add to a turn the
				// model has already closed, and the editor has no way to take it back.
				deps.log?.warn("The host sent more text after the answer had ended, and it was dropped.");
				continue;
			}
			if (event.text.length === 0) {
				// Nothing to show, and nothing that makes this an answer. Counting it
				// would let a blank reply pass for one that said something.
				continue;
			}
			pieces += 1;
			deps.sink.text(event.text);
			// Asked again here, because reporting is where the user sees the answer
			// and therefore where they press stop. Pulling again first would be one
			// more event, and one more wait, that nobody is waiting for.
			if (cancelled()) {
				return { pieces, calls: 0 };
			}
			continue;
		}

		if (event.kind === "tool-fragment") {
			if (reason !== undefined) {
				// After the end of the turn. Taking it would run a tool the model did
				// not ask for in the turn the editor is waiting on.
				deps.log?.warn("The host asked for a tool after the turn had ended, and it was dropped.");
				continue;
			}
			collect(pending, event);
			continue;
		}

		if (event.reason === "filtered") {
			// The answer was stopped by the provider, not finished. Ending quietly
			// would leave half a sentence on screen with no reason for it.
			throw new GatewayFailure(
				"content-filtered",
				"The provider stopped this answer under its content policy.",
			);
		}
		// The answer is over, but the stream is not: it is the end of the stream that
		// tells a host which hung up from one that finished, and a failure sent after
		// the last word still has to reach the caller.
		reason ??= event.reason;
	}

	if (cancelled()) {
		// Checked here as well as in the loop: a source can end normally on the pull
		// that follows the stop, and the loop body never runs again. A stopped request
		// must not start tool work nobody wants.
		return { pieces, calls: 0 };
	}

	// Parsed once, at the end, never while it is being written. Half a JSON object is
	// not a request, and closing the brace ourselves would run a tool with arguments
	// the model never wrote.
	const calls = assemble(pending, reason);
	for (const call of calls) {
		if (cancelled()) {
			// Reporting a call is where the editor starts running it, so the stop is
			// read before each one rather than once for all of them.
			return { pieces, calls: 0 };
		}
		deps.sink.toolCall(call);
	}

	if (reason === "tool-calls" && calls.length === 0) {
		// The turn ended in tool calls and holds none. The editor would show an empty
		// turn and the agent loop would stall with nothing to run.
		throw new GatewayFailure(
			"unexpected",
			"The model ended its turn with a tool call that never arrived.",
		);
	}

	if (reason === "length") {
		if (pieces === 0 && calls.length === 0) {
			// Reproducible with a reasoning model and a small output budget: the whole
			// budget goes to reasoning and no text is ever produced. A blank answer
			// with no explanation looks like a broken extension.
			throw new GatewayFailure(
				"output-limit",
				"The model reached its output limit before writing anything. Allow it more output tokens, or choose another model.",
			);
		}
		// A real answer that is not a complete one. The editor has no way to show that,
		// so it is said where it can be read afterwards.
		deps.log?.info("The answer stopped at the model's output limit.");
	}
	return { pieces, calls: calls.length };
}

function collect(
	pending: Pending,
	fragment: Extract<CompletionEvent, { kind: "tool-fragment" }>,
): void {
	const key = slotFor(pending, fragment);
	const existing = pending.calls.get(key);
	if (existing === undefined && pending.calls.size >= PENDING_CALLS_LIMIT) {
		throw new GatewayFailure(
			"unexpected",
			"The model opened more tool calls in one turn than this build will hold.",
		);
	}
	const call: PendingCall = existing ?? {
		written: "",
		conflicted: false,
		arrival: pending.opened++,
		...(fragment.index === undefined ? {} : { index: fragment.index }),
	};

	// The id and the name arrive once, in the opening fragment, and the arguments
	// arrive afterwards carrying neither. A fragment that names a different call on a
	// slot already taken is a second call landing on the first: whatever we did with
	// it, one of the two would be lost or wear the other's arguments.
	if (fragment.id !== undefined) {
		if (call.id === undefined) {
			call.id = fragment.id;
		} else if (call.id !== fragment.id) {
			call.conflicted = true;
		}
	}
	if (fragment.name !== undefined) {
		if (call.name === undefined) {
			call.name = fragment.name;
		} else if (call.name !== fragment.name) {
			call.conflicted = true;
		}
	}

	const written = fragment.argumentsFragment;
	if (written !== undefined && call.overflowed === undefined) {
		const tooLongAlone = call.written.length + written.length > ARGUMENTS_LIMIT;
		const tooLongTogether = pending.retained + written.length > TURN_ARGUMENTS_LIMIT;
		if (tooLongAlone || tooLongTogether) {
			// Stop keeping it, and remember why: what is held is no longer what was
			// written, so it must never be parsed and run.
			pending.retained -= call.written.length;
			call.written = "";
			call.overflowed = tooLongAlone ? "call" : "turn";
		} else {
			call.written += written;
			pending.retained += written.length;
		}
	}
	pending.calls.set(key, call);
}

/**
 * Which call a fragment belongs to. The number the stream gave is an identity; where a
 * fragment sat in a list is not, so a position only ever opens a call, and a fragment
 * that carries an identifier is matched on that identifier wherever its call was opened.
 */
function slotFor(
	pending: Pending,
	fragment: Extract<CompletionEvent, { kind: "tool-fragment" }>,
): string {
	if (fragment.index !== undefined) {
		return `index:${fragment.index}`;
	}
	if (fragment.id !== undefined) {
		for (const [key, call] of pending.calls) {
			if (call.id === fragment.id) {
				return key;
			}
		}
		return `id:${fragment.id}`;
	}
	// The decoder refuses a fragment with neither, because there is nothing here that
	// could place it.
	throw new GatewayFailure(
		"unexpected",
		"A piece of a tool call arrived with nothing to say which call it belongs to.",
	);
}

/** Every pending call, in the order the stream numbered them, or a failure. */
function assemble(pending: Pending, reason: FinishReason | undefined): readonly ToolCall[] {
	const calls: ToolCall[] = [];
	// Numbered calls first, in their numbers; then the ones the stream did not number,
	// in the order they were opened.
	const ordered = [...pending.calls.values()].sort((left, right) => {
		if (left.index !== undefined && right.index !== undefined) {
			return left.index - right.index;
		}
		if (left.index !== undefined || right.index !== undefined) {
			return left.index !== undefined ? -1 : 1;
		}
		return left.arrival - right.arrival;
	});
	for (const call of ordered) {
		if (call.conflicted) {
			throw new GatewayFailure(
				"unexpected",
				"Two tool calls arrived under one number, so neither can be told from the other.",
			);
		}
		const name = call.name;
		if (name === undefined) {
			throw new GatewayFailure(
				"unexpected",
				"The model asked for a tool without saying which one.",
			);
		}
		if (call.id === undefined) {
			// Without it the editor cannot answer the call, and the result it sends
			// back on the next turn would have nothing to attach to.
			throw new GatewayFailure(
				"unexpected",
				`The call to ${name} arrived without an identifier.`,
			);
		}
		if (call.overflowed !== undefined) {
			throw new GatewayFailure(
				"unexpected",
				call.overflowed === "call"
					? `The call to ${name} wrote more arguments than this build will hold.`
					: `This turn wrote more arguments than this build will hold, across its calls.`,
			);
		}
		calls.push({ id: call.id, name, input: parseArguments(call.written, name, reason) });
	}
	const ids = new Set(calls.map((call) => call.id));
	if (ids.size !== calls.length) {
		// The identifier is how a result is attached to its call. Two calls wearing
		// one identifier cannot both be answered on the next turn.
		throw new GatewayFailure(
			"unexpected",
			"Two tool calls arrived under one identifier, so neither could be answered.",
		);
	}
	return calls;
}

function parseArguments(written: string, name: string, reason: FinishReason | undefined): object {
	if (written.length === 0) {
		if (reason === "length") {
			// The opening fragment carries no arguments, so an empty buffer at the end
			// of a turn cut short is a call whose arguments we never saw. Running it
			// as a call that takes none would run something nobody asked for.
			throw new GatewayFailure(
				"output-limit",
				`The model reached its output limit before writing the arguments of ${name}. Allow it more output tokens, or choose another model.`,
			);
		}
		// A tool that takes nothing is called with nothing. Verified on the live
		// gateway: the OpenAI route answers a no-argument tool with an empty string
		// and never writes an explicit empty object.
		return {};
	}
	let value: unknown;
	try {
		value = JSON.parse(written) as unknown;
	} catch (cause) {
		if (reason === "length") {
			// The same unreadable arguments, with a cause the user can act on.
			throw new GatewayFailure(
				"output-limit",
				`The model reached its output limit while writing the call to ${name}. Allow it more output tokens, or choose another model.`,
				{ cause },
			);
		}
		throw new GatewayFailure(
			"unexpected",
			`The call to ${name} came with arguments that are not readable, and this build does not guess at them.`,
			{ cause },
		);
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new GatewayFailure(
			"unexpected",
			`The call to ${name} came with arguments that are not a set of named values.`,
		);
	}
	return value;
}
