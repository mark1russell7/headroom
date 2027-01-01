/**
 * A holder of a lease in its own process, as a client on another computer. Its lease has no process ID, so only the
 * heartbeats tell that the holder lives. It reads the discovery file of the first argument, takes one lease of 64 MB, and
 * sends a heartbeat each second. It writes the lease ID on its output after the grant.
 */
import { readFileSync } from "node:fs";
import type { Lease } from "@headroom/core";
import { connectTo } from "../client.ts";
import type { Discovery } from "../paths.ts";

const [file = "", job = "lab"] = process.argv.slice(2);
const connection = connectTo(JSON.parse(readFileSync(file, "utf8")) as Discovery);
/** The heartbeat limit of the broker. It is longer than the lab, so the broker does not end the lease before the canary finds it. */
const ttlMs = 3_600_000;
let lease = await connection.call<Lease>(["resources", "lease"], { holder: "lab", job, amounts: { memory: 64 }, ttlMs });
while (lease.state === "waiting") lease = await connection.call<Lease>(["resources", "wait"], { id: lease.id, timeoutMs: 10_000 });
if (lease.state !== "granted") throw new Error(`the lease of ${job} is ${lease.state}`);
process.stdout.write(`${lease.id}\n`);
setInterval(() => void connection.call(["resources", "renew"], { id: lease.id }), 1000);
