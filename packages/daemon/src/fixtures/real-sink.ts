/** A real OTLP sink for a test: `@mark1russell7/otel-sink` in this process, with its store in a file. */
import { Server, type AddressInfo } from "node:net";
import { embeddedProcess, localDev } from "@mark1russell7/service";
import { declare, type Options } from "@mark1russell7/otel-sink";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { readingMetrics, type Readings } from "../readings.ts";
import { SERVICE_NAME } from "../spans.ts";
import { HOST_NAME_ATTRIBUTE } from "../telemetry.ts";

/** The running sink. */
export interface RealSink {
  readonly endpoint: string;
  readonly stop: () => Promise<void>;
}

/** This function starts the sink on the store file `path`. Its two servers get free ports from the system. `options` has the rules of the sink and the time between two prunes. */
export async function startRealSink(path: string, options: Pick<Options, "rules" | "pruneEverySeconds"> = {}): Promise<RealSink> {
  // The sink does not tell the port that it got for the port 0. Thus this function reads the port of each server that listens.
  const ports: number[] = [];
  const listen = Server.prototype.listen;
  Server.prototype.listen = function (this: Server, ...args: unknown[]): Server {
    this.once("listening", () => ports.push((this.address() as AddressInfo).port));
    return Reflect.apply(listen, this, args) as Server;
  } as typeof listen;
  try {
    const life = await declare({ port: 0, probePort: 0, profile: localDev, path, ...options }).run({ process: embeddedProcess() });
    if (life.state !== "running") throw new Error(`The sink did not start: ${life.errors.join(", ")}`);
    // The server of the probes listens first, then the server of the API.
    return {
      endpoint: `http://127.0.0.1:${ports[1]}`,
      stop: async () => {
        await life.shutdown("the end of the test");
      },
    };
  } finally {
    Server.prototype.listen = listen;
  }
}

/** This function sends the readings of one computer to the sink, as the daemon of that computer does. */
export async function sendReadings(endpoint: string, host: string | null, read: () => Readings, service: string = SERVICE_NAME): Promise<void> {
  const provider = new MeterProvider({
    resource: resourceFromAttributes({ "service.name": service, ...(host === null ? {} : { [HOST_NAME_ATTRIBUTE]: host }) }),
    readers: [new PeriodicExportingMetricReader({ exporter: new OTLPMetricExporter({ url: `${endpoint}/v1/metrics` }), exportIntervalMillis: 3_600_000 })],
  });
  const metrics = readingMetrics(read, provider.getMeter(service));
  // The shutdown exports one time.
  await provider.shutdown();
  metrics.stop();
}
