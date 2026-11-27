import { describe, expect, it } from "vitest";
import { DEFAULT_REGION, isRegion, resolveRegion, scopeFor } from "../core/region";

describe("region", () => {
	it("maps each region to its own host", () => {
		expect(scopeFor("global").baseUrl).toBe("https://api.edenai.run");
		expect(scopeFor("eu").baseUrl).toBe("https://api.eu.edenai.run");
	});

	it("never returns the global host for the European region", () => {
		// The rule that matters: there is no silent downgrade out of the region.
		expect(scopeFor("eu").baseUrl).not.toBe(scopeFor("global").baseUrl);
		expect(new URL(scopeFor("eu").baseUrl).hostname).toBe("api.eu.edenai.run");
	});

	it("treats an absent setting as the default, quietly", () => {
		// Absent means the one value the configuration API uses for it. The manifest
		// declares a default, so this is what a user who never touched the setting
		// gets, and it is the only case that passes without a word.
		expect(resolveRegion(undefined)).toEqual({ region: DEFAULT_REGION, malformed: false });
	});

	it("does not read an emptied setting as an unset one", () => {
		// Someone cleared the value by hand. That is a present value naming no host,
		// not an absence, and reading it as consent to the default is how a user who
		// meant to stop using the global host keeps using it.
		for (const value of [null, "", "  "]) {
			expect(resolveRegion(value)).toEqual({ region: DEFAULT_REGION, malformed: true });
		}
	});

	it("reports a value it cannot read instead of downgrading in silence", () => {
		// Someone who typed "EU" by hand believes they are in Europe. They are not, and
		// they have to be told, which is what the malformed flag is for.
		for (const value of ["EU", "europe", "Global", 42, {}, []]) {
			expect(resolveRegion(value)).toEqual({ region: DEFAULT_REGION, malformed: true });
		}
	});

	it("accepts the two known regions verbatim", () => {
		expect(resolveRegion("eu")).toEqual({ region: "eu", malformed: false });
		expect(resolveRegion("global")).toEqual({ region: "global", malformed: false });
		expect(isRegion("eu")).toBe(true);
		expect(isRegion("elsewhere")).toBe(false);
	});
});
