/**
 * The context of the traces of the daemon. The daemon starts the entry `/node/context` of `@mark1russell7/otel-ts`: the
 * context of OpenTelemetry and a tracer provider with the resource of the service. That entry loads no SDK of
 * `@opentelemetry/sdk-node`, no exporter and no instrumentation.
 *
 * - The export of the spans, the metrics and the log records has its settings in the file `otel.env` in the folder of
 *   headroom (`exportProcessors`). With no endpoint, the daemon loads no exporter, and no signal leaves the process.
 * - Each line of the log of the daemon is also a log record (`withDiagnostics`). It has the ids of the active span.
 * - With the export of the metrics, the daemon records the metrics of the Node runtime, for example the delay of the event
 *   loop (`nodejs.eventloop.delay.p99`). They feed the capacity model of the daemon.
 * - The host starts the context before its listeners, and its last stop phase, `flush the output`, stops it.
 * - Each procedure call is a span of the host (`tracingInterceptor` of `@procedures/client`, in `daemonPolicy`).
 * - Each call of the hook is a span (`runInIncomingSpan` of `@mark1russell7/otel-ts`), in the trace of the `traceparent` header of its caller.
 * - In a span of the host, a lease decision, a job start and a write of a lease row are child spans (`spans.ts`).
 * - Each line of the log of the daemon in a span gets the trace id and the span id of that span (`withTraceWords` of `@mark1russell7/otel-ts/trace-words`).
 * - The resource has the attribute `host.name`, so the sink keeps the spans and the metrics of each computer apart.
 * - A test gives a span processor with the exporter of its capture.
 */
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { diagnostics } from "@mark1russell7/otel-ts/log";
import { startNodeContext, type NodeContext, type NodeContextOptions } from "@mark1russell7/otel-ts/node/context";
import { loadOtelEnv, loggerProviderFromEnv, meterProviderFromEnv, spanProcessorsFromEnv, withRuntimeMetrics, type StoppableTelemetry } from "@mark1russell7/otel-ts/node/env";
import { SERVICE_NAME } from "./spans.ts";

/** The name of the service in the resource of each span, and the name of the tracer of the daemon. */
export { SERVICE_NAME };

/** This function gives the version of the daemon package, from its `package.json`. */
export function daemonVersion(): string {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: unknown };
  return typeof manifest.version === "string" ? manifest.version : "unknown";
}

/** The options of `startTelemetry`. */
export interface TelemetryOptions {
  /** The version of the daemon package: the attribute `service.version` of the resource. */
  readonly version: string;
  /** The span processors: the processors of `exportProcessors`, or the processor of the capture of a test. None keeps each span in the process. */
  readonly spanProcessors?: NodeContextOptions["spanProcessors"];
  /** The meter provider of `exportProcessors`. With it, the daemon also records the metrics of the Node runtime. */
  readonly meterProvider?: NodeContextOptions["meterProvider"];
  /** The logger provider of the log records, for example the capture of a test. None gives loggers that record nothing. */
  readonly loggerProvider?: NodeContextOptions["loggerProvider"];
  /** The environment of the resource detectors (`OTEL_NODE_RESOURCE_DETECTORS`). The default is `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** The name of the computer: the attribute `host.name` of the resource. The default is the host name of the operating system. */
  readonly hostName?: string;
  /** The commit of the code that runs: the attribute `vcs.ref.head.revision` of the resource. `null` or none gives no attribute. */
  readonly commit?: string | null;
}

/** The attribute of the resource with the name of the computer, from the semantic conventions of OpenTelemetry. */
export const HOST_NAME_ATTRIBUTE = "host.name";
/** The attribute of the resource with the commit of the code that runs, from the semantic conventions of OpenTelemetry. */
export const COMMIT_ATTRIBUTE = "vcs.ref.head.revision";

/**
 * This function registers the context of the traces of the daemon, with the resource of the service. With a meter provider,
 * it also records the metrics of the Node runtime, and its `shutdown()` stops them before the context. A second start before
 * the `shutdown()` of the first throws.
 */
