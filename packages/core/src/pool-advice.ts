/**
 * The driver and the advice of the pool tags that grew before (H51). A pool alert names the tags that grow. A reader does
 * not know a tag of 4 letters. Thus the alert has one line for each tag, with its driver and the advice.
 *
 * The table is data from the measures in docs/DEV-DRIVE.md, "The pool tags and their drivers". `pool-advice.test.ts` compares
 * the two. A tag that is not in the table gets the command that finds its driver. The daemon does not search the driver
 * files itself, because this search takes some seconds.
 */

/** The driver of some pool tags, with the advice for a reader of the alert. */
export interface PoolTagAdvice {
  readonly tags: readonly string[];
  readonly driver: string;
  /** What the memory is, and what to do. One or more full sentences. */
  readonly advice: string;
}

export const POOL_TAG_ADVICE: readonly PoolTagAdvice[] = [
  {
    tags: ["MSb+", "MSpa", "MSde", "MSeb", "MSPi", "Refx"],
    driver: "refs.sys",
    advice: "This is heavy file work on a ReFS drive. Move the full test runs and the wide searches to CI, or do them one at a time.",
  },
  {
    tags: ["FMsl", "NtxI"],
    driver: "fltmgr.sys",
    advice: "These are the lists of the open files. Look again one hour after the file work stops. If the tag stays, plan a restart.",
  },
  { tags: ["DAL3"], driver: "amdkmdag.sys", advice: "The AMD display driver leaks memory at each process start. Lower the number of process starts." },
  {
    tags: ["File"],
    driver: "the file objects of Windows",
    advice: "With DAL3, this is the leak of the AMD display driver at each process start. With no DAL3, this is the open files.",
  },
];

/** A pool tag that grows and does not fall back. */
export interface GrowingTag {
  readonly tag: string;
  readonly growthMb: number;
}

/** This function gives the driver and the advice of a tag, or undefined for a tag that is not in the table. */
export function poolTagAdvice(tag: string): PoolTagAdvice | undefined {
  return POOL_TAG_ADVICE.find((each) => each.tags.includes(tag.trim()));
}

/** This function gives the text of the growing tags for an alert: one line for each tag, or "" with no tag. */
export function growingTagsText(growing: readonly GrowingTag[]): string {
  if (growing.length === 0) return "";
  const lines = growing.map(({ tag, growthMb }) => {
    const known = poolTagAdvice(tag);
    const rest = known === undefined ? "To find its driver: headroom pool-tags --drivers." : `${known.driver}. ${known.advice}`;
    return `\n  ${tag.trim()} +${growthMb} MB an hour: ${rest}`;
  });
  return ` The tags that grow and do not fall back:${lines.join("")}`;
}
