import type { CatalogSource, CredentialReader, GatewayScope, Log, ModelDescriptor } from "../core/contracts";
import { GatewayFailure, isCancellation } from "../core/failure";
import { decodeCatalog } from "./decode";
import type { HttpFetch, HttpResponse } from "./transport";
import { hostOf } from "../core/region";
import { authorize, failureFor, requireKey } from "./transport";

export interface HttpCatalogDependencies {
	readonly credentials: CredentialReader;
	readonly fetch: HttpFetch;
	readonly userAgent?: string | undefined;
	readonly log?: Log | undefined;
}

const LISTING_PATH = "/v3/models?view=models";

/**
 * Lists the models one host serves.
 *
 * This is the only module that sees the key besides the storage it comes from, and the
 * only one that speaks HTTP. It asks the host it is handed and never another: a model
 * refused in Europe is refused, not retried elsewhere.
 */
export class HttpCatalog implements CatalogSource {
	constructor(private readonly deps: HttpCatalogDependencies) {}

	async list(scope: GatewayScope, signal: AbortSignal): Promise<readonly ModelDescriptor[]> {
		const key = await requireKey(this.deps.credentials, signal);
		const url = `${scope.baseUrl}${LISTING_PATH}`;
		const body = await this.read(url, key, scope, signal);
		const models = decodeCatalog(parse(body, scope));

		// Said once the answer has been read, not once it has arrived: an answer we
		// could not read is not a listing.
		this.deps.log?.info(`${hostOf(scope)} lists ${models.length} models.`);
		return models;
	}

	private async read(
		url: string,
		key: string,
		scope: GatewayScope,
		signal: AbortSignal,
	): Promise<string> {
		let response: HttpResponse;
		try {
			response = await this.deps.fetch(url, {
				method: "GET",
				headers: authorize(key, "application/json", this.deps.userAgent),
				signal,
				redirect: "error",
			});
		} catch (cause) {
			// A cancellation is the editor moving on, not a provider that failed. It
			// travels untouched so that callers can tell the two apart.
			if (isCancellation(cause)) {
				throw cause;
			}
			throw new GatewayFailure("unreachable", `${hostOf(scope)} did not answer.`, { cause });
		}

		if (!response.ok) {
			// Dropped, not read. The status is all we act on, and a body nobody reads
			// keeps its connection waiting to be cleaned up; refusals come in runs,
			// since a rejected key is rejected on every refresh. Reading it instead
			// would hold a failure we already know behind bytes we do not want, and a
			// cancellation during that read would surface as the refusal itself.
			void response.body?.cancel().catch(() => undefined);
			throw failureFor(response.status, scope);
		}

		try {
			return await response.text();
		} catch (cause) {
			if (isCancellation(cause)) {
				throw cause;
			}
			throw new GatewayFailure("unreachable", `${hostOf(scope)} cut the answer short.`, {
				cause,
			});
		}
	}
}

function parse(body: string, scope: GatewayScope): unknown {
	try {
		return JSON.parse(body) as unknown;
	} catch (cause) {
		throw new GatewayFailure(
			"unexpected",
			`${hostOf(scope)} answered with something that is not JSON.`,
			{ cause },
		);
	}
}

