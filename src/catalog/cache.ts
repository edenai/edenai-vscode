import type { CatalogSource, GatewayScope, Log, ModelDescriptor, Region } from "../core/contracts";

/**
 * Remembers what each host answered, for a while.
 *
 * VS Code asks for the model list on every refresh, and a refresh is cheap to trigger:
 * opening the picker, switching window, changing a setting. Without this, each of those
 * is a round trip. Two rules make it safe: one entry per region, never shared, and
 * nothing is remembered that was already on its way when the key or the region changed.
 */

export interface CachingCatalogDependencies {
	readonly source: CatalogSource;
	/** Injected so that staleness is testable without waiting for real time to pass. */
	readonly clock: () => number;
	readonly ttlMs?: number | undefined;
	readonly log?: Log | undefined;
}

const DEFAULT_TTL_MS = 5 * 60 * 1_000;

interface Entry {
	readonly models: readonly ModelDescriptor[];
	readonly storedAt: number;
}

interface InFlight {
	readonly promise: Promise<readonly ModelDescriptor[]>;
	readonly controller: AbortController;
	waiters: number;
}

export class CachingCatalog implements CatalogSource {
	private readonly entries = new Map<Region, Entry>();
	private readonly inFlight = new Map<Region, InFlight>();
	private readonly ttlMs: number;

	constructor(private readonly deps: CachingCatalogDependencies) {
		this.ttlMs = deps.ttlMs ?? DEFAULT_TTL_MS;
	}

	async list(scope: GatewayScope, signal: AbortSignal): Promise<readonly ModelDescriptor[]> {
		if (signal.aborted) {
			throw cancellation(signal);
		}

		const entry = this.entries.get(scope.region);
		if (entry !== undefined && this.deps.clock() - entry.storedAt < this.ttlMs) {
			return entry.models;
		}

		return this.join(this.flightFor(scope), scope.region, signal);
	}

	/** Called when the key or the region changed: what is remembered no longer holds. */
	invalidate(): void {
		this.entries.clear();
		// Requests already on their way keep their callers, but no longer own the slot:
		// the next caller starts a fresh one rather than joining a stale request.
		this.inFlight.clear();
	}

	private flightFor(scope: GatewayScope): InFlight {
		const existing = this.inFlight.get(scope.region);
		if (existing !== undefined) {
			return existing;
		}

		const controller = new AbortController();
		const flight: InFlight = {
			controller,
			waiters: 0,
			promise: this.deps.source.list(scope, controller.signal).then(
				(models) => {
					// Only the request that still holds the region's slot may answer for
					// it. A request that was given up on, or one left behind by
					// `invalidate`, has already been replaced by a newer one; aborting it
					// is a request, not a promise that it will stop, so it can still
					// arrive here with an answer that describes a state nobody is in.
					if (this.inFlight.get(scope.region) === flight) {
						this.entries.set(scope.region, { models, storedAt: this.deps.clock() });
					}
					this.release(scope.region, flight);
					return models;
				},
				(error: unknown) => {
					// A failure is never remembered: the next caller tries again.
					this.release(scope.region, flight);
					throw error;
				},
			),
		};
		this.inFlight.set(scope.region, flight);
		return flight;
	}

	private release(region: Region, flight: InFlight): void {
		if (this.inFlight.get(region) === flight) {
			this.inFlight.delete(region);
		}
	}

	/**
	 * Attaches one caller to a shared request. The caller's own cancellation frees the
	 * caller; it stops the request only once the last one has gone, because the others
	 * are still waiting for the same answer.
	 */
	private join(
		flight: InFlight,
		region: Region,
		signal: AbortSignal,
	): Promise<readonly ModelDescriptor[]> {
		flight.waiters += 1;
		return new Promise<readonly ModelDescriptor[]>((resolve, reject) => {
			let left = false;
			const leave = (): boolean => {
				if (left) {
					return false;
				}
				left = true;
				signal.removeEventListener("abort", onAbort);
				flight.waiters -= 1;
				return true;
			};

			const onAbort = (): void => {
				if (!leave()) {
					return;
				}
				if (flight.waiters <= 0) {
					this.release(region, flight);
					flight.controller.abort(signal.reason);
				}
				reject(cancellation(signal));
			};

			signal.addEventListener("abort", onAbort, { once: true });

			flight.promise.then(
				(models) => {
					if (leave()) {
						resolve(models);
					}
				},
				(error: unknown) => {
					if (leave()) {
						reject(error);
					}
				},
			);
		});
	}
}

function cancellation(signal: AbortSignal): Error {
	const reason: unknown = signal.reason;
	if (reason instanceof Error) {
		return reason;
	}
	const error = new Error("The model list was no longer wanted.");
	error.name = "AbortError";
	return error;
}
