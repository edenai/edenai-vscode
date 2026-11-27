import type { FailureKind } from "./contracts";

/**
 * The only failure type that crosses a port boundary, so that a caller can tell a
 * rejected key from an unreachable host without knowing what either of them speaks.
 *
 * One thing crosses unchanged beside it: a cancellation. It is not a failure, it is
 * the editor moving on, and turning it into one of these would hide that.
 */
export class GatewayFailure extends Error {
	constructor(
		readonly kind: FailureKind,
		message: string,
		options?: { readonly cause?: unknown },
	) {
		super(message, options);
		this.name = "GatewayFailure";
	}
}

/**
 * True for the one thing that crosses a port boundary untouched.
 *
 * A cancellation is the editor moving on, not a provider that failed, and dressing it up
 * as a failure is how a user who pressed stop is told something went wrong. The platform
 * raises a `DOMException` named `AbortError` rather than an `Error` subclass of its own,
 * which is why this asks for the name and not for a type.
 */
export function isCancellation(value: unknown): boolean {
	return value instanceof Error && value.name === "AbortError";
}
