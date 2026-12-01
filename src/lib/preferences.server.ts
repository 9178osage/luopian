import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { Locale } from "./i18n.ts";

const PREFERENCES_FILENAME = "preferences.json";
const flushPreferencesKey = Symbol.for("luopian.flushPreferences");

let pendingWrite: Promise<unknown> = Promise.resolve();

function preferencesPath(): string | null {
  if (process.env.LUOPIAN_PREFERENCES_FILE) {
    return path.resolve(process.env.LUOPIAN_PREFERENCES_FILE);
  }
  if (process.env.LUOPIAN_DESKTOP !== "1") return null;
  if (process.env.LUOPIAN_USER_DATA) {
    return path.join(path.resolve(process.env.LUOPIAN_USER_DATA), PREFERENCES_FILENAME);
  }
  if (process.env.LUOPIAN_ROOT) {
    return path.join(path.dirname(path.resolve(process.env.LUOPIAN_ROOT)), PREFERENCES_FILENAME);
  }
  const home = os.homedir();
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", "Luopian", PREFERENCES_FILENAME);
  }
  if (process.platform === "win32") {
    return path.join(
      process.env.APPDATA || path.join(home, "AppData", "Roaming"),
      "Luopian",
      PREFERENCES_FILENAME,
    );
  }
  return path.join(os.tmpdir(), "luopian-preferences.json");
}

export async function flushPreferences() {
  await pendingWrite.catch(() => undefined);
}

export type SavedPreferences =
  { state: "saved"; locale: Locale } | { state: "missing" } | { state: "invalid" };

/** A preferences file that exists but could not be read, e.g. EACCES. Retrying may work. */
export class PreferencesReadError extends Error {
  constructor(cause: unknown) {
    super("Could not read preferences.", { cause });
  }
}

function isMissing(error: unknown) {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

/**
 * Reads the saved preferences. Only a file that does not exist is "missing";
 * any other read failure throws PreferencesReadError so callers do not treat
 * an unreadable file as a fresh install.
 */
export async function readSavedPreferences(): Promise<SavedPreferences> {
  await flushPreferences();
  const file = preferencesPath();
  if (!file) return { state: "missing" };
  let raw: string;
  try {
    const details = await lstat(file);
    if (!details.isFile() || details.size > 4096) return { state: "invalid" };
    raw = await readFile(file, "utf8");
  } catch (error) {
    if (isMissing(error)) return { state: "missing" };
    throw new PreferencesReadError(error);
  }
  try {
    const parsed = JSON.parse(raw) as { schema?: unknown; locale?: unknown } | null;
    return parsed?.schema === 1 && (parsed.locale === "zh" || parsed.locale === "en")
      ? { state: "saved", locale: parsed.locale }
      : { state: "invalid" };
  } catch {
    return { state: "invalid" };
  }
}

/** The saved locale, or null when none is saved. Throws PreferencesReadError on read errors. */
export async function readSavedLocale(): Promise<Locale | null> {
  const saved = await readSavedPreferences();
  return saved.state === "saved" ? saved.locale : null;
}

let writeGeneration = 0;
// The newest choice accepted in this service's lifetime, by when it was made.
let acceptedChoice = 0;
let acceptedLocale: Locale | null = null;

/** A usable choice number: a positive safe integer, or undefined. */
export function parseChoice(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/**
 * Writes run one at a time in arrival order. A write that is still waiting when
 * a newer one arrives is skipped, so the file always ends with the last choice.
 *
 * `choice` numbers when the user made the choice (see nextChoice in
 * preferences-sync.ts); the page and the main process send the same number for
 * the same choice. A write for an older choice that arrives late changes
 * nothing and resolves with the newest accepted language. A write without a
 * number is always applied, as if made on arrival.
 */
export async function writeSavedLocale(locale: Locale, choice?: number): Promise<Locale> {
  if (choice !== undefined && choice < acceptedChoice && acceptedLocale !== null) {
    await pendingWrite.catch(() => undefined);
    return acceptedLocale;
  }
  acceptedChoice = Math.max(acceptedChoice, choice ?? Date.now());
  acceptedLocale = locale;
  const generation = ++writeGeneration;
  const run = pendingWrite
    .catch(() => undefined)
    .then(async () => {
      if (generation !== writeGeneration) return locale;
      const file = preferencesPath();
      if (!file) return locale;
      const dir = path.dirname(file);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const temporary = path.join(dir, `${path.basename(file)}.${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, JSON.stringify({ schema: 1, locale }), {
          flag: "wx",
          mode: 0o600,
        });
        await rename(temporary, file);
      } finally {
        await rm(temporary, { force: true }).catch(() => undefined);
      }
      return locale;
    });
  pendingWrite = run;
  return run;
}

(globalThis as Record<symbol, unknown>)[flushPreferencesKey] = flushPreferences;
