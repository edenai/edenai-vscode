import type {
	ChatMessage,
	CompletionEvent,
	CompletionRequest,
	CompletionSource,
	CredentialReader,
	FailureKind,
	GatewayScope,
	Log,
} from "../core/contracts";
import { GatewayFailure, isCancellation } from "../core/failure";
import { SseDecoder } from "./sse";
import { decodeCompleteAnswer, decodeStreamEvent } from "./stream";
import type { HttpBody, HttpFetch, HttpResponse } from "./transport";
import { REGION_ADVICE, hostOf } from "../core/region";
import { authorize, failureFor, readTextBounded, requireKey } from "./transport";

/**
 * One streamed completion, from the host the caller was handed.
 *
 * It owns the wire and nothing else: what a finished answer means, and what is done with
 * the pieces, belongs to the chat loop above it. The one judgement made here is the
 * difference between a stream that ended and a connection that stopped, because only
 * this layer can tell them apart.
 */

const CHAT_PATH = "/v3/chat/completions";

/** How much of a refusal we are willing to read, and how much of it to quote back. */
const REFUSAL_READ_LIMIT = 64 * 1024;
const DETAIL_LIMIT = 500;

/** How much of a body that is not a stream we are willing to hold in memory. */
const WHOLE_ANSWER_LIMIT = 1024 * 1024;

/**
 * Options the caller does not get to set.
 *
 * `n` decides how many answers are produced: only the first can reach the editor and
 * every one of them is billed. The tool fields would produce an answer made of tool
 * calls this build has no way to report, which reaches the user as an empty reply.
 * Milestone 4 takes the tool fields off this list.
 */
const IGNORED_OPTIONS = [
	"n",
	"tools",
	"tool_choice",
	"functions",
	"function_call",
	// An answer in a form this build has no way to show: the text sink takes text.
	"modalities",
	"audio",
];

/**
 * How long we keep reading after the model said the answer was over, waiting for the
 * stream to close or for the sentinel. A host that says nothing and does not hang up
 * would otherwise leave the turn running under a finished answer.
 */
const AFTER_THE_ANSWER_MS = 5_000;

export interface HttpChatDependencies {
	readonly credentials: CredentialReader;
	readonly fetch: HttpFetch;
	readonly userAgent?: string | undefined;
	readonly log?: Log | undefined;
}

export class HttpChat implements CompletionSource {
	constructor(private readonly deps: HttpChatDependencies) {}

	async *stream(
		request: CompletionRequest,
		scopeOf: () => GatewayScope,
		signal: AbortSignal,
	): AsyncIterable<CompletionEvent> {
		const key = await requireKey(this.deps.credentials, signal);
		// Read here and nowhere earlier: the await above is where a region change can
		// land, and a scope read before it would name the host the user has left.
		// Everything below this line, including every message, uses this one value.
		const scope = scopeOf();
		this.deps.log?.info(`Asking ${hostOf(scope)} for ${request.modelId}.`);
		const response = await this.post(key, request, scope, signal);

		if (!response.ok) {
			throw await refusal(response, scope);
		}
		const body = response.body;
		if (body === undefined || body === null) {
			throw new GatewayFailure("unexpected", `${hostOf(scope)} answered with nothing to read.`);
		}

		if (!isEventStream(response)) {
			// Not what was asked for, but a complete answer is still an answer, and a
			// failure invented out of a content type helps nobody.
			const whole = await readWhole(body, scope);
			yield* decodeCompleteAnswer(whole, hostOf(scope));
			return;
		}

		const reader = body.getReader();
		const decoder = new SseDecoder();
		/** The stream said it was over. */
		let sentinel = false;
		/** The model said why it stopped, which is the answer being over. */
		let finished = false;
		try {
			reading: for (;;) {
				// Once the answer is over, the wait for the rest of the stream is
				// bounded: what is left is the sentinel, bookkeeping, or nothing.
				const read = await pull(reader, scope, finished ? AFTER_THE_ANSWER_MS : undefined);
				if (read === TIMED_OUT) {
					break;
				}
				if (read.done) {
					break;
				}
				if (read.value === undefined) {
					continue;
				}
				for (const payload of decoder.push(read.value)) {
					for (const signalled of decodeStreamEvent(payload)) {
						if (signalled.kind === "done") {
							// Nothing after the sentinel belongs to this answer, and the
							// connection is released rather than held open.
							sentinel = true;
							break reading;
						}
						finished ||= signalled.kind === "finish";
						yield signalled;
					}
				}
			}
			if (!sentinel) {
				for (const payload of decoder.end()) {
					for (const signalled of decodeStreamEvent(payload)) {
						if (signalled.kind === "done") {
							sentinel = true;
						} else {
							finished ||= signalled.kind === "finish";
							yield signalled;
						}
					}
				}
			}
		} finally {
			// Runs when the caller walks away mid-answer too, which is what a
			// cancellation looks like from here.
			await reader.cancel().catch(() => undefined);
		}

		if (decoder.discarded()) {
			// The stream stopped in the middle of an event. That event could have been
			// the error that explains everything; what is certain is that we did not
			// get all of what was sent, whatever the model said before it.
			throw new GatewayFailure(
				"unreachable",
				`${hostOf(scope)} stopped in the middle of the answer.`,
			);
		}

		if (!sentinel && !finished) {
			// The bytes stopped arriving without either the model or the stream saying
			// the answer was over. Half an answer reported as a whole one is the
			// failure this exists to prevent. A finish reason without the sentinel is
			// not that: the answer was complete and the host simply hung up after it.
			throw new GatewayFailure(
				"unreachable",
				`${hostOf(scope)} stopped before the answer was finished.`,
			);
		}
	}