export function startTelemetry(options: TelemetryOptions): StoppableTelemetry {
  const started: NodeContext = startNodeContext({
    serviceName: SERVICE_NAME,
    resourceAttributes: { "service.version": options.version, [HOST_NAME_ATTRIBUTE]: options.hostName ?? hostname(), ...(options.commit == null ? {} : { [COMMIT_ATTRIBUTE]: options.commit }) },
    ...(options.spanProcessors === undefined ? {} : { spanProcessors: options.spanProcessors }),
    ...(options.meterProvider === undefined ? {} : { meterProvider: options.meterProvider }),
    ...(options.loggerProvider === undefined ? {} : { loggerProvider: options.loggerProvider }),
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  return options.meterProvider === undefined ? started : withRuntimeMetrics(started);
}

/** The export of the spans, the metrics and the log records: its span processors, its providers and the endpoint that they send to. */
export interface SpanExport {
  readonly spanProcessors: NonNullable<NodeContextOptions["spanProcessors"]>;
  /** The meter provider of the export of the metrics, or `undefined` when the daemon does not export metrics. */
  readonly meterProvider?: NodeContextOptions["meterProvider"];
  /** The logger provider of the export of the log records, or `undefined` when the daemon does not export log records. */
  readonly loggerProvider?: NodeContextOptions["loggerProvider"];
  /** The value of `OTEL_EXPORTER_OTLP_ENDPOINT`, or `undefined` when the daemon does not export. */
  readonly endpoint: string | undefined;
  /** The base URL of the sink that gets the metrics, or `undefined` when the daemon does not export metrics. */
  readonly metricsSink?: string | undefined;
  /** The cause when the settings file is bad. The daemon then does not export. */
  readonly problem?: string;
}

/** This function gives the base URL of the sink of the metrics. A variable of the metrics replaces the variable of all signals. */
function metricsSinkOf(env: NodeJS.ProcessEnv): string | undefined {
  return env["OTEL_EXPORTER_OTLP_METRICS_ENDPOINT"]?.replace(/\/v1\/metrics\/?$/, "") || env["OTEL_EXPORTER_OTLP_ENDPOINT"];
}

/**
 * This function gives the export of the spans, the metrics and the log records. It sets each `OTEL_*` variable of the settings file `file`
 * that `env` does not have. With no value in `OTEL_EXPORTER_OTLP_ENDPOINT`, it gives no processor and no provider,
 * and it loads no exporter. A bad settings file does not stop the daemon: the function gives no export and the cause in
 * `problem`.
 */
export async function exportProcessors(file: string, env: NodeJS.ProcessEnv = process.env): Promise<SpanExport> {
  try {
    loadOtelEnv(file, env);
    // The meter provider first: it is a factory that starts nothing, so a failed load of the spans leaves nothing running.
    // Without `dropGoneGauges`, the SDK sends the last value of a drive again and again, also when the drive is gone.
    const meterProvider = await meterProviderFromEnv(env, { dropGoneGauges: true });
    const loggerProvider = await loggerProviderFromEnv(env);
    const spanProcessors = await spanProcessorsFromEnv(env);
    const exporting = spanProcessors.length > 0 || meterProvider !== undefined || loggerProvider !== undefined;
    return {
      spanProcessors,
      ...(meterProvider === undefined ? {} : { meterProvider, metricsSink: metricsSinkOf(env) }),
      ...(loggerProvider === undefined ? {} : { loggerProvider }),
      endpoint: exporting ? env["OTEL_EXPORTER_OTLP_ENDPOINT"] : undefined,
    };
  } catch (error) {
    return { spanProcessors: [], endpoint: undefined, problem: error instanceof Error ? error.message : String(error) };
  }
}

/** This function gives the names of the signals that the daemon exports, for the line of its start. */
export function exportedSignals(signals: SpanExport): string {
  return ["spans", ...(signals.meterProvider === undefined ? [] : ["metrics"]), ...(signals.loggerProvider === undefined ? [] : ["log records"])].join(" and ");
}

/** The name of the scope of the log records of the daemon. */
const LOG_SCOPE = "headroom";

/** The lines that tell a failure. Their log record has the severity `warn`, and each other line has the severity `info`. */
const FAILURE_LINE = /\b(failed|did not|cannot|could not)\b/i;

/**
 * This function gives a log that also emits each line as a log record, through `diagnostics()` of `@mark1russell7/otel-ts`.
 * The record has the text of the line with no trace words. It takes the ids of the active span from its context. With no
 * logger provider, a record goes nowhere and the line still goes to `log`. A failed record does not stop a line.
 */
export function withDiagnostics(log: (line: string) => void): (line: string) => void {
  const records = diagnostics(LOG_SCOPE, { version: daemonVersion() });
  return (line) => {
    try {
      if (FAILURE_LINE.test(line)) records.warn(line);
      else records.info(line);
    } catch {
      // A record that fails must not hide the line of the text file.
    }
    log(line);
  };
}
