import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { Locale } from "./i18n.ts";

const PREFERENCES_FILENAME = "preferences.json";
const flushPreferencesKey = Symbol.for("luopian.flushPreferences");

type WriteRequest = {
  locale: Locale;
  choice?: number;
  resolve: (locale: Locale) => void;
  reject: (error: unknown) => void;
};

let queuedWrites: WriteRequest[] = [];
let activeDrain: Promise<void> | null = null;
// Only writes that completed their atomic rename advance committed state.
let committedChoice = 0;
let committedLocale: Locale | null = null;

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
  while (activeDrain) await activeDrain;
}

/** Resets in-memory writer state for isolated tests. */
export function resetPreferencesState() {
  queuedWrites = [];
  committedChoice = 0;
  committedLocale = null;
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

/** A usable choice number: a positive safe integer, or undefined. */
export function parseChoice(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

async function writeAtomically(locale: Locale): Promise<boolean> {
  const file = preferencesPath();
  if (!file) return false;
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
  return true;
}

function selectBatchWinner(batch: WriteRequest[]) {
  let batchMaxChoice = committedChoice;
  let winner: WriteRequest | null = null;
  for (const entry of batch) {
    if (entry.choice === undefined) {
      winner = entry;
      continue;
    }
    if (entry.choice < batchMaxChoice && (committedLocale !== null || winner !== null)) {
      continue;
    }
    batchMaxChoice = Math.max(batchMaxChoice, entry.choice);
    winner = entry;
  }
  return { winner, batchMaxChoice };
}

async function drainWrites() {
  try {
    while (queuedWrites.length > 0) {
      const batch = queuedWrites.splice(0);
      const { winner, batchMaxChoice } = selectBatchWinner(batch);
      if (!winner) {
        const current = committedLocale!;
        for (const entry of batch) entry.resolve(current);
        continue;
      }
      try {
        const wrote = await writeAtomically(winner.locale);
        if (wrote) {
          committedLocale = winner.locale;
          committedChoice = Math.max(committedChoice, batchMaxChoice);
        }
        const resolved = wrote ? committedLocale! : winner.locale;
        for (const entry of batch) entry.resolve(resolved);
      } catch (error) {
        for (const entry of batch) entry.reject(error);
      }
    }
  } finally {
    activeDrain = null;
  }
}

/**
 * Coalesces concurrent writes so only the newest waiting choice touches disk.
 * Every caller in a coalesced batch waits for that disk write and shares its
 * rejection on failure; committed state only advances after `rename` succeeds.
 *
 * `choice` numbers when the user made the choice; an older choice than the
 * latest committed choice changes nothing and resolves with the committed
 * language. An unnumbered write is applied on arrival without raising the
 * committed choice watermark.
 */
export async function writeSavedLocale(locale: Locale, choice?: number): Promise<Locale> {
  if (choice !== undefined && choice < committedChoice && committedLocale !== null) {
    await flushPreferences();
    return committedLocale;
  }
  return new Promise<Locale>((resolve, reject) => {
    queuedWrites.push({ locale, choice, resolve, reject });
    activeDrain ??= Promise.resolve().then(drainWrites);
  });
}

(globalThis as Record<symbol, unknown>)[flushPreferencesKey] = flushPreferences;
