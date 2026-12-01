/** What electron/preload.cjs exposes about the native window. */
export type DesktopWindowBridge = {
  isWindowVisible: () => boolean;
  onWindowVisibility: (listener: (visible: boolean) => void) => () => void;
  setPendingLocale?: (locale: "zh" | "en" | null, choice?: number) => void;
  nextLocaleChoice?: (locale: "zh" | "en") => number | null;
};

export function desktopWindowBridge(scope: object = globalThis): DesktopWindowBridge | null {
  const bridge = (scope as { luopianDesktop?: Partial<DesktopWindowBridge> }).luopianDesktop;
  return typeof bridge?.isWindowVisible === "function" &&
    typeof bridge.onWindowVisibility === "function"
    ? (bridge as DesktopWindowBridge)
    : null;
}

/** Hidden tab, or a native window that is hidden or minimized. */
export function isPageHidden(
  doc: Pick<Document, "visibilityState">,
  bridge: DesktopWindowBridge | null,
) {
  return doc.visibilityState === "hidden" || (bridge !== null && !bridge.isWindowVisible());
}
