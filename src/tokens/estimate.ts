import type { TokenEstimator } from "../core/contracts";

/**
 * A deliberately conservative local estimate, good enough for the editor to size a
 * prompt and never a network call. A real tokenizer replaces it in a later milestone;
 * the port already carries the model id so that swap changes one file.
 *
 * It errs high: a prompt the editor believes is slightly larger than it is gets trimmed
 * early, which is recoverable. The opposite overflows the model.
 */

/** Latin prose and code: a little under four characters per token on average. */
const LATIN_CHARS_PER_TOKEN = 3.6;
/** CJK and emoji: roughly one token per character, often more. Never divide these. */
const DENSE_TOKENS_PER_CHAR = 1.2;
const PER_MESSAGE_OVERHEAD = 4;

const DENSE = /[\u1100-\u11FF\u2E80-\uA4CF\uA960-\uA97F\uAC00-\uD7FF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF9F]|\p{Extended_Pictographic}/u;

export class HeuristicTokenEstimator implements TokenEstimator {
	count(text: string, _modelId: string): number {
		if (text.length === 0) {
			return 0;
		}
		let latin = 0;
		let dense = 0;
		// Iterating the string yields code points, so an emoji counts once, not twice.
		for (const character of text) {
			if (DENSE.test(character)) {
				dense += 1;
			} else {
				latin += 1;
			}
		}
		const estimate = latin / LATIN_CHARS_PER_TOKEN + dense * DENSE_TOKENS_PER_CHAR;
		return Math.ceil(estimate) + PER_MESSAGE_OVERHEAD;
	}
}
