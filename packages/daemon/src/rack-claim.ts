/**
 * The claim of the canary at an arbiter above the hosts (H336). An arbiter gives each job id to one holder at a time, and it
 * grants no memory. Its procedure is `claims.take`, with the form of the public package `@runner-dispatch/dispatcher`.
 *
 * The procedure has no release: a claim ends after its term. Thus the canary takes one claim in each round, with the term
 * `CANARY_TTL_MS`. The next round makes the term of the same claim longer, and a stopped canary leaves no claim behind.
 *
 * The file `arbiter.json` in the folder of the settings turns the level on. An arbiter takes only the holders that it knows.
 */
import { BAD_ANSWER, BAD_SETTINGS, CANARY_TTL_MS } from "@headroom/core";
import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { seedOf } from "@mark1russell7/rigor-generators";
import { z } from "zod";
import { callWithin } from "./call-limit.ts";
import { CANARY_CALL_MS, type CanaryClaimHop } from "./canary.ts";
import { connectOpen, type Connection } from "./client.ts";
import { loadSettings } from "./settings-file.ts";

/** The name of the level of the arbiter. It is an attribute of the metrics. */
export const RACK_HOP = "rack";
/** The repository in each claim of the canary. No real repository has this name. */
export const CANARY_REPOSITORY = "headroom/canary";

/** The arbiter of this computer, from `arbiter.json`. */
export interface ArbiterSettings {
  /** The base URL of the host with the procedure `claims.take`. */
  readonly endpoint: string;
  /** The name of the canary of this computer at the arbiter. Each computer has its own name. */
  readonly holder: string;
}

/** The answer of an arbiter: the holder of the claim, and the rest of its term in seconds. */
export interface ClaimAnswer {
  readonly granted: boolean;
  readonly holder: string;
  readonly seconds: number;
}

const name = z.string().trim().min(1).max(200);
const settingsSchema = z.object({ endpoint: z.string(), holder: name }).strict();
const answerSchema = z.object({ granted: z.boolean(), holder: name, seconds: z.number().nonnegative() });

/** This function tells if a text is the base URL of a host, with no name, password, query or fragment in it. */
function isBaseUrl(text: string): boolean {
  if (!URL.canParse(text)) return false;
  const url = new URL(text);
  return /^https?:$/.test(url.protocol) && url.username === "" && url.password === "" && url.search === "" && url.hash === "";
}

/** This function reads the settings of the arbiter from the text of `arbiter.json`. It throws with the cause when they are bad. */
export function parseArbiter(text: string): ArbiterSettings {
  const settings = settingsSchema.parse(JSON.parse(text));
  if (!isBaseUrl(settings.endpoint)) throw withErrorKind(new Error("the endpoint is not an http URL, or it has a password or a query"), BAD_SETTINGS);
  return settings;
}

/** This function reads the file `path`. It gives `null` when the file does not exist, and an error for a bad file. It does not throw. */
export function loadArbiter(path: string, readText?: (path: string) => string): ArbiterSettings | Error | null {
  return loadSettings(path, parseArbiter, readText);
}

/**
 * This function gives the job id of the canary of a holder, from 1 up to 2^32. Two computers have two ids, so they do not take
 * the claim of each other. The ids of the real jobs of GitHub are larger.
 */
export function canaryJobId(holder: string): number {
  return 1 + seedOf(`${CANARY_REPOSITORY} ${holder}`);
}

/**
 * This function gives the level of an arbiter whose settings are bad. Each round is held, with the cause. Without this level,
 * a daemon with a bad `arbiter.json` looks as a daemon that has no arbiter.
 */
export function badRackHop(error: Error): CanaryClaimHop {
  return { name: RACK_HOP, holder: "", take: () => Promise.reject(error) };
}

/** This function gives the level of the arbiter for the canary. */
export function rackHop(settings: ArbiterSettings, connection: Pick<Connection, "call"> = connectOpen(settings.endpoint), limitMs: number = CANARY_CALL_MS): CanaryClaimHop {
  const { holder } = settings;
  const request = { repository: CANARY_REPOSITORY, jobId: canaryJobId(holder), holder, seconds: CANARY_TTL_MS / 1000 };
  return {
    name: RACK_HOP,
    holder,
    take: async () => {
      const answer = answerSchema.safeParse(await callWithin<unknown>(connection, ["claims", "take"], request, limitMs));
      if (!answer.success) throw withErrorKind(new Error("the answer of the arbiter does not have the form of a claim", { cause: answer.error }), BAD_ANSWER);
      return answer.data;
    },
  };
}
