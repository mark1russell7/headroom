/**
 * The share of the recent memory samples in which a size fitted. A job that asks for more memory than the computer had
 * free lately waits for a long time, and its owner does not know it. The share tells the owner to ask for less memory,
 * or to run the job at a different time. The share is information only: the broker cancels no job because of it.
 */

/** The window of the samples: the last 6 hours. */
export const FIT_SHARE_WINDOW_MS: number = 6 * 3_600_000;
/** The share under which the owner of a waiting job gets one line. */
export const FIT_SHARE_LOW = 0.1;
/** The least number of samples for a line. With fewer samples, the share tells nothing about the size. */
export const FIT_SHARE_MIN_SAMPLES = 30;

/** The share of the recent samples in which a size fitted. */
export interface FitShare {
  /** The size of the request in MB. */
  readonly memoryMb: number;
  /** The available memory in MB that the size needs: the size and the memory reserve. */
  readonly needMb: number;
  /** The number of samples in the window. */
  readonly samples: number;
  /** The number of samples in which the size fitted. */
  readonly fitted: number;
  /** `fitted / samples`, from 0 to 1. */
  readonly share: number;
  /** The most available memory of a sample in MB. */
  readonly mostMb: number;
  /** The length of the window in ms. */
  readonly windowMs: number;
}

/** This function counts the samples of the available memory in which a size and the reserve fitted. With no sample, it gives `null`. */
export function fitShare(availableMb: readonly number[], memoryMb: number, reserveMb: number, windowMs: number = FIT_SHARE_WINDOW_MS): FitShare | null {
  if (availableMb.length === 0) return null;
  const needMb = memoryMb + reserveMb;
  let fitted = 0;
  let mostMb = 0;
  for (const available of availableMb) {
    if (available >= needMb) fitted += 1;
    if (available > mostMb) mostMb = available;
  }
  return { memoryMb, needMb, samples: availableMb.length, fitted, share: fitted / availableMb.length, mostMb, windowMs };
}

/** This function tells if a size fitted in too few of the recent samples, so the owner of the job gets a line. */
export function isLowShare(share: FitShare): boolean {
  return share.samples >= FIT_SHARE_MIN_SAMPLES && share.share < FIT_SHARE_LOW;
}

const gb = (mb: number): string => `${(mb / 1024).toFixed(1)} GB`;

/** This function gives the line for the owner of a job, with the size and the share. */
export function fitShareText(share: FitShare): string {
  const hours = Math.round(share.windowMs / 3_600_000);
  const percent = share.fitted === 0 ? "none" : `${(share.share * 100).toFixed(1)} %`;
  return (
    `the size of ${gb(share.memoryMb)} fitted in ${percent} of the samples of the last ${hours} hours. ` +
    `It needs ${gb(share.needMb)} available, and the most was ${gb(share.mostMb)}. Ask for less memory, or run the job later.`
  );
}
