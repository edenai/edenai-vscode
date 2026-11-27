import type { GatewayScope, Region } from "./contracts";

/**
 * The two hosts, and the pure functions that turn a user preference into a scope.
 * Keeping this free of `vscode` is what lets the region rules be tested directly.
 */

const HOSTS: Readonly<Record<Region, string>> = {
	global: "https://api.edenai.run",
	eu: "https://api.eu.edenai.run",
};

export const DEFAULT_REGION: Region = "global";

export function isRegion(value: unknown): value is Region {
	return value === "global" || value === "eu";
}

export interface ResolvedRegion {
	readonly region: Region;
	/** True when the setting held a value we could not read, such as "EU" or "europe". */
	readonly malformed: boolean;
}

/**
 * An absent setting is normal and means the default. Anything else that is not a region
 * is reported, and the callers refuse to send anything while it is: silently serving the
 * global host to someone who asked for Europe is the one failure this feature must never
 * have, and a notification nobody read is not an agreement to it.
 *
 * Absent is `undefined` and nothing else. The manifest declares a default, so that is
 * what the configuration API returns for a setting nobody touched. An empty string or a
 * null is a value somebody wrote, naming no host, and reading either as consent to the
 * default is how a user who cleared the field keeps using the host they meant to leave.
 */
export function resolveRegion(value: unknown): ResolvedRegion {
	if (isRegion(value)) {
		return { region: value, malformed: false };
	}
	return { region: DEFAULT_REGION, malformed: value !== undefined };
}

export function scopeFor(region: Region): GatewayScope {
	return { region, baseUrl: HOSTS[region] };
}

export function describeRegion(region: Region): string {
	return region === "eu"
		? "Europe only. Models that are not cleared for the region are refused."
		: "Global. Every model in the catalogue.";
}

/**
 * The host a scope names, for the messages a person reads.
 *
 * It is the hostname rather than the base URL because that is the part worth showing:
 * the two differ by one label, and that label is the whole claim being made.
 */
export function hostOf(scope: GatewayScope): string {
	try {
		return new URL(scope.baseUrl).hostname;
	} catch {
		return scope.baseUrl;
	}
}

/**
 * The way out of a refusal by region.
 *
 * Someone reading this in a chat panel has no reason to know which setting decides it,
 * so the command is named the way the editor names it: the category and the title from
 * the manifest, joined the way the command palette joins them. A test holds the two
 * together, because a renamed command would otherwise leave this pointing at nothing.
 *
 * Said only to someone the European host refused. Telling a user already on the global
 * host to pick a European model or switch region is advice that would make it worse.
 */
export const REGION_ADVICE =
	"Choose a model the European host lists, or switch the region with Eden AI: Manage Key and Region.";

/**
 * Why nothing is sent while the region setting cannot be read.
 *
 * The alternative is to resolve to the default and say so, which is what this used to
 * do. Reporting is not consent: someone who typed "EU" by hand believes they are in
 * Europe, and a notification they did not see is not an agreement to be served from
 * the other side of the world. So the request is refused instead, which costs a typo
 * and a repair where the other costs the one promise this feature makes.
 */
export const REGION_UNREADABLE =
	'The Eden AI region setting does not name a host, so nothing was sent. Set edenai.region to "global" or "eu".';
