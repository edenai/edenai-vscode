/**
 * The vocabulary every other module speaks.
 *
 * Nothing in this file may import `vscode`, any wire shape or any implementation.
 * It holds types and ports only, so that the catalogue, the chat loop and the token
 * estimator can be exercised without an editor and without a network.
 */

/** Which Eden AI host serves a request. */
export type Region = "global" | "eu";

/** A region resolved to the host that serves it. Passed around, never recomputed. */
export interface GatewayScope {
	readonly region: Region;
	readonly baseUrl: string;
}

/**
 * Reads the API key. Implemented by the host side and consumed by the gateway only:
 * no other module is given a way to see the key itself.
 */
export interface CredentialReader {
	read(): Promise<string | undefined>;
}

/** Answers whether a key exists, for the modules that must not see the key itself. */
export interface CredentialPresence {
	hasCredential(): Promise<boolean>;
}

/** Stores and forgets the key. Narrower than the reader on purpose. */
export interface CredentialWriter {
	storeCredential(key: string): Promise<void>;
	clearCredential(): Promise<void>;
}

/** The region the user chose, and whether the setting could be read at all. */
export interface RegionPreference {
	currentRegion(): { readonly region: Region; readonly malformed: boolean };
	setRegion(region: Region): Promise<void>;
}

/** Every editor interaction the management flow needs, and nothing else. */
export interface ManageUi {
	pick<T extends { readonly label: string }>(
		items: readonly T[],
		options: { readonly title: string; readonly placeHolder: string },
	): Promise<T | undefined>;
	/**
	 * Several at once, with the ones already chosen ticked. Undefined means the user
	 * dismissed it, which is not the same as ticking nothing: one changes nothing, the
	 * other is a deliberate empty selection.
	 */
	pickMany<T extends { readonly label: string; readonly picked?: boolean }>(
		items: readonly T[],
		options: { readonly title: string; readonly placeHolder: string },
	): Promise<readonly T[] | undefined>;
	askForKey(): Promise<string | undefined>;
	info(message: string): void;
	warn(message: string): void;
}

/**
 * What the listing says about the European host serving a model.
 *
 * Three states rather than a boolean, because a record that says nothing is not a
 * record that says no. Collapsing them would mark models as refused in Europe on the
 * strength of a field that was missing, which is a reason not to pick something that
 * would have worked.
 *
 * It is never used to filter. The host that serves a request decides what it serves;
 * this only lets us say so before the user picks something the other host will refuse.
 */
export type EuropeanAvailability = "yes" | "no" | "unknown";

/** One chat model, as this extension understands it, before it becomes a VS Code shape. */
export interface ModelDescriptor {
	readonly id: string;
	readonly name: string;
	readonly family: string;
	/** Opaque to us: VS Code uses it to tell two entries of the same name apart. */
	readonly version: string;
	readonly maxInputTokens: number;
	readonly maxOutputTokens: number;
	readonly toolCalling: boolean;
	readonly imageInput: boolean;
	readonly servedInEurope: EuropeanAvailability;
}

/**
 * The ids the user chose to see. Read on every list rather than held, so a change takes
 * effect on the next refresh without anything having to be rebuilt.
 */
export interface ModelSelectionReader {
	selectedIds(): readonly string[];
}

/** Writes the choice back. Narrower than the reader on purpose, as with the key. */
export interface ModelSelectionWriter {
	setSelectedIds(ids: readonly string[]): Promise<void>;
}

/**
 * One message on its way to the host, in the vocabulary we control.
 *
 * The text arrives from the editor in pieces and stays in pieces: joining them would
 * invent a separator nobody wrote, and the wire format can carry the boundary.
 */
export type ChatMessage =
	| { readonly role: "user"; readonly parts: readonly string[] }
	/**
	 * What the chat client put in front of the conversation. Kept apart from a user
	 * turn rather than folded into one: every model behind the gateway weights the two
	 * differently, so relabelling an instruction as something the user said changes the
	 * answer without anybody asking for it.
	 */
	| { readonly role: "system"; readonly parts: readonly string[] }
	/** What the model said, and what it asked to run. Either half can be empty. */
	| {
			readonly role: "assistant";
			readonly parts: readonly string[];
			readonly calls: readonly ToolCall[];
	  }
	/** The answer to one call, tied to it by the identifier the model gave it. */
	| { readonly role: "tool"; readonly callId: string; readonly text: string };

