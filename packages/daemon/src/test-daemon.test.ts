import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { startTestDaemon } from "./fixtures/test-daemon.ts";

it("tells that the port is in use, and does not wait for its time limit", async () => {
  // The cause of the flake of `shell-gone.test.ts`: the daemon stopped with EADDRINUSE, the test waited 30 seconds for
  // the discovery file, and then `headroom status --json` gave an empty text, because no daemon ran.
  const other = createServer();
  await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
  const home = mkdtempSync(join(tmpdir(), "headroom-port-"));
  const limitMs = 60_000;
  const from = Date.now();
  try {
    await expect(
      startTestDaemon({
        cli: join(import.meta.dirname, "cli.ts"),
        home,
        env: { ...process.env, HEADROOM_HOME: home },
        args: ["--reserve", "1"],
        port: (other.address() as AddressInfo).port,
        limitMs,
      }),
    ).rejects.toThrow("EADDRINUSE");
    expect(Date.now() - from).toBeLessThan(limitMs / 2);
  } finally {
    other.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
}, 90_000);
