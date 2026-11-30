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

export async function readSavedLocale(): Promise<Locale | null> {
  await flushPreferences();
  const file = preferencesPath();
  if (!file) return null;
  try {
    const details = await lstat(file);
    if (!details.isFile() || details.size > 4096) return null;
    const parsed = JSON.parse(await readFile(file, "utf8")) as {
      schema?: unknown;
      locale?: unknown;
    };
    return parsed?.schema === 1 && (parsed.locale === "zh" || parsed.locale === "en")
      ? parsed.locale
      : null;
  } catch {
    return null;
  }
}

export async function writeSavedLocale(locale: Locale): Promise<Locale> {
  const run = pendingWrite
    .catch(() => undefined)
    .then(async () => {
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
