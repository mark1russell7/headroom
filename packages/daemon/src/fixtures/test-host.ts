import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { hostPolicy, tracingInterceptor, type AnyProcedure } from "@procedures/client";
import { createProcedureHost, peerHostOptions } from "@procedures/peer";
import { DEFAULT_PORT, daemonPolicy, daemonRegistry } from "../serve-parts.ts";

/** This function starts an HTTP host of procedures on a free port, with the policy of the daemon. With the token `null`, the host takes each call, as an arbiter does. It gives the endpoint and the stop. */
export async function startTestHost(procedures: readonly AnyProcedure[], token: string | null): Promise<{ readonly endpoint: string; readonly stop: () => Promise<void> }> {
  const base = peerHostOptions(
    {
      id: "headroom-test",
      transports: [{ type: "http", port: DEFAULT_PORT, host: "127.0.0.1", basePath: "/api" }],
      registry: daemonRegistry(procedures),
      policy: token === null ? hostPolicy({ expose: procedures.map((each) => each.path.join(".")), interceptors: [tracingInterceptor({ onSpan: () => undefined })] }) : daemonPolicy(token),
    },
    "headroom",
  );
  const host = createProcedureHost({ ...base, listen: undefined });
  const server = createServer((req, res) => {
    if (!host.handler(req, res)) {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`,
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
