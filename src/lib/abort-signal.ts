function abortController() {
  return new AbortController();
}

export function abortSignalTimeout(milliseconds: number): AbortSignal {
  const native = AbortSignal.timeout;
  if (typeof native === "function") return native.call(AbortSignal, milliseconds);
  const controller = abortController();
  const timer = setTimeout(() => controller.abort(), milliseconds);
  timer.unref?.();
  return controller.signal;
}

export function anyAbortSignal(signals: AbortSignal[]): AbortSignal {
  const native = AbortSignal.any;
  if (typeof native === "function") return native.call(AbortSignal, signals);
  if (signals.length === 1) return signals[0]!;
  const controller = abortController();
  const listeners = new Map<AbortSignal, () => void>();
  const finish = (signal: AbortSignal) => {
    for (const [source, listener] of listeners) source.removeEventListener("abort", listener);
    listeners.clear();
    if (!controller.signal.aborted) controller.abort(signal.reason);
  };
  for (const signal of signals) {
    if (signal.aborted) {
      finish(signal);
      break;
    }
    const listener = () => finish(signal);
    listeners.set(signal, listener);
    signal.addEventListener("abort", listener, { once: true });
  }
  return controller.signal;
}
