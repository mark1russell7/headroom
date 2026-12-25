/**
 * The person class of a lease: a person who runs `headroom run` by hand waits less than the sessions.
 *
 * - The setting `personHolders` names the holders that are persons. Its default is the user of the daemon, because
 *   `headroom run` gives the user name as the holder when no session started it.
 * - A request of such a holder with no stated priority gets `PERSON_PRIORITY`. So it goes before each lease of a session.
 *   A script of the same user states `--priority 0` to stay in the usual queue.
 * - The class changes only the order of the queue. The lease still waits for the memory above the reserve. With `force`,
 *   the lease of a person can also use the reserve. It still waits for the free memory of the computer.
 *
 * The holder of a request is a name that the client gives. Thus the class is a rule between programs of one user. It is
 * not a security boundary.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";

/** The most names in the setting `personHolders`. */
export const PERSON_HOLDERS_MAX = 20;

/** The error code of a refusal of `force`. The client reads it to tell a refusal from other errors. */
export const FORCE_REFUSED_CODE = "FORCE_REFUSED";

/** The error of a request with `force` from a holder that is not a person. */
export class ForceRefusedError extends Error {
  readonly code: typeof FORCE_REFUSED_CODE = FORCE_REFUSED_CODE;
  constructor(holder: string) {
    super(`--force uses the memory reserve, so it is only for a person. ${holder} is not in the setting person-holders. Start the job without --force.`);
    this.name = "ForceRefusedError";
    withErrorKind(this, "refused");
  }
}

/** This function tells if a holder is a person. User names of Windows have no case, so this function ignores the case. */
export function isPersonHolder(holder: string, persons: readonly string[]): boolean {
  const name = holder.trim().toLowerCase();
  return persons.some((each) => each.toLowerCase() === name);
}

/** This function checks a list of person holders, and gives it with no double name. It refuses an empty name. */
export function checkPersonHolders(names: readonly string[]): string[] {
  if (names.length > PERSON_HOLDERS_MAX) throw withErrorKind(new RangeError(`The person holders can have at most ${PERSON_HOLDERS_MAX} names`), "invalid");
  const list: string[] = [];
  for (const each of names) {
    const name = each.trim();
    if (name === "") throw withErrorKind(new RangeError("A person holder must have a name"), "invalid");
    if (!isPersonHolder(name, list)) list.push(name);
  }
  return list;
}

/**
 * This function reads the stored list. With no setting, it gives `null`, and the user of the daemon is then the person.
 * A text that is not a valid list gives an empty list, because a rule that skips the queue must not guess its list.
 */
export function personHoldersOf(text: string | undefined): readonly string[] | null {
  if (text === undefined) return null;
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) && value.every((each) => typeof each === "string") ? checkPersonHolders(value) : [];
  } catch {
    return [];
  }
}
