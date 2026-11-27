import { describe, expect, it } from "vitest";
import { HeuristicTokenEstimator } from "../tokens/estimate";

const estimator = new HeuristicTokenEstimator();
const count = (text: string) => estimator.count(text, "claude-sonnet-5.5");

describe("token estimate", () => {
	it("returns zero for an empty string and something for one character", () => {
		expect(count("")).toBe(0);
		expect(count("a")).toBeGreaterThan(0);
	});

	it("grows with the input", () => {
		expect(count("hello ".repeat(100))).toBeGreaterThan(count("hello"));
	});

	it("counts a code point once, not its UTF-16 units", () => {
		// An emoji is two UTF-16 units but one character to a tokenizer, and it is as
		// dense as a CJK character. Both facts in one assertion, no constants quoted.
		expect("👍".length).toBe(2);
		expect(count("👍")).toBe(count("東"));
		expect(count("👍👍")).toBeGreaterThan(count("👍"));
	});

	it("does not undercount CJK, which is about one token per character", () => {
		// The trap: dividing every character by 3.6 would price this at a quarter of
		// what it costs. Dense scripts must never be cheaper than Latin, character
		// for character.
		const cjk = "東京都の天気予報を教えてください";
		const latin = "x".repeat(cjk.length);
		expect(count(cjk)).toBeGreaterThan(count(latin));
		expect(count(cjk)).toBeGreaterThanOrEqual(cjk.length);
	});

	it("errs high rather than low on plain prose", () => {
		const words = "the quick brown fox jumps over the lazy dog";
		expect(count(words)).toBeGreaterThanOrEqual(words.split(" ").length);
	});
});