	private async post(
		key: string,
		request: CompletionRequest,
		scope: GatewayScope,
		signal: AbortSignal,
	): Promise<HttpResponse> {
		try {
			return await this.deps.fetch(`${scope.baseUrl}${CHAT_PATH}`, {
				method: "POST",
				headers: {
					...authorize(key, "text/event-stream", this.deps.userAgent),
					"Content-Type": "application/json",
				},
				body: JSON.stringify(bodyFor(request)),
				signal,
				redirect: "error",
			});
		} catch (cause) {
			if (isCancellation(cause)) {
				throw cause;
			}
			throw new GatewayFailure("unreachable", `${hostOf(scope)} did not answer.`, { cause });
		}
	}
}

/**
 * The caller's options travel, because a temperature nobody can set is a temperature
 * nobody has. What the request fundamentally is does not: a caller able to rename the
 * model could bill one model while the editor shows another.
 */
function bodyFor(request: CompletionRequest): Record<string, unknown> {
	const options = { ...request.options };
	for (const name of IGNORED_OPTIONS) {
		delete options[name];
	}
	const tools = request.tools ?? [];
	return {
		...options,
		model: request.modelId,
		messages: request.messages.map(wireMessage),
		stream: true,
		...(tools.length === 0
			? {}
			: {
					tools: tools.map((tool) => ({
						type: "function",
						function: {
							name: tool.name,
							description: tool.description,
							// A tool that takes nothing still needs somewhere for
							// nothing to go: most providers refuse a function with no
							// parameters at all.
							parameters: tool.inputSchema ?? { type: "object", properties: {} },
						},
					})),
					// Sent only when it changes something. "auto" is already what every
					// host does with a list of tools.
					...(request.toolChoice === "required" ? { tool_choice: "required" } : {}),
				}),
	};
}

function wireMessage(message: ChatMessage): Record<string, unknown> {
	if (message.role === "tool") {
		// Its own turn, tied to the call by the identifier the model gave it.
		return { role: "tool", tool_call_id: message.callId, content: message.text };
	}
	// One piece travels as a plain string, which is the shape every provider behind
	// the gateway takes. Several travel as parts, because joining them would invent a
	// separator the editor never wrote.
	const content =
		message.parts.length === 0
			? null
			: message.parts.length === 1
				? message.parts[0]
				: message.parts.map((text) => ({ type: "text", text }));
	if (message.role === "assistant") {
		return {
			role: "assistant",
			content,
			...(message.calls.length === 0
				? {}
				: {
						tool_calls: message.calls.map((call) => ({
							id: call.id,
							type: "function",
							// Back as text, which is how they were sent to us: the host
							// reads the arguments of a call as a JSON string.
							function: { name: call.name, arguments: JSON.stringify(call.input) },
						})),
					}),
		};
	}
	// Named rather than defaulted. "Anything that is not an assistant or a tool is a
	// user turn" is what relabelled a system instruction as something the user said,
	// and the next role the editor adds would be relabelled the same way.
	return { role: message.role, content };
}

/**
 * One read, with a transport failure named for what it is. A socket that dies after the
 * headers is not a refusal and not a cancellation, and it must not reach the editor as
 * whatever the platform happened to throw.
 */
const TIMED_OUT = Symbol("the stream said nothing more");

async function pull(
	reader: ReturnType<HttpBody["getReader"]>,
	scope: GatewayScope,
	within?: number,
): Promise<{ done: boolean; value?: Uint8Array | undefined } | typeof TIMED_OUT> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const read = reader.read();
		if (within === undefined) {
			return await read;
		}
		const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
			timer = setTimeout(() => resolve(TIMED_OUT), within);
		});
		return await Promise.race([read, deadline]);
	} catch (cause) {
		if (isCancellation(cause)) {
			throw cause;
		}
		throw new GatewayFailure("unreachable", `${hostOf(scope)} stopped answering.`, { cause });
	} finally {
		clearTimeout(timer);
	}
}

/**
 * The whole body, or a failure. A prefix that happens to parse is not the answer, and
 * showing one as if it were the whole reply is the failure this guards against.
 */
