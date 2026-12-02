import type { Locale } from "./i18n.ts";

// The language currently shown, shared with views that may render outside
// LocaleProvider, such as the router's error page.
let current: Locale = "zh";
// True once the language is final: read from the service, or chosen by the user.
// A cached language shown while the read is retried is displayable, not confirmed.
let confirmed = false;
// How many readers are still trying to confirm it.
let readers = 0;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function getSharedLocale(): Locale {
  return current;
}

export function isSharedLocaleConfirmed() {
  return confirmed;
}

/** True when the language is not final and nobody is reading it any more. */
export function needsLocaleRead() {
  return !confirmed && readers === 0;
}

export function setSharedLocale(locale: Locale, options: { confirmed?: boolean } = {}) {
  const confirming = options.confirmed === true && !confirmed;
  if (locale === current && !confirming) return;
  current = locale;
  if (confirming) confirmed = true;
  notify();
}

/** Marks a read in progress. Call the returned function when it ends or is abandoned. */
export function claimLocaleRead() {
  readers += 1;
  notify();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    readers -= 1;
    notify();
  };
}

export function subscribeSharedLocale(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Resets shared locale state to unconfirmed default for isolated tests. */
export function resetSharedLocale() {
  current = "zh";
  confirmed = false;
  readers = 0;
  listeners.clear();
}
