/** A false OTLP sink for a test: it keeps each post of an exporter. It is on a free port that the system gives. */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** One post of an exporter. */
export interface SinkPost {
  readonly path: string;
  readonly type: string;
  readonly body: string;
}

/** One log record or one span of a post, with the fields that the tests read. */
export interface SinkRecord {
  readonly name?: string;
  readonly eventName?: string;
  readonly body?: { readonly stringValue?: string };
  readonly severityText?: string;
  readonly traceId?: string;
  readonly spanId?: string;
}

/** The running sink. */
export interface TestSink {
  readonly endpoint: string;
  readonly posts: readonly SinkPost[];
  /** This function gives each log record of the posts. */
  readonly logRecords: () => SinkRecord[];
  /** This function gives each span of the posts. */
  readonly spans: () => SinkRecord[];
  readonly stop: () => Promise<void>;
}

/** This function starts the sink. */
export async function startTestSink(): Promise<TestSink> {
  const posts: SinkPost[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      posts.push({ path: req.url ?? "", type: req.headers["content-type"] ?? "", body: Buffer.concat(chunks).toString("utf8") });
      res.setHeader("content-type", "application/json");
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const bodies = <T>(path: string): T[] => posts.filter((post) => post.path === path).map((post) => JSON.parse(post.body) as T);
  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    posts,
    logRecords: () =>
      bodies<{ resourceLogs?: { scopeLogs: { logRecords: SinkRecord[] }[] }[] }>("/v1/logs").flatMap((body) =>
        (body.resourceLogs ?? []).flatMap((each) => each.scopeLogs.flatMap((scope) => scope.logRecords)),
      ),
    spans: () =>
      bodies<{ resourceSpans?: { scopeSpans: { spans: SinkRecord[] }[] }[] }>("/v1/traces").flatMap((body) =>
        (body.resourceSpans ?? []).flatMap((each) => each.scopeSpans.flatMap((scope) => scope.spans)),
      ),
    stop: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