async function readWhole(body: HttpBody, scope: GatewayScope): Promise<string> {
	let read: { text: string; complete: boolean };
	try {
		read = await readTextBounded(body, WHOLE_ANSWER_LIMIT);
	} catch (cause) {
		if (isCancellation(cause)) {
			throw cause;
		}
		throw new GatewayFailure("unreachable", `${hostOf(scope)} stopped answering.`, { cause });
	}
	if (!read.complete) {
		throw new GatewayFailure(
			"unexpected",
			`${hostOf(scope)} answered with more than this build will read in one piece.`,
		);
	}
	return read.text;
}

function isEventStream(response: HttpResponse): boolean {
	const header = response.headers?.get("content-type") ?? "";
	// The media type only: "text/event-stream; charset=utf-8" is one, and a type that
	// merely contains those words somewhere is not.
	const type = (header.split(";")[0] ?? "").trim().toLowerCase();
	// A host that says nothing about the type is taken at the word of the request,
	// which asked for a stream.
	return type === "" || type === "text/event-stream";
}

/**
 * What the host said, when saying it helps. "Model(s) not found or inactive: x" is the
 * whole answer for a user whose chosen model was retired. A refusal of the credentials
 * is the exception: it is about the key, and the kind already carries what to do.
 */
/**
 * Whether the host's own words are worth repeating for this kind of refusal.
 *
 * A rejected key is about the key, and the kind already says everything the caller acts
 * on; repeating that body could put a fragment of the key on screen. A region that
 * refuses is the opposite case: the host names what it would not serve, and that name
 * is the only thing that tells the user which model to replace.
 */
function wantsDetail(kind: FailureKind): boolean {
	return kind === "unexpected" || kind === "region-not-allowed";
}

async function refusal(response: HttpResponse, scope: GatewayScope): Promise<GatewayFailure> {
	const fallback = failureFor(response.status, scope);
	if (!wantsDetail(fallback.kind)) {
		void response.body?.cancel().catch(() => undefined);
		return finish(fallback, fallback.message, scope);
	}
	const detail = await detailOf(response);
	// The kind is kept whatever we read: it was decided by the status, and a sentence
	// to read is not a reason to call the refusal something else.
	const said =
		detail === undefined
			? fallback.message
			: // A 4xx detail is the whole answer and the number beside it is noise. A
				// 5xx is the host in trouble, where the number is what anyone reporting
				// it will be asked for.
				response.status >= 500
				? `${hostOf(scope)} answered with status ${response.status}: ${detail.slice(0, DETAIL_LIMIT)}`
				: `${hostOf(scope)}: ${detail.slice(0, DETAIL_LIMIT)}`;
	return finish(fallback, said, scope);
}

/**
 * The last thing every refusal passes through, which is why it is one function.
 *
 * The way out of a region refusal has to be on the path where the host explained
 * itself and on the three where it did not: a body that was missing, one we could not
 * read, and one that said nothing. A user is equally stuck on all four. It is said only
 * to someone Europe refused, because on the global host the same advice points at a
 * setting that is already what they want.
 */
function finish(fallback: GatewayFailure, message: string, scope: GatewayScope): GatewayFailure {
	const advise = fallback.kind === "region-not-allowed" && scope.region === "eu";
	return new GatewayFailure(
		fallback.kind,
		advise ? `${message} ${REGION_ADVICE}` : message,
	);
}

/** The host's own sentence, when there is one we have read all of. */
async function detailOf(response: HttpResponse): Promise<string | undefined> {
	const body = response.body;
	if (body === undefined || body === null) {
		return undefined;
	}
	try {
		// A refusal is read where an answer is not: it is one per thing the user did,
		// and the sentence in it is usually the only actionable part. Only when we
		// reached the end of it, though: what the limit left behind can happen to
		// parse, and a sentence out of a body we stopped reading is one the rest of
		// that body may well contradict.
		const read = await readTextBounded(body, REFUSAL_READ_LIMIT);
		return read.complete ? messageIn(read.text) : undefined;
	} catch (cause) {
		// The user pressed stop while we were reading the detail. Reporting that as
		// the refusal would turn their own stop into an error about their request.
		if (isCancellation(cause)) {
			throw cause;
		}
		// Anything else: the refusal we already have says more than a failure to
		// read its explanation would.
		return undefined;
	}
}

function messageIn(body: string): string | undefined {
	let value: unknown;
	try {
		value = JSON.parse(body) as unknown;
	} catch {
		return undefined; // an HTML error page says nothing worth repeating
	}
	if (typeof value !== "object" || value === null) {
		return undefined;
	}
	const error = (value as Record<string, unknown>)["error"];
	const candidates = [
		error,
		typeof error === "object" && error !== null
			? (error as Record<string, unknown>)["message"]
			: undefined,
		(value as Record<string, unknown>)["detail"],
	];
	for (const candidate of candidates) {
		// Every one of them through the same gate: a field that holds an empty string
		// or a few spaces is a field that says nothing, and repeating it leaves the
		// user reading a hostname and a colon where a status would have helped.
		const said = typeof candidate === "string" ? candidate.trim() : "";
		if (said.length > 0) {
			return said;
		}
	}
	return undefined;
}
