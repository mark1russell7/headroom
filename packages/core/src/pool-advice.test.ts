import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { growingTagsText, POOL_TAG_ADVICE, poolTagAdvice } from "./pool-advice.ts";

/** The rows of the table in docs/DEV-DRIVE.md: the text of the tags and the text of the driver. */
function documented(): readonly { readonly tags: readonly string[]; readonly driver: string }[] {
  const page = readFileSync(join(import.meta.dirname, "../../../docs/DEV-DRIVE.md"), "utf8");
  const section = page.split("## The pool tags and their drivers")[1] ?? "";
  return section
    .split("\n")
    .filter((line) => line.startsWith("| `"))
    .map((line) => line.split("|").map((cell) => cell.trim()))
    .map((cells) => ({ tags: [...(cells[1] ?? "").matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? ""), driver: cells[2] ?? "" }));
}

describe("the advice of the pool tags", () => {
  it("has each tag of docs/DEV-DRIVE.md, and no other tag", () => {
    const rows = documented();
    expect(rows.length).toBeGreaterThanOrEqual(3);
    expect([...new Set(POOL_TAG_ADVICE.flatMap((each) => each.tags))].sort()).toEqual([...new Set(rows.flatMap((row) => row.tags))].sort());
    for (const { tags, driver } of POOL_TAG_ADVICE.filter((each) => each.driver.endsWith(".sys")))
      for (const tag of tags) expect(rows.some((row) => row.tags.includes(tag) && row.driver.includes(driver))).toBe(true);
  });

  it("gives one line for each growing tag, with its driver", () => {
    const lines = growingTagsText([{ tag: "MSb+", growthMb: 512.5 }, { tag: "DAL3", growthMb: 40 }, { tag: "Abc ", growthMb: 3 }]).split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe(" The tags that grow and do not fall back:");
    expect(lines[1]).toMatch(/^ {2}MSb\+ \+512\.5 MB an hour: refs\.sys\. .+\.$/);
    expect(lines[2]).toMatch(/^ {2}DAL3 \+40 MB an hour: amdkmdag\.sys\. .+\.$/);
    // A tag that is not in the table gets the command that finds its driver.
    expect(lines[3]).toBe("  Abc +3 MB an hour: To find its driver: headroom pool-tags --drivers.");
    expect(growingTagsText([])).toBe("");
  });

  it("knows a tag with a space at its end", () => {
    expect(poolTagAdvice("File ")?.tags).toEqual(["File"]);
    expect(poolTagAdvice("file")).toBeUndefined();
  });
});
