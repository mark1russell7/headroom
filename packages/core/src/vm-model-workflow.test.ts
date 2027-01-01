import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const ROOT = new URL("../../../", import.meta.url);
const WORKFLOW = new URL(".github/workflows/vm-model.yml", ROOT);

/**
 * This function gives the text of the workflow that operates the model test in a virtual machine (H334). Before the workflow is
 * in its folder, the text comes from the added lines of its patch.
 */
function workflow(): string {
  if (existsSync(WORKFLOW)) return readFileSync(WORKFLOW, "utf8");
  const lines = readFileSync(new URL("notes/vm-model-workflow.patch", ROOT), "utf8").split("\n");
  return lines.filter((line) => line.startsWith("+") && !line.startsWith("+++")).map((line) => line.slice(1)).join("\n");
}

/** This function gives the command that the guest starts. */
function argv(text: string): string[] {
  return JSON.parse(/^ {6}argv: '(.+)'$/m.exec(text)?.[1] ?? "[]") as string[];
}

describe("the workflow of the room model in a virtual machine", () => {
  const text = workflow();

  it("starts the model test, the test of the link and the lab of the canary, from the folder of each package", () => {
    const [shell, flag, script = ""] = argv(text);
    expect([shell, flag]).toEqual(["sh", "-c"]);
    const runs = [...script.matchAll(/--filter @headroom\/(\w+) exec vitest run (\S+)/g)].map((match) => `packages/${match[1]}/${match[2]}`);
    expect(runs).toEqual(["packages/core/src/room-model.test.ts", "packages/daemon/src/room-link.test.ts", "packages/daemon/src/canary-lab.test.ts"]);
    // Without the variable, the lab of the canary has no test to run, and its command is green with no read.
    expect(script).toContain("&& HEADROOM_CANARY_LAB=1 pnpm --filter @headroom/daemon exec vitest run src/canary-lab.test.ts ");
    // With `&&`, a red first file ends the command with its code. With `;`, the second file would hide it.
    expect(script).not.toMatch(/;|\|/);
  });

  it("names only files that are there, so a new name of a module does not switch the gate off", () => {
    const paths = [...text.matchAll(/^ {12}(packages\/\S+)$/gm)].map((match) => match[1] as string);
    expect(paths).toContain("packages/core/src/room-model.test.ts");
    expect(paths).toContain("packages/core/src/room-shares.ts");
    expect(paths.filter((path) => !existsSync(new URL(path, ROOT)))).toEqual([]);
  });

  it("pins the workflow of the labs to a commit, and gives it the token that tells this commit", () => {
    expect(text).toMatch(/id-token: write\n {4}uses: metrograph-labs\/systems\/\.github\/workflows\/vm-run\.yml@[0-9a-f]{40} /);
  });

  it("does not take a run with no guest as a pass", () => {
    // The workflow of the labs ends green on a runner with no KVM, so the last job reads its outputs.
    expect(text).toContain('if [ "$PRESENT" != true ] || [ "$ENDED" != exit ] || [ "$STATUS" != 0 ]; then');
    for (const name of ["present", "ended", "status"]) expect(text).toContain(`needs.model.outputs.${name} }}`);
  });
});
