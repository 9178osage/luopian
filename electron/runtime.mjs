// Small helpers for the Electron main process, kept free of Electron imports so
// they can be tested with Node.
import { lstat, readFile, rename, rm, stat } from "node:fs/promises";

/** Parses a URL from the renderer or a request without throwing on malformed input. */
export function parseUrl(value) {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** Reads a persisted desktop UI locale from `preferences.json` if valid. */
export async function readSavedLocaleFile(file) {
  try {
    const details = await lstat(file);
    if (!details.isFile() || details.size > 4096) return null;
    const saved = JSON.parse(await readFile(file, "utf8"));
    return saved?.schema === 1 && (saved.locale === "zh" || saved.locale === "en")
      ? saved.locale
      : null;
  } catch {
    return null;
  }
}

/**
 * Moves a log over `limit` bytes to `<file>.1`, replacing the previous one, so
 * a long-lived install keeps at most two logs.
 * @param {string} file @param {number} limit
 */
export async function rotateLog(file, limit) {
  const size = await stat(file).then(
    (details) => details.size,
    () => 0,
  );
  if (size <= limit) return false;
  const previous = `${file}.1`;
  await rm(previous, { force: true });
  await rename(file, previous);
  return true;
}
