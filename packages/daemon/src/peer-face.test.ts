import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { Engine, Store } from "@headroom/core";
import { describe, expect, it } from "vitest";
import { PEER_ERRORS, PEER_HELP, PEER_META, PEER_USAGE, PeerInput, procedureHelp } from "./peer-face.ts";
import { resourceProcedures } from "./procedures.ts";

const flat = (text: string): string => text.replace(/\s+/g, " ");

/** This function runs the command line tool, as a user does. */
const cli = (...args: string[]) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), ...args], { encoding: "utf8" });
  return { status, out: stdout, err: stderr };
};

describe("the help text of headroom peer (h275)", () => {
  it("is the text of the procedure resources.peer", () => {
    const engine = new Engine({
      sampler: { memory: () => ({ totalMb: 1, availableMb: 1, commitMb: 1, commitLimitMb: 1, kernelPagedMb: 1, kernelNonpagedMb: 1 }), processes: () => [], close: () => undefined },
      store: new Store(":memory:"),
      sessionsDir: "/nowhere",
    });
    try {
      const peer = resourceProcedures(engine).find((each) => each.path.join(".") === "resources.peer");
      expect(peer?.metadata).toMatchObject({ description: PEER_META.description, args: PEER_META.args });
      const shown = (peer?.metadata as { description: string }).description.replace(/ \(H[\dH, ]+\)/g, "");
      expect(flat(PEER_HELP)).toContain(shown);
    } finally {
      engine.close();
    }
  });

  it("names the form of each platform, each error and each port", () => {
    const text = flat(PEER_HELP);
    expect(PEER_USAGE).toBe("headroom peer <localPort> <remotePort> [--json]");
    expect(text).toContain("On Windows, Claude Code is claude.exe");
    expect(text).toContain("On Linux, Claude Code is claude, or a program at .../claude/versions/<version>");
    for (const [code, cause] of Object.entries(PEER_ERRORS)) expect(text).toContain(`${code}: ${cause}.`);
    for (const name of ["localPort", "remotePort"] as const) expect(text).toContain(`<${name}>: ${PeerInput.shape[name].description}.`);
    expect(text).not.toMatch(/\(H\d/);
    for (const line of PEER_HELP.split("\n")) expect(line.length).toBeLessThanOrEqual(118);
  });

  it("changes with the words of a procedure", () => {
    expect(procedureHelp("peer", { description: "Give a thing (H1, H2).", args: ["localPort"] }, PeerInput)).toBe(
      ["headroom peer <localPort>", "               Give a thing.", "               <localPort>: The local port that the site sees: the port of its listener."].join("\n"),
    );
  });

  it("comes from headroom peer --help and from headroom help, with no daemon", { timeout: 60_000 }, () => {
    expect(cli("peer", "--help")).toEqual({ status: 0, out: `${PEER_HELP}\n`, err: "" });
    expect(cli("help").out).toContain(`  ${PEER_HELP}\n`);
    expect(cli("peer", "1")).toEqual({ status: 2, out: "", err: `Usage: ${PEER_USAGE}\n` });
  });
});
