/**
 * The server-sent events protocol, and nothing above it.
 *
 * A network read is not an event. It can hold half a line, half a character, several
 * events at once, or a keep-alive comment, and the place where it was cut is decided by
 * the network rather than by the sender. This turns reads into payloads and makes no
 * assumption about what is inside them: the JSON above it is somebody else's business.
 *
 * Follows the WHATWG event stream rules, including the ones that only matter when the
 * stream is unusual: CR, LF and CRLF all end a line, a comment starts with a colon, one
 * leading space after the colon belongs to the protocol, and an event the stream ended in
 * the middle of is discarded rather than guessed at.
 */

const LINE_END = /[\r\n]/;

export class SseDecoder {
	/** Streaming on purpose: a character split across two reads must survive. */
	private readonly utf8 = new TextDecoder("utf-8");
	private buffer = "";
	private data: string[] = [];
	private sawData = false;
	/**
	 * A line ended on a carriage return, so the next line feed is the other half of it
	 * rather than a line of its own. Kept across reads, because the two halves can
	 * arrive in different ones.
	 */
	private pendingLineFeed = false;
	/** Whether the stream ended in the middle of an event. */
	private incomplete = false;

	/** The payloads completed by this read, in order. Usually none or one. */
	push(chunk: Uint8Array): readonly string[] {
		this.buffer += this.utf8.decode(chunk, { stream: true });
		return this.drain();
	}

	/**
	 * Called when the body is over. Flushes the decoder and throws away an event the
	 * stream stopped in the middle of: half an event is not an event, and inventing the
	 * other half is how a truncated answer passes for a complete one.
	 */
	end(): readonly string[] {
		this.buffer += this.utf8.decode();
		const events = this.drain();
		// Anything still here was an event the stream stopped in the middle of. The
		// protocol says to throw it away; whoever reads the end of the stream is the
		// one who decides what that means, and they cannot decide without being told.
		this.incomplete = this.sawData || this.buffer.length > 0;
		this.buffer = "";
		this.data = [];
		this.sawData = false;
		this.pendingLineFeed = false;
		return events;
	}

	/**
	 * True when `end` threw away an event the stream stopped in the middle of. A clean
	 * ending and a cut connection are not the same thing, and only this knows which it
	 * was looking at.
	 */
	discarded(): boolean {
		return this.incomplete;
	}

	private drain(): readonly string[] {
		const events: string[] = [];
		for (;;) {
			// The line feed owed by a carriage return seen earlier, which may have been
			// in another read. Dropped before anything else looks at the buffer.
			if (this.pendingLineFeed) {
				if (this.buffer.length === 0) {
					break;
				}
				if (this.buffer.startsWith("\n")) {
					this.buffer = this.buffer.slice(1);
				}
				this.pendingLineFeed = false;
				continue;
			}
			const index = this.buffer.search(LINE_END);
			if (index === -1) {
				break;
			}
			// A carriage return ends the line there and then. Waiting to see whether a
			// line feed follows would hold a finished event back for a read that may
			// never come, and the answer with it.
			const line = this.buffer.slice(0, index);
			this.pendingLineFeed = this.buffer[index] === "\r";
			this.buffer = this.buffer.slice(index + 1);
			const event = this.consume(line);
			if (event !== undefined) {
				events.push(event);
			}
		}
		return events;
	}

	/** Returns a payload when this line completed one. */
	private consume(line: string): string | undefined {
		if (line === "") {
			// A blank line dispatches, but only if something was collected: a stream of
			// blank lines is a stream of nothing, not a stream of empty answers.
			if (!this.sawData) {
				return undefined;
			}
			const data = this.data.join("\n");
			this.data = [];
			this.sawData = false;
			return data;
		}
		if (line.startsWith(":")) {
			return undefined; // a comment, which is what a keep-alive is
		}
		const colon = line.indexOf(":");
		const field = colon === -1 ? line : line.slice(0, colon);
		const raw = colon === -1 ? "" : line.slice(colon + 1);
		// One space, because the sender writes "data: x" and means "x". A second space
		// is content and stays.
		const value = raw.startsWith(" ") ? raw.slice(1) : raw;
		if (field === "data") {
			this.data.push(value);
			this.sawData = true;
		}
		// `event`, `id` and `retry` are read by nobody here: this stream carries one
		// kind of thing and does not reconnect.
		return undefined;
	}
}
