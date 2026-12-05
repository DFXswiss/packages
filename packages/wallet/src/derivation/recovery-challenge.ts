import { randomBytes } from '../util/random';

/**
 * Voluntary self-check of the written-down recovery words (gap analysis M-22): after the user chose to show the words,
 * the app may offer to ask for a few of them by position ("Word no. 4?"). Nothing here is required, stored or sent:
 * the words and the answers stay in the memory of the tab, and this module opens no connection.
 */

/** How many positions the self-check asks for by default. */
export const RECOVERY_CHALLENGE_SIZE = 3;

/** Returns a uniformly distributed integer `n` with `0 <= n < bound`; `bound` is a positive safe integer. */
export type RecoveryChallengeRandom = (bound: number) => number;

const UINT32_RANGE = 2 ** 32;

/** Uniform integer in `[0, bound)` from the platform CSPRNG, without modulo bias (rejection sampling). */
export function secureRandomIndex(bound: number): number {
  if (!Number.isSafeInteger(bound) || bound < 1 || bound > UINT32_RANGE) {
    throw new RangeError(`Invalid random bound: ${bound}`);
  }
  const limit = UINT32_RANGE - (UINT32_RANGE % bound);
  for (;;) {
    const bytes = randomBytes(4);
    const value = ((bytes[0] << 24) >>> 0) + (bytes[1] << 16) + (bytes[2] << 8) + bytes[3];
    if (value < limit) return value % bound;
  }
}

function isWordList(words: unknown): words is readonly string[] {
  return Array.isArray(words) && words.length > 0 && words.every((word) => typeof word === 'string' && word !== '');
}

/**
 * Picks `count` distinct positions of `words` for the voluntary self-check, uniformly at random, and returns them
 * 1-based and in ascending order (the order in which the user reads the written-down list). `random` is replaceable
 * for tests; it must return an integer in `[0, bound)`. The words themselves are only read for their number.
 */
export function pickRecoveryChallenge(
  words: readonly string[],
  count: number = RECOVERY_CHALLENGE_SIZE,
  random: RecoveryChallengeRandom = secureRandomIndex,
): number[] {
  if (!isWordList(words)) throw new RangeError('Expected a non-empty list of recovery words');
  if (!Number.isSafeInteger(count) || count < 1 || count > words.length) {
    throw new RangeError(`Invalid challenge size ${count} for ${words.length} words`);
  }

  // Partial Fisher-Yates shuffle of the indices: the first `count` entries are a uniform sample without duplicates.
  const indices = words.map((_, index) => index);
  for (let index = 0; index < count; index++) {
    const swap = index + draw(random, indices.length - index);
    [indices[index], indices[swap]] = [indices[swap], indices[index]];
  }
  return indices
    .slice(0, count)
    .sort((a, b) => a - b)
    .map((index) => index + 1);
}

/** How many choices the self-check offers per position by default (the right word and three others). */
export const RECOVERY_OPTION_COUNT = 4;

/**
 * The choices for one asked position: the word at the 1-based `position` and up to `size - 1` other words of the same
 * list, shuffled. Taking the other words from the same list checks the order as well, and choosing instead of typing
 * keeps the words out of keyboards that learn what is typed. A word that occurs twice in the list is offered once;
 * when the list has fewer distinct words than `size`, fewer choices come back.
 */
export function recoveryWordOptions(
  words: readonly string[],
  position: number,
  size: number = RECOVERY_OPTION_COUNT,
  random: RecoveryChallengeRandom = secureRandomIndex,
): string[] {
  if (!isWordList(words)) throw new RangeError('Expected a non-empty list of recovery words');
  if (!Number.isSafeInteger(position) || position < 1 || position > words.length) {
    throw new RangeError(`Invalid position ${position} for ${words.length} words`);
  }
  if (!Number.isSafeInteger(size) || size < 1) throw new RangeError(`Invalid option count ${size}`);

  const answer = words[position - 1];
  const others = [...new Set(words)].filter((word) => word !== answer);
  const decoys: string[] = [];
  for (let index = 0; index < size - 1 && others.length > 0; index++) {
    decoys.push(others.splice(draw(random, others.length), 1)[0]);
  }
  const options = [answer];
  // Insert each decoy at a random place, so the answer's place is uniform as well.
  for (const decoy of decoys) options.splice(draw(random, options.length + 1), 0, decoy);
  return options;
}

function draw(random: RecoveryChallengeRandom, bound: number): number {
  const value = random(bound);
  if (!Number.isSafeInteger(value) || value < 0 || value >= bound) {
    throw new RangeError(`Random source returned ${value} outside [0, ${bound})`);
  }
  return value;
}

function normalizeWord(word: string): string {
  return word.normalize('NFKD').trim().toLowerCase();
}

/**
 * Whether `answer` is the word at the 1-based `position` of `words`. Both sides are NFKD-normalised as BIP-39 does
 * (so composed and decomposed accents and fullwidth letters compare equal), and leading and trailing spaces and upper
 * case are ignored (BIP-39 words are lower case); anything else, an empty answer or a position outside the list is
 * wrong.
 */
export function checkRecoveryWord(words: readonly string[], position: number, answer: string): boolean {
  if (!isWordList(words) || typeof answer !== 'string') return false;
  if (!Number.isSafeInteger(position) || position < 1 || position > words.length) return false;
  const typed = normalizeWord(answer);
  return typed !== '' && typed === normalizeWord(words[position - 1]);
}
