import { describe, expect, it } from "vitest";
import { SseDecoder } from "../gateway/sse";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

/** Everything the decoder produces for one whole stream, fed in one go. */
function decodeAll(text: string): readonly string[] {
	const decoder = new SseDecoder();
	return [...decoder.push(bytes(text)), ...decoder.end()];
}

/** The same stream, cut at every single byte boundary. */
function decodeCutEverywhere(text: string): readonly string[][] {
	const all = bytes(text);
	const runs: string[][] = [];
	for (let cut = 0; cut <= all.length; cut += 1) {
		const decoder = new SseDecoder();
		const events = [
			...decoder.push(all.slice(0, cut)),
			...decoder.push(all.slice(cut)),
			...decoder.end(),
		];
		runs.push([...events]);
	}
	return runs;
}

describe("server-sent event decoding", () => {
	it("reads one event", () => {
		expect(decodeAll("data: hello\n\n")).toEqual(["hello"]);
	});

	it("reads several events out of one network read", () => {
		// The transport hands us bytes, not events. One read can hold a whole
		// conversation's worth of them.
		expect(decodeAll("data: a\n\ndata: b\n\ndata: c\n\n")).toEqual(["a", "b", "c"]);
	});

	it("reads the same stream cut at every byte", () => {
		// The one property that matters: where the network happened to split makes no
		// difference to what comes out.
		const expected = ["one", "two", "three"];
		for (const run of decodeCutEverywhere("data: one\n\ndata: two\n\ndata: three\n\n")) {
			expect(run).toEqual(expected);
		}
	});

	it("reads CRLF line endings", () => {
		expect(decodeAll("data: a\r\n\r\ndata: b\r\n\r\n")).toEqual(["a", "b"]);
	});

	it("reads a CRLF split across two reads", () => {
		// A lone trailing carriage return is not a line yet: the newline that completes
		// it may be in the next read.
		const decoder = new SseDecoder();
		const first = decoder.push(bytes("data: a\r"));
		const second = decoder.push(bytes("\n\r\n"));
		expect([...first, ...second]).toEqual(["a"]);
	});

	it("reads a bare carriage return as a line ending", () => {
		expect(decodeAll("data: a\r\rdata: b\r\r")).toEqual(["a", "b"]);
	});

	it("hands over an event ended by a carriage return without waiting for more", () => {
		// The event is complete: a line feed arriving next would belong to the line
		// after it. Holding the answer back until the host says something else is a
		// wait the user pays for and nobody needs.
		const decoder = new SseDecoder();
		expect([...decoder.push(bytes("data: Red\r\r"))]).toEqual(["Red"]);
	});

	it("does not read the line feed of a split CRLF as a line of its own", () => {
		const decoder = new SseDecoder();
		expect([...decoder.push(bytes("data: a\r"))]).toEqual([]);
		// The blank line that dispatches is the second CRLF, not the tail of the first.
		expect([...decoder.push(bytes("\ndata: b\r\n\r\n"))]).toEqual(["a\nb"]);
	});

	it("keeps a multi-byte character that straddles two reads", () => {
		// The decoder must not hand back half of a character and call it text.
		const payload = "data: héllo 🌍\n\n";
		for (const run of decodeCutEverywhere(payload)) {
			expect(run).toEqual(["héllo 🌍"]);
		}
	});

	it("joins the data lines of one event with newlines", () => {
		expect(decodeAll("data: first\ndata: second\n\n")).toEqual(["first\nsecond"]);
	});

	it("strips one leading space after the colon, and only one", () => {
		expect(decodeAll("data:  padded\n\n")).toEqual([" padded"]);
		expect(decodeAll("data:tight\n\n")).toEqual(["tight"]);
	});

	it("ignores comments, which is what a keep-alive is", () => {
		expect(decodeAll(": keep-alive\n\ndata: real\n\n")).toEqual(["real"]);
	});

	it("ignores the fields we have no use for", () => {
		expect(decodeAll("event: message\nid: 7\nretry: 500\ndata: real\n\n")).toEqual(["real"]);
	});

	it("dispatches nothing for a blank line with no data before it", () => {
		expect(decodeAll("\n\n\ndata: real\n\n")).toEqual(["real"]);
	});

	it("keeps an empty data line, which is an event with an empty payload", () => {
		expect(decodeAll("data:\n\n")).toEqual([""]);
	});

	it("drops an event the stream ended in the middle of", () => {
		// Half an event is not an event. Whoever reads the end of the stream decides
		// what a truncated answer means; the decoder does not invent one.
		expect(decodeAll("data: whole\n\ndata: half")).toEqual(["whole"]);
	});

	it("says when it threw away an event the stream ended in the middle of", () => {
		// Whoever reads the end of the stream decides what that means, and they cannot
		// decide without being told. A clean end and a cut in the middle of an event
		// are not the same thing.
		const whole = new SseDecoder();
		whole.push(bytes("data: done\n\n"));
		whole.end();
		expect(whole.discarded()).toBe(false);

		const cut = new SseDecoder();
		cut.push(bytes('data: done\n\ndata: {"error":'));
		cut.end();
		expect(cut.discarded()).toBe(true);
	});

	it("keeps the line feed owed by a carriage return across an empty read", () => {
		// The two halves of a CRLF can arrive in different reads, and so can nothing
		// at all in between.
		const decoder = new SseDecoder();
		expect([...decoder.push(bytes("data: A\r"))]).toEqual([]);
		expect([...decoder.push(new Uint8Array())]).toEqual([]);
		expect([...decoder.push(bytes("\n"))]).toEqual([]);
		// Still nothing: the blank line that dispatches has not arrived yet.
		expect([...decoder.push(bytes("\n"))]).toEqual(["A"]);
	});

	it("keeps it across a read that decodes to no characters at all", () => {
		// The first byte of a multibyte character decodes to nothing. That must not be
		// read as "the line feed did not come", or the next line starts with one.
		const decoder = new SseDecoder();
		const euro = new TextEncoder().encode("€");
		expect([...decoder.push(bytes("data: A\r"))]).toEqual([]);
		expect([...decoder.push(euro.slice(0, 1))]).toEqual([]);
		expect([...decoder.push(euro.slice(1))]).toEqual([]);
		// The euro sign was a line of its own with no field name, which the protocol
		// says to ignore. What matters is that it was not read as data and that the
		// event still dispatches on the blank line.
		expect([...decoder.push(bytes("\n\n"))]).toEqual(["A"]);
	});

	it("swallows the line feed of a split CRLF and keeps the character after it", () => {
		const decoder = new SseDecoder();
		const euro = new TextEncoder().encode("€");
		expect([...decoder.push(bytes("data: A\r"))]).toEqual([]);
		const prefix = bytes("\ndata: ");
		expect([
			...decoder.push(new Uint8Array([...prefix, ...euro.slice(0, 1)])),
		]).toEqual([]);
		expect([...decoder.push(new Uint8Array([...euro.slice(1), ...bytes("\n\n")]))]).toEqual([
			"A\n€",
		]);
	});

	it("throws away a last event that only a carriage return ended", () => {
		const decoder = new SseDecoder();
		expect([...decoder.push(bytes("data: A\r"))]).toEqual([]);
		expect([...decoder.end()]).toEqual([]);
		expect(decoder.discarded()).toBe(true);
	});

	it("holds nothing back once an event is complete", () => {
		const decoder = new SseDecoder();
		expect([...decoder.push(bytes("data: now\n\n"))]).toEqual(["now"]);
		expect([...decoder.end()]).toEqual([]);
	});

	it("survives a chunk that is only part of a field name", () => {
		const decoder = new SseDecoder();
		expect([...decoder.push(bytes("da"))]).toEqual([]);
		expect([...decoder.push(bytes("ta: split\n"))]).toEqual([]);
		expect([...decoder.push(bytes("\n"))]).toEqual(["split"]);
	});
});
