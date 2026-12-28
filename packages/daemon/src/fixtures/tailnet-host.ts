/** The host of the daemon for a test of the face of the tailnet. It has the two listeners, as `serve` starts them. */
import { Client, HttpTransport } from "@procedures/client";
import { LOCAL_LISTENER_KNOBS, peerHostOptions, type ProcedureHostOptions } from "@procedures/peer";
import { runProcedureHost } from "@procedures/server";
import { daemonPolicy, daemonRegistry } from "../serve-parts.ts";
import { readingsProcedure, type Readings } from "../readings.ts";
import { tailnetListener, withTailnet, type TailnetLimits, type TailnetListener, type TailnetSettings } from "../tailnet.ts";
import { withTraceWords } from "@mark1russell7/otel-ts/trace-words";

/** The token of the daemon in the tests. */
export const LOCAL_TOKEN = "local-token-of-the-daemon-for-the-tailnet-test";
/** The token of the tailnet in the tests. */
export const TAILNET_TOKEN = "tailnet-token-of-the-test-0123456789abcdef";

/** The readings that the host of a test gives. */
export const READINGS: Readings = {
  format: "headroom-readings/1",
  host: "host-a",
  at: 0,
  memory: { totalMb: 32_000, availableMb: 12_000, commitMb: 20_000, commitLimitMb: 40_000 },
  pressure: null,
  starts: { perMinute: 0, exact: false },
  disks: [],
  leases: { granted: 0, waiting: 0, waitingForCondition: 0 },
  tree: [],
  waits: { oldestMs: 0 },
  startLog: null,
  guests: null,
  guestsAt: null,
  book: null,
};

/** This function calls `path` at `baseUrl` with the bearer token `token`, and gives the last item of the answer. */
export async function call<T>(baseUrl: string, token: string | undefined, path: readonly string[]): Promise<T> {
  const client = new Client({ transport: new HttpTransport({ baseUrl, defaultHeaders: token === undefined ? {} : { Authorization: `Bearer ${token}` } }) });
  let last: { value: unknown } | undefined;
  for await (const item of client.stream({ service: path.slice(0, -1).join("."), operation: path.at(-1) ?? "" }, {})) last = { value: item };
  if (last === undefined) throw new Error("no answer");
  return last.value as T;
}

/** The options of `startTailnetHost`. */
export interface TailnetHostOptions {
  /** The list that gets the lines of the log. */
  readonly lines?: string[];
  readonly limits?: TailnetLimits;
  /** This function gives the answer of `readings.status`. It gets the readings of the tests. The default gives them with no change. */
  readonly read?: (readings: Readings) => Readings;
}

/** A started host: the URL of the procedures on 127.0.0.1, the listener of the tailnet, the lines of the log and the exit codes. */
export interface TailnetHost {
  readonly local: string;
  readonly tailnet: TailnetListener | null;
  readonly lines: readonly string[];
  readonly exits: readonly number[];
  readonly stop: () => Promise<void>;
}

/** This function starts the host on 127.0.0.1 at a free port, and the listener of the tailnet for `settings`. It throws when the host does not start. */
export async function startTailnetHost(settings: TailnetSettings | null, options: TailnetHostOptions = {}): Promise<TailnetHost> {
  const lines = options.lines ?? [];
  const read = options.read ?? ((readings: Readings) => readings);
  const exits: number[] = [];
  const log = withTraceWords((line) => void lines.push(line));
  const peer = peerHostOptions(
    { id: "headroom-start-test", transports: [{ type: "http", port: 0, host: "127.0.0.1", basePath: "/api" }], registry: daemonRegistry([readingsProcedure(() => read(READINGS))]), policy: daemonPolicy(LOCAL_TOKEN) },
    "headroom",
  );
  const base: ProcedureHostOptions = { ...peer, listen: [{ port: 0, host: "127.0.0.1", knobs: LOCAL_LISTENER_KNOBS }] };
  const tailnet = settings === null ? null : tailnetListener(settings, log, options.limits);
  const started = await runProcedureHost({
    name: "headroom-start-test",
    mode: "background",
    host: settings === null ? base : withTailnet(base, settings, LOCAL_TOKEN),
    declare: (svc, host) => tailnet?.declare(svc, host),
    log,
    run: { process: { on: () => () => undefined, exit: (code: number) => void exits.push(code) } },
  });
  const stop = async (): Promise<void> => {
    await started.life.shutdown("the end of the test", { code: 0 });
    await started.life.done;
  };
  const endpoints = started.host.info.endpoints().map((each) => each.address);
  const local = endpoints.find((each) => each.startsWith("http://127.0.0.1:"));
  if (started.life.state !== "running" || local === undefined) {
    await stop();
    throw new Error(`the host of the test did not start: ${started.life.errors.map(String).join("; ")} ${endpoints.join(", ")}`);
  }
  return { local, tailnet, lines, exits, stop };
}
