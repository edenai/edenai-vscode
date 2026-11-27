import { describe, expect, it } from "vitest";
import { GatewayFailure } from "../core/failure";
import { decodeCatalog } from "../gateway/decode";
import euPayload from "./fixtures/models-eu.json";
import globalPayload from "./fixtures/models-global.json";

/**
 * The fixtures are the real answer of `GET /v3/models?view=models`, recorded from both
 * hosts on 26 November 2026. Entries are verbatim; only the number of endpoints per
 * entry was reduced, and the entries were chosen to carry the awkward cases:
 * disagreeing endpoints, a missing output limit, a missing context window, an entry
 * with no numbers at all, and an alias.
 */
describe("decoding the catalogue", () => {
	const models = decodeCatalog(globalPayload);
	const byId = new Map(models.map((model) => [model.id, model]));

	it("keeps every chat model the host returned", () => {
		expect(models).toHaveLength(globalPayload.data.length);
	});

	it("reads the plain case without inventing anything", () => {
		expect(byId.get("claude-sonnet-5.5")).toEqual({
			id: "claude-sonnet-5.5",
			name: "claude-sonnet-5.5",
			family: "anthropic",
			version: "1790917997",
			maxInputTokens: 872_000,
			maxOutputTokens: 128_000,
			toolCalling: true,
			imageInput: true,
			servedInEurope: "yes",
		});
	});

	it("never announces more input and output than the tightest window can hold", () => {
		// Our own listing says max_input equals the full context for 356 of 555 models,
		// because it means "input if you write nothing back". Announcing both numbers
		// as VS Code understands them would promise a window twice its real size.
		//
		// The bound is the smallest window published anywhere in the record, endpoints
		// included: an entry that publishes none is a different question, and testing
		// both at once would let this one pass against an infinite bound.
		let checked = 0;
		for (const model of models) {
			const entry = globalPayload.data.find((record) => record.id === model.id);
			const windows = [
				entry?.context_length,
				...(entry?.endpoints ?? []).map((endpoint) => endpoint.context_length),
			].filter((value): value is number => typeof value === "number" && value > 0);
			expect(model.maxInputTokens).toBeGreaterThan(0);
			expect(model.maxOutputTokens).toBeGreaterThan(0);
			if (windows.length > 0) {
				checked += 1;
				expect(model.maxInputTokens + model.maxOutputTokens).toBeLessThanOrEqual(
					Math.min(...windows),
				);
			}
		}
		expect(checked).toBeGreaterThan(3);
	});

	it("gives the output back the room the input cannot use", () => {
		// A model that takes 10 000 tokens in and writes 90 000 out, in a window of
		// 100 000. Halving the window would advertise 50 000 out and waste 40 000 the
		// record says are there.
		const [model] = decodeCatalog({
			data: [
				{
					id: "lopsided",
					context_length: 100_000,
					max_input_tokens: 10_000,
					max_output_tokens: 90_000,
				},
			],
		});
		expect(model?.maxInputTokens).toBe(10_000);
		expect(model?.maxOutputTokens).toBe(90_000);
	});

	it("still halves the window when a record claims the whole of it for output", () => {
		// Several endpoints publish max_output equal to the context. Taken literally
		// there would be no room left for the question.
		const [model] = decodeCatalog({
			data: [{ id: "greedy", context_length: 100_000, max_output_tokens: 100_000 }],
		});
		expect(model?.maxOutputTokens).toBe(50_000);
		expect(model?.maxInputTokens).toBe(50_000);
	});

	it("ignores a number that is not a whole number of tokens", () => {
		const [model] = decodeCatalog({
			data: [{ id: "fractional", context_length: 20_000, max_output_tokens: 0.5 }],
		});
		// Rounded down the published output is zero tokens, which is not an answer.
		expect(model?.maxOutputTokens).toBe(10_000);
	});

	it("does not hand the editor a window too small to hold a question and an answer", () => {
		const [model] = decodeCatalog({ data: [{ id: "impossible", context_length: 1 }] });
		expect(model?.maxInputTokens).toBe(4_096);
		expect(model?.maxOutputTokens).toBe(4_096);
	});

	it("does not let an unusable window hide a usable one", () => {
		// The smallest published window wins, but a window of one token is not a
		// window: discarding it has to happen before the comparison, or the endpoint
		// that does publish a usable one is never looked at.
		const [model] = decodeCatalog({
			data: [{ id: "one-good-endpoint", context_length: 1, endpoints: [{ context_length: 100 }] }],
		});
		expect(model?.maxInputTokens).toBe(50);
		expect(model?.maxOutputTokens).toBe(50);
	});

	it("splits the window evenly when only the output is published", () => {
		// Nothing says how much of the window the question may take, and in a chat the
		// question is usually the long part, so neither side gets the benefit.
		const [model] = decodeCatalog({
			data: [{ id: "output-only", context_length: 100, max_output_tokens: 90 }],
		});
		expect(model?.maxInputTokens).toBe(50);
		expect(model?.maxOutputTokens).toBe(50);
	});

	it("lets the answer use the room a published input limit leaves free", () => {
		// Here the record does say how much the question may take, so the rest is the
		// answer's, up to what the record allows it.
		const [model] = decodeCatalog({
			data: [
				{ id: "small-question", context_length: 100, max_input_tokens: 10, max_output_tokens: 100 },
			],
		});
		expect(model?.maxInputTokens).toBe(10);
		expect(model?.maxOutputTokens).toBe(90);
	});

	it("does not read an endpoint field of the wrong shape as endpoints that agree", () => {
		for (const endpoints of [{}, "unknown", 7]) {
			const [model] = decodeCatalog({
				data: [
					{
						id: "odd-endpoints",
						context_length: 20_000,
						capabilities: { supports_function_calling: true, input_modalities: ["text", "image"] },
						endpoints,
					},
				],
			});
			expect(model?.toolCalling).toBe(false);
			expect(model?.imageInput).toBe(false);
		}
	});

	it("claims what the record claims when it publishes no endpoints at all", () => {
		const [model] = decodeCatalog({
			data: [
				{
					id: "no-endpoints",
					context_length: 20_000,
					capabilities: { supports_function_calling: true, input_modalities: ["text", "image"] },
				},
			],
		});
		expect(model?.toolCalling).toBe(true);
		expect(model?.imageInput).toBe(true);
	});

	it("does not read a broken endpoint list as endpoints that agree", () => {
		// `[].every(...)` is true, so dropping what we cannot read would turn an
		// unreadable endpoint into a capability the model may not have.
		const [model] = decodeCatalog({
			data: [
				{
					id: "unreadable-endpoints",
					context_length: 20_000,
					capabilities: { supports_function_calling: true, input_modalities: ["text", "image"] },
					endpoints: [null],
				},
			],
		});
		expect(model?.toolCalling).toBe(false);
		expect(model?.imageInput).toBe(false);
	});

	it("takes the smallest window its endpoints offer, not the largest", () => {
		// deepseek-v4.1-flash-1017 is routed over endpoints that hold 1 048 576,
		// 1 000 000 and 256 000 tokens. The router picks one, we do not know which, so
		// the only number that cannot blow up mid-task is the smallest.
		expect(byId.get("deepseek-v4.1-flash-1017")?.maxInputTokens).toBe(223_232);
		expect(byId.get("deepseek-v4.1-flash-1017")?.maxOutputTokens).toBe(32_768);
	});

	it("claims a capability only when every endpoint behind the name has it", () => {
		// The same model: the record says it calls tools, one of its endpoints does not.
		// A silent agent loop that stops calling tools is worse than one model fewer.
		expect(byId.get("deepseek-v4.1-flash-1017")?.toolCalling).toBe(false);
		expect(byId.get("claude-sonnet-5.5")?.toolCalling).toBe(true);
		expect(byId.get("claude-sonnet-5.5")?.imageInput).toBe(true);
		expect(byId.get("command-a-translate-08-2025")?.imageInput).toBe(false);
	});

	it("splits the window in half when no output limit is published", () => {
		const model = byId.get("command-a-translate-08-2025");
		expect(model?.maxOutputTokens).toBe(4_496);
		expect(model?.maxInputTokens).toBe(4_496);
	});

	it("does not add up two limits into a window nobody published", () => {
		// nano-banana-pro-preview publishes 131 072 in and 32 768 out, and no window.
		// Both numbers are satisfied by a window of 131 072; adding them promises
		// 163 840 tokens on the strength of nothing. The output is reserved inside the
		// larger of the two, not on top of it.
		const model = byId.get("nano-banana-pro-preview");
		expect(model?.maxOutputTokens).toBe(32_768);
		expect(model?.maxInputTokens).toBe(98_304);
	});

	it("still lists a model that publishes no numbers at all, on a cautious floor", () => {
		// Three models in the live catalogue publish nothing. Dropping them hides a
		// model that works; a small window only makes the editor trim earlier.
		const model = byId.get("carina-60b");
		expect(model?.maxInputTokens).toBe(4_096);
		expect(model?.maxOutputTokens).toBe(4_096);
	});

	it("keeps an alias as its own routed name", () => {
		expect(byId.get("~deepseek-flash-latest")?.family).toBe("deepseek");
	});

	it("decodes the European answer, which the host has already filtered", () => {
		const european = decodeCatalog(euPayload);
		expect(european.map((model) => model.id)).toEqual([
			"claude-sonnet-5.5",
			"gemini-4-argon",
			"mistral-large-4",
		]);
		// The same model, the same numbers, whichever host answered.
		expect(european[0]).toEqual(byId.get("claude-sonnet-5.5"));
	});

	it("skips a record it cannot use instead of dropping the whole answer", () => {
		const decoded = decodeCatalog({
			data: [
				{ id: 42, mode: "chat" },
				{ mode: "chat", context_length: 1000 },
				{ id: "ok", mode: "chat", context_length: 1000, owned_by: "someone" },
				{ id: "an-image-model", mode: "image", context_length: 1000 },
			],
		});
		expect(decoded.map((model) => model.id)).toEqual(["ok"]);
	});

	describe("what the record says about Europe", () => {
		it("reads the region codes, and reads them for what they are", () => {
			// Measured on 27 November 2026: of the 555 routed names the global host
			// lists, exactly the 245 whose codes include "eu" are the 245 the European
			// host lists. Not one on either side of that, which is why this field is
			// worth reading at all.
			expect(byId.get("claude-sonnet-5.5")?.servedInEurope).toBe("yes");
			expect(byId.get("deepseek-v4.1-flash-1017")?.servedInEurope).toBe("yes");
			expect(byId.get("command-a-translate-08-2025")?.servedInEurope).toBe("no");
		});

		it('does not read the code "global" as every host', () => {
			// The trap this field sets. These codes name data regions, and "global" is
			// one of them, not the union of them: nano-banana-pro-preview carries that
			// code alone and the European host does not list it. Reading it as "served
			// everywhere" would send the user to a model Europe refuses.
			expect(byId.get("nano-banana-pro-preview")?.servedInEurope).toBe("no");
		});

		it("says it does not know rather than saying no", () => {
			// A refusal invented out of a missing field would discourage a model that
			// works. Every one of these is a record we cannot read, not a refusal.
			const unreadable = [
				{ id: "no-field", mode: "chat", context_length: 1000 },
				{ id: "not-a-list", mode: "chat", context_length: 1000, regions: "eu" },
				{ id: "empty", mode: "chat", context_length: 1000, regions: [] },
				{
					id: "codes-we-cannot-read",
					mode: "chat",
					context_length: 1000,
					regions: [{ name: "Europe" }],
				},
				{
					id: "one-unreadable-among-them",
					mode: "chat",
					context_length: 1000,
					// The one we cannot read could be the European one. Two out of three
					// is not an answer.
					regions: [{ code: "us" }, { code: 7 }, { code: "ap" }],
				},
				{
					id: "a-code-that-is-blank",
					mode: "chat",
					context_length: 1000,
					// A string we can read the type of but not the value of. Counting
					// it as a region that is not Europe would turn an unreadable
					// record into evidence against the one thing it does not say.
					regions: [{ code: "us" }, { code: "   " }],
				},
			];
			for (const record of unreadable) {
				expect(decodeCatalog({ data: [record] })[0]?.servedInEurope).toBe("unknown");
			}
		});

		it("lets one readable yes outweigh what it could not read beside it", () => {
			// The asymmetry is deliberate. An entry we cannot read can keep us from
			// proving Europe is absent; it cannot undo Europe being there in writing.
			const decoded = decodeCatalog({
				data: [
					{ id: "mixed", mode: "chat", context_length: 1000, regions: [{ code: "eu" }, null] },
				],
			});
			expect(decoded[0]?.servedInEurope).toBe("yes");
		});

		it("reads the code whatever case it arrives in", () => {
			// Leniency in the one direction that cannot hurt: it can only turn a mark
			// off, never put a false one on a model Europe serves.
			const decoded = decodeCatalog({
				data: [{ id: "shouty", mode: "chat", context_length: 1000, regions: [{ code: " EU " }] }],
			});
			expect(decoded[0]?.servedInEurope).toBe("yes");
		});

		it("says yes for everything the European host itself lists", () => {
			// It lists what it serves, so a row of its own that said otherwise would
			// mean we had misread the field.
			for (const model of decodeCatalog(euPayload)) {
				expect(model.servedInEurope).toBe("yes");
			}
		});
	});

	it("treats an answer without a list of models as a failure, not as zero models", () => {
		// Zero models and a broken answer must not look the same: one empties the
		// picker in silence, the other has to be reported.
		for (const payload of [undefined, null, "", 7, {}, { data: {} }]) {
			expect(() => decodeCatalog(payload)).toThrow(GatewayFailure);
		}
		expect(decodeCatalog({ data: [] })).toEqual([]);
	});
});
