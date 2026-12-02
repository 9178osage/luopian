/** What electron/preload.cjs exposes about the native window. */
export type DesktopWindowBridge = {
  isWindowVisible: () => boolean;
  onWindowVisibility: (listener: (visible: boolean) => void) => () => void;
  setPendingLocale?: (locale: "zh" | "en" | null, choice?: number) => void;
  getPendingLocale?: () => { locale: "zh" | "en"; choice: number } | null;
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

/**
 * Keeps document visibility and the native window bridge under one hidden
 * transition state, so duplicate events across the two channels never desync.
 */
export function watchPageVisibility({
  isHidden,
  subscribeDocument,
  subscribeWindow,
  onChange,
}: {
  isHidden: () => boolean;
  subscribeDocument: (listener: () => void) => () => void;
  subscribeWindow?: (listener: () => void) => () => void;
  onChange: (hidden: boolean) => void;
}) {
  let wasHidden = isHidden();
  function sync() {
    const next = isHidden();
    if (next === wasHidden) return;
    wasHidden = next;
    onChange(next);
  }
  const stopDocument = subscribeDocument(sync);
  const stopWindow = subscribeWindow?.(sync);
  return () => {
    stopDocument();
    stopWindow?.();
  };
}
