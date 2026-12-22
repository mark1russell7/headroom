/**
 * The programs that `headroom reap` does not take for a session.
 *
 * The parent link alone does not prove that a session started a process. On 2026-11-19, the list of the orphans had
 * `OneDrive.Sync.Service`: its recorded parent started 1.6 s before it. But Windows starts that program for the user, and a
 * session does not. A reap then stops a program of the user.
 *
 * Thus the reap class of a process is a query over facts. A process is no reap case in each of these cases:
 *
 * - Its image is the image of a registered service.
 * - Its image is under the Windows folder.
 * - Its image is in the catalog of known user apps.
 * - Its image is not readable, because then no fact shows that a session can own it.
 */

import { programName } from "./owners.ts";

/** The class of a program that headroom keeps: `service`, `system`, `user-app` or `unreadable`. */
export type KeptClass = "service" | "system" | "user-app" | "unreadable";

/** The refusal of a program: its class for a count, and its reason for a person. */
export interface KeptProgram {
  readonly class: KeptClass;
  /** The reason as the end of a sentence: "it is the program of a registered service". */
  readonly reason: string;
}

/** The facts of one process for `keptProgram()`. */
export interface ProgramFacts {
  /** The name of the program, for example `OneDrive.exe`. */
  readonly name: string;
  /** The full path of the image, `null` when the read failed, or `undefined` when the platform has no such read. */
  readonly image: string | null | undefined;
  /** The images of the registered services of the system. */
  readonly services: readonly string[];
  /** The Windows folder, for example `C:\Windows`. */
  readonly systemFolder: string;
}

/** One known user app: its name for a person, and the names of its programs, in lower case and with no `.exe`. */
export interface UserApp {
  readonly app: string;
  readonly programs: readonly string[];
}

/** The catalog of the known user apps: the desktop or the user starts them, and a session does not own them. */
export const USER_APPS: readonly UserApp[] = [
  { app: "OneDrive", programs: ["onedrive", "onedrive.sync.service", "onedrivestandaloneupdater", "filecoauth", "microsoft.sharepoint"] },
  { app: "the AMD software", programs: ["radeonsoftware", "amdrsserv", "amdrssrcext", "amdow", "cncmd", "atieclxx", "atiesrxx"] },
  { app: "the editor", programs: ["code", "cursor", "devenv"] },
  { app: "the browser", programs: ["chrome", "msedge", "msedgewebview2", "firefox", "brave"] },
];

/** The programs that run the code of others. A service can use one, so its image does not name the service. */
const INTERPRETERS: ReadonlySet<string> = new Set(["node", "python", "pythonw", "java", "javaw", "bun", "deno", "dotnet"]);

/** The folders of the browsers that a test tool downloads. A session starts such a browser, so it is no app of the user. */
const TEST_BROWSER = /\/(?:ms-playwright|playwright|puppeteer|\.local-browsers)\//;

/** This function gives a path in lower case with the slash `/`, so two forms of one Windows path are equal. */
function comparable(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\/\/\?\//, "").toLowerCase();
}

/** This function gives the name of the program of a path, in lower case and with no `.exe`. */
function programOfPath(path: string): string {
  return programName(comparable(path).split("/").at(-1) ?? "");
}

/**
 * This function gives the refusal of a process that is a service, a program of Windows or a known user app, or `null`. An
 * image that the platform cannot read also gives a refusal. With no read of the images, only the catalog decides.
 */
export function keptProgram({ name, image, services, systemFolder }: ProgramFacts): KeptProgram | null {
  const program = programName(name);
  if (typeof image === "string") {
    const path = comparable(image);
    if (!INTERPRETERS.has(program) && services.some((service) => comparable(service) === path)) return { class: "service", reason: "it is the program of a registered service" };
    if (path.startsWith(`${comparable(systemFolder).replace(/\/+$/, "")}/`)) return { class: "system", reason: "its program is in the Windows folder" };
    if (TEST_BROWSER.test(path)) return null;
  }
  const app = USER_APPS.find((each) => each.programs.includes(program));
  if (app !== undefined) return { class: "user-app", reason: `it is a program of ${app.app}, a known user app` };
  if (image !== null) return null;
  // An image that Windows refuses to show can be a service of the system. The name of its program then decides.
  if (!INTERPRETERS.has(program) && services.some((service) => programOfPath(service) === program)) return { class: "service", reason: "it has the name of a registered service" };
  return { class: "unreadable", reason: "headroom cannot read its image, so no fact shows that a session can own it" };
}
