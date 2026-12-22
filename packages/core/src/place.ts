/**
 * The place of a lease: this computer, or another computer of the pool that runs the job with its files.
 *
 * A machine in the list gives the time until the job can start there, from the dry tick of its own broker. It also gives
 * the time to bring the files of the job there. The place is a calculation over these numbers:
 *
 * - This computer takes the job when it has room at once. A transfer does not make such a job faster.
 * - Else the machine with the smallest sum of the two times takes the job. This computer has no transfer time.
 * - At the same sum, this computer comes first, then the name decides. Thus two readers of the same facts agree.
 * - A machine whose broker knows no start loses against each machine with a known start.
 * - A machine that cannot hold the job at any time, or that has another system or another zone, is not a candidate.
 *
 * The functions are pure. They have no clock and no network.
 */

/** The needs of a job that a machine has or does not have. The amounts are not here: the broker of the machine checks them. */
export interface PlaceNeeds {
  /** The system of the job, as `process.platform` gives it. With no value, each system is correct. */
  readonly os?: string | undefined;
  /** The zone of the job, for example a zone with no way to the home network. With no value, each zone is correct. */
  readonly zone?: string | undefined;
  /** The facts that the machine must have, for example `browser`. */
  readonly has?: readonly string[] | undefined;
}

/** What one machine tells about a job. */
export interface MachineOffer {
  readonly machine: string;
  /** True for the computer of the caller. */
  readonly local: boolean;
  readonly os: string;
  readonly zone?: string | undefined;
  readonly has?: readonly string[] | undefined;
  /** The time until the job can start, in ms: 0 when it starts at the next tick, `null` when no run tells it. */
  readonly startInMs: number | null;
  /** True when the machine cannot hold the job at any time, or refuses it. `reason` tells why. */
  readonly never?: boolean | undefined;
  readonly reason?: string | null | undefined;
  /** The time to bring the files there and to make them ready, in ms. It is 0 for this computer. */
  readonly transferMs: number;
}

/** One machine in the result: the sum of its two times, or the reason that it does not count. */
export interface PlaceRow {
  readonly machine: string;
  readonly local: boolean;
  /** The time until the job can start with its files, in ms, or `null`. */
  readonly readyInMs: number | null;
  /** The reason that the machine is not a candidate, or `null`. */
  readonly refused: string | null;
}

/** The place of a job. */
export interface Place {
  /** The machine that takes the job, or `null` when no machine can. */
  readonly machine: string | null;
  readonly local: boolean;
  /** The reason, for a person. */
  readonly why: string;
  /** Each machine, the best first. The refused machines come last. */
  readonly rows: readonly PlaceRow[];
}

/** This function gives the reason that a machine does not have the needs of a job, or `null`. */
export function unfitReason(needs: PlaceNeeds, offer: MachineOffer): string | null {
  if (needs.os !== undefined && needs.os !== offer.os) return `it runs ${offer.os}, and the job needs ${needs.os}`;
  if (needs.zone !== undefined && needs.zone !== offer.zone) return `it is in ${offer.zone === undefined ? "no zone" : `the zone ${offer.zone}`}, and the job needs the zone ${needs.zone}`;
  const missing = (needs.has ?? []).filter((each) => !(offer.has ?? []).includes(each));
  if (missing.length > 0) return `it does not have ${missing.join(", ")}`;
  if (offer.never === true) return offer.reason ?? "it cannot hold the job at any time";
  return null;
}

/** This function compares two texts by their code units, so the order does not depend on the locale. */
function byText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** This function writes a time in seconds, for example `4 s`. */
function seconds(ms: number): string {
  return `${Math.round(ms / 1000)} s`;
}

/** This function gives the place of a job from the offers of the machines. The order of the offers does not change the result. */
export function placeLease(needs: PlaceNeeds, offers: readonly MachineOffer[]): Place {
  const scored = offers.map((offer) => {
    const refused = unfitReason(needs, offer);
    const now = offer.local && offer.startInMs === 0;
    const readyInMs = refused !== null || offer.startInMs === null ? null : Math.max(0, offer.startInMs) + (offer.local ? 0 : Math.max(0, offer.transferMs));
    return { row: { machine: offer.machine, local: offer.local, readyInMs, refused }, now: now && refused === null };
  });
  scored.sort(
    (a, b) =>
      Number(a.row.refused !== null) - Number(b.row.refused !== null) ||
      Number(b.now) - Number(a.now) ||
      Number(a.row.readyInMs === null) - Number(b.row.readyInMs === null) ||
      (a.row.readyInMs ?? 0) - (b.row.readyInMs ?? 0) ||
      Number(b.row.local) - Number(a.row.local) ||
      byText(a.row.machine, b.row.machine),
  );
  const rows = scored.map((each) => each.row);
  const first = scored[0];
  if (first === undefined || first.row.refused !== null) return { machine: null, local: false, why: "no machine can hold the job", rows };
  const { row } = first;
  const why = first.now
    ? "this computer has room now"
    : row.readyInMs === null
      ? "no machine knows a start, so the job waits in the first queue"
      : `the job can start there in ${seconds(row.readyInMs)}${rows.length === 1 ? "" : ", before each other machine"}`;
  return { machine: row.machine, local: row.local, why, rows };
}
