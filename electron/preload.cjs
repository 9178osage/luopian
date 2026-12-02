/* eslint-disable @typescript-eslint/no-require-imports -- A sandboxed preload must be CommonJS. */
// Tells the page when the native window is hidden or minimized, which
// document.visibilityState does not report, so polling can pause.
const { contextBridge, ipcRenderer } = require("electron");

const channel = "luopian:window-visibility";
let visible = ipcRenderer.sendSync("luopian:get-window-visibility") === true;
const listeners = new Set();

ipcRenderer.on(channel, (_event, value) => {
  visible = value === true;
  for (const listener of listeners) listener(visible);
});

contextBridge.exposeInMainWorld("luopianDesktop", {
  // The newest language not yet confirmed saved (with the number of that
  // choice), or null. The main process sends it before the window closes.
  setPendingLocale: (value, choice) => {
    if (value === null) ipcRenderer.send("luopian:pending-locale", null);
    else if ((value === "zh" || value === "en") && Number.isSafeInteger(choice) && choice > 0) {
      ipcRenderer.send("luopian:pending-locale", { locale: value, choice });
    }
  },
  getPendingLocale: () => {
    const pending = ipcRenderer.sendSync("luopian:get-pending-locale");
    return (pending?.locale === "zh" || pending?.locale === "en") &&
      Number.isSafeInteger(pending?.choice) &&
      pending.choice > 0
      ? { locale: pending.locale, choice: pending.choice }
      : null;
  },
  nextLocaleChoice: (locale) => {
    if (locale !== "zh" && locale !== "en") return null;
    const choice = ipcRenderer.sendSync("luopian:next-locale-choice", locale);
    return Number.isSafeInteger(choice) && choice > 0 ? choice : null;
  },
  isWindowVisible: () => visible,
  onWindowVisibility: (listener) => {
    if (typeof listener !== "function") return () => undefined;
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
});