/** A tool call, once it is whole and executable. */
export interface ToolCall {
	readonly id: string;
	readonly name: string;
	/** The arguments as the model wrote them, parsed once and never repaired. */
	readonly input: object;
}

/** Why an answer stopped. Normalised, because every provider words it differently. */
export type FinishReason = "stop" | "length" | "filtered" | "tool-calls" | "other";

/**
 * What a completion reports while it runs. No wire shape reaches past this: whatever the
 * host or the provider behind it speaks, the chat loop sees these.
 */
export type CompletionEvent =
	| { readonly kind: "text"; readonly text: string }
	/**
	 * A piece of a tool call. The stream sends them a few characters at a time with
	 * nothing but the index to say which call they belong to, so they are carried as
	 * pieces and assembled one layer up, where a half-written call can be refused
	 * rather than repaired.
	 */
	| {
			readonly kind: "tool-fragment";
			/** The number the stream gave this call, when it gave one. */
			readonly index?: number | undefined;
			/** Where it sat in the list, used only for a fragment that named itself. */
			readonly position?: number | undefined;
			readonly id?: string | undefined;
			readonly name?: string | undefined;
			readonly argumentsFragment?: string | undefined;
	  }
	| { readonly kind: "finish"; readonly reason: FinishReason };

/** A tool the editor is offering, as this extension passes it on. */
export interface ToolDefinition {
	readonly name: string;
	readonly description: string;
	readonly inputSchema?: object | undefined;
}

export interface CompletionRequest {
	readonly modelId: string;
	readonly messages: readonly ChatMessage[];
	readonly tools?: readonly ToolDefinition[] | undefined;
	/** "required" when the editor says the model must call one of them. */
	readonly toolChoice?: "auto" | "required" | undefined;
	/**
	 * What the caller asked for beyond the messages, such as a temperature. Passed on
	 * as it came, except that it can never decide what this request fundamentally is.
	 */
	readonly options?: Readonly<Record<string, unknown>> | undefined;
}

/**
 * Streams one completion. Implemented by the gateway.
 *
 * The scope arrives as a function rather than a value, and it is read once, at the
 * moment the request is about to leave. Between asking for a stream and dispatching it
 * there is an await on secure storage, and a region changed inside that await would
 * otherwise send a prompt to the host the user has just left. The host that answers is
 * the host in force when the request leaves, by construction rather than by timing.
 *
 * The listing below keeps a value on purpose. It carries no prompt, and it is cached
 * under the region it was asked for, so resolving it late would file one host's answer
 * under the other's name.
 */
export interface CompletionSource {
	stream(
		request: CompletionRequest,
		scope: () => GatewayScope,
		signal: AbortSignal,
	): AsyncIterable<CompletionEvent>;
}

/** Lists the models reachable in one scope. Implemented by the gateway, milestone 2. */
export interface CatalogSource {
	list(scope: GatewayScope, signal: AbortSignal): Promise<readonly ModelDescriptor[]>;
}

/**
 * Counts tokens for a piece of text. Local, never a network call. The model id is part
 * of the signature from the start, because a real tokenizer is chosen per family and
 * widening this later would reach into every caller.
 */
export interface TokenEstimator {
	count(text: string, modelId: string): number;
}

/** Tells the user something they have to see. Implemented at the editor boundary. */
export interface Notifier {
	warn(message: string): void;
}

/** Somewhere to write diagnostics without depending on the editor's logging API. */
export interface Log {
	info(message: string): void;
	warn(message: string): void;
	error(message: string, cause?: unknown): void;
}

export type FailureKind =
	| "no-credential"
	| "unauthorized"
	| "region-not-allowed"
	/** Our own refusal, not the host's: the setting does not name a host to ask. */
	| "region-unreadable"
	| "content-filtered"
	| "output-limit"
	| "unreachable"
	| "not-implemented"
	| "unexpected";

// The failure itself is a class, so it lives in `core/failure`: this file holds types
// and ports, and nothing in it should exist at run time.
