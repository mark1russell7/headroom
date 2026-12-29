/**
 * The rule of a later request with a known run, when the start of the first request is a guess. The start is a guess when
 * it comes from the end of a granted lease with no known run. That lease can end at any time.
 *
 * - `hold` (the default): the guess counts as a known start. Each later request with a known run then waits, because its
 *   end comes after the time of the tick. A request with no known run goes first for 10 minutes.
 * - `pass`: a request with a known run of `backfillMs` or less goes first for the same 10 minutes (`headWaitUnknownRunMs`).
 *
 * The rule `pass` makes the waits of short jobs shorter, and the longest wait of a first request longer. In 1500
 * generated queues, the longest wait of a first request was 437 s with `hold` and 651 s with `pass`. In 14 of these
 * queues, it went above the bound of `head-wait.test.ts`. So the default is `hold`, and `pass` is a choice of the owner.
 */
export type GuessedStartRule = "hold" | "pass";

/** The rules of a guessed start. The first one is the default. */
export const GUESSED_START_RULES: readonly GuessedStartRule[] = Object.freeze(["hold", "pass"]);

/** The default rule of a guessed start. */
export const GUESSED_START_DEFAULT: GuessedStartRule = "hold";

/** This function tells if a value is a rule of a guessed start. */
export function isGuessedStartRule(value: unknown): value is GuessedStartRule {
  return GUESSED_START_RULES.some((rule) => rule === value);
}

/** This function gives the rule of a stored setting. No setting and an unknown name give the default. */
export function guessedStartOf(value: string | undefined): GuessedStartRule {
  return isGuessedStartRule(value) ? value : GUESSED_START_DEFAULT;
}
