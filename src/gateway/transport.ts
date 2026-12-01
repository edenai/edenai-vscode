import type { CredentialReader, GatewayScope } from "../core/contracts";
import { GatewayFailure, isCancellation } from "../core/failure";
import { hostOf } from "../core/region";

/**
 * Everything this extension needs from HTTP, and nothing more.
 *
 * It lives in one file because it is the security-critical part: the key is attached
 * here, the host is whichever one the caller was handed, and a redirect is refused
 * rather than followed. Two callers speak HTTP, the catalogue and the chat; they must
 * not each have their own idea of any of that.
 */

/** A body read in pieces, as the platform's own response gives it. */
export interface HttpBody {
	getReader(): {
		read(): Promise<{ done: boolean; value?: Uint8Array | undefined }>;
		cancel(reason?: unknown): Promise<unknown>;
	};
	/** Used to drop a body we will not read, so its connection is not left waiting. */
	cancel(): Promise<unknown>;
}

export interface HttpResponse {
	readonly ok: boolean;
	readonly status: number;
	readonly headers?: { get(name: string): string | null } | undefined;
	text(): Promise<string>;
	readonly body?: HttpBody | null | undefined;
}

/**
 * The platform's `fetch`, narrowed to what we call. Narrow on purpose: a test can
 * satisfy it in three lines, and no part of the request can be set from elsewhere.
 */
interface CommonInit {
	readonly headers: Record<string, string>;
	readonly signal: AbortSignal;
	/**
	 * Always "error". A redirect is followed inside the transport, so without this one
	 * call to the European host could end up answered by another one, and the promise
	 * that nothing leaves the region would be broken by a header we never see. The type
	 * states the request; honouring it is the transport's part, which is why the
	 * composition root passes the platform's own fetch and nothing else.
	 */
	readonly redirect: "error";
}

/**
 * A GET carries no body and a POST always carries one. Said as a union rather than an
 * optional field, because an optional body is a body somebody will forget to send.
 */
export type HttpInit =
	| (CommonInit & { readonly method: "GET" })
	| (CommonInit & { readonly method: "POST"; readonly body: string });

export type HttpFetch = (url: string, init: HttpInit) => Promise<HttpResponse>;

/**
 * Reads the key, or refuses before anything is sent. Asking without one would spend a
 * round trip to be told what we already know.
 *
 * Reading it is an await, and the user can press stop inside it. A stop wins over
 * everything it interrupts: someone who stopped is not someone who has to be told their
 * key is missing.
 */
export async function requireKey(
	credentials: CredentialReader,
	signal: AbortSignal,
): Promise<string> {
	if (signal.aborted) {
		throw cancellation(signal);
	}
	let key: string | undefined;
	try {
		key = await credentials.read();
	} catch (cause) {
		if (signal.aborted) {
			throw cancellation(signal);
		}
		throw cause;
	}
	if (signal.aborted) {
		throw cancellation(signal);
	}
	if (key === undefined || key.length === 0) {
		throw new GatewayFailure("no-credential", "No Eden AI API key is stored yet.");
	}
	return key;
}

/**
 * A cancellation named for what it is, whatever the caller aborted with. A reason that
 * does not read as one would reach the user as a failure of their request.
 */
export function cancellation(signal: AbortSignal): Error {
	const reason: unknown = signal.reason;
	if (isCancellation(reason)) {
		return reason as Error;
	}
	const error = new Error("The request was no longer wanted.", {
		...(reason === undefined ? {} : { cause: reason }),
	});
	error.name = "AbortError";
	return error;
}

/**
 * The headers every request carries. The user agent names this extension and the editor: the
 * platform's own says only "node", and the gateway tells a chat in VS Code from any other
 * program by it.
 */
export function authorize(
	key: string,
	accept: string,
	userAgent?: string,
): Record<string, string> {
	return {
		Authorization: `Bearer ${key}`,
		Accept: accept,
		...(userAgent === undefined ? {} : { "User-Agent": userAgent }),
	};
}

/** What the extension calls itself on every request: `EdenAI-VSCode/0.1.0 VSCode/1.136.1`. */
export function userAgentFor(extensionVersion: string, editorVersion: string): string {
	return `EdenAI-VSCode/${extensionVersion} VSCode/${editorVersion}`;
}

export function failureFor(status: number, scope: GatewayScope): GatewayFailure {
	if (status === 401 || status === 403) {
		return new GatewayFailure(
			"unauthorized",
			`${hostOf(scope)} rejected the stored API key. Replace it from the Eden AI management command.`,
		);
	}
	if (status === 451) {
		// What the status means and nothing more. Which region refused, and what the
		// user can do about it, is the caller's to add: only one of the two hosts has
		// a region to refuse for, and this function serves both.
		return new GatewayFailure(
			"region-not-allowed",
			`${hostOf(scope)} refused to serve that request.`,
		);
	}
	return new GatewayFailure("unexpected", `${hostOf(scope)} answered with status ${status}.`);
}

/**
 * Reads a body as text, up to a limit, then stops and releases it.
 *
 * Nothing read this way is ever meant to be large: an error detail, or an answer that
 * came in one piece. A body with no end, a mislabelled live stream or a proxy that keeps
 * talking would otherwise be a read that never returns. The caller is told whether it
 * got all of it, because a prefix of an answer is not an answer.
 */
export async function readTextBounded(
	body: HttpBody,
	limit: number,
): Promise<{ readonly text: string; readonly complete: boolean }> {
	const reader = body.getReader();
	const utf8 = new TextDecoder("utf-8");
	let text = "";
	let bytes = 0;
	let complete = false;
	try {
		for (;;) {
			const read = await reader.read();
			if (read.done) {
				complete = true;
				break;
			}
			if (read.value === undefined) {
				continue;
			}
			// Counted in bytes, which is what the limit is about: holding a megabyte
			// of memory, not a megabyte of characters.
			bytes += read.value.byteLength;
			if (bytes > limit) {
				break;
			}
			text += utf8.decode(read.value, { stream: true });
		}
		if (complete) {
			text += utf8.decode();
		}
	} finally {
		if (!complete) {
			// Only what is left unread, and only when we stopped early: cancelling a
			// body that already ended asks the transport to undo nothing.
			await reader.cancel().catch(() => undefined);
		}
	}
	return { text, complete };
}
