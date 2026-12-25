/**
 * The slot `docker` of an outer job and of its inner job, with a real daemon and a false `docker` program. The two
 * commands start containers, so the two leases ask for the slot. The inner job shares the slot of its outer job. Without
 * that rule, each outer job that starts containers in an inner job waits for itself.
 */
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { Store } from "@headroom/core";
import { describe, expect, it } from "vitest";
import { connectTo } from "./client.ts";
import { removeFolder, withCleanup } from "./fixtures/test-cleanup.ts";
import { startTestDaemon, type TestDaemon } from "./fixtures/test-daemon.ts";

const cli = join(import.meta.dirname, "cli.ts");

describe.runIf(process.platform === "linux")("the slot docker of an inner job", () => {
  it("is the slot of its outer job", async () => {
    const home = mkdtempSync(join(tmpdir(), "headroom-slots-"));
    const bin = join(home, "bin");
    mkdirSync(bin);
    // `docker compose up` starts an inner run of `docker run`, as a script of a lab does. `docker run` ends at once.
    writeFileSync(join(bin, "docker"), `#!/bin/sh\n[ "$1" = run ] && exit 0\nexec "${process.execPath}" "${cli}" run --mem 50m --wait 30s --keep --job inner -- docker run lab\n`);
    chmodSync(join(bin, "docker"), 0o755);
    const env = { ...process.env, HEADROOM_HOME: home, HEADROOM_HOLDER: "tests", HEADROOM_LEASE: "", PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}` };
    let daemon: TestDaemon | null = null;
    await withCleanup(
      async () => {
        daemon = await startTestDaemon({ cli, home, env, args: ["--reserve", "0m"] });
        const client = spawn(process.execPath, [cli, "run", "--mem", "50m", "--keep", "--job", "outer", "--", "docker", "compose", "up"], { cwd: home, env, stdio: "ignore" });
        const code = await new Promise((resolve) => client.once("exit", resolve));
        const job = (query: string): Promise<unknown> => connectTo((daemon as TestDaemon).discovery).call(["resources", "job"], { query });
        expect(await job("inner")).toMatchObject([{ state: "exited", exitCode: 0 }]);
        expect(await job("outer")).toMatchObject([{ state: "exited", exitCode: 0 }]);
        expect(code).toBe(0);
        // The two leases have the slot in their amounts, so the inner job did ask for it. The daemon stops before the read.
        await (daemon as TestDaemon | null)?.stop();
        daemon = null;
        const store = new Store(join(home, "headroom.db"));
        const amounts = ["inner", "outer"].map((name) => store.leasesOfJob(name).map((lease) => lease.amounts));
        store.close();
        expect(amounts).toEqual([[expect.objectContaining({ docker: 1 })], [expect.objectContaining({ docker: 1 })]]);
      },
      [() => daemon?.stop(), () => removeFolder(home)],
    );
  }, 90_000);
});
