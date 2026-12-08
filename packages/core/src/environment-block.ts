/**
 * The environment block of a Windows process start (H190). It is a plain function with no Windows call, so the
 * platform record and its tests use it on each platform (H283).
 */

/**
 * This function gives the environment block of `CreateProcessW` with `CREATE_UNICODE_ENVIRONMENT`: each `name=value` in
 * UTF-16, ended by a zero, and one more zero at the end. Windows wants the names in order, with no regard to case. Names
 * are not case-sensitive on Windows, so the first of two names that differ only in case stays. An empty name cannot go in a
 * block. Also a name with `=` after its first character, and a name or a value with a zero, cannot go in. They stay out.
 */
export function environmentBlock(env: Readonly<Record<string, string | undefined>>): Buffer {
  const seen = new Set<string>();
  const entries: [string, string][] = [];
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || name === "" || name.indexOf("=", 1) !== -1 || name.includes("\0") || value.includes("\0")) continue;
    const key = name.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push([name, value]);
  }
  entries.sort(([a], [b]) => {
    const left = a.toUpperCase();
    const right = b.toUpperCase();
    return left < right ? -1 : left > right ? 1 : 0;
  });
  const text = entries.map(([name, value]) => `${name}=${value}\0`).join("");
  return Buffer.from(`${text === "" ? "\0" : text}\0`, "utf16le");
}
