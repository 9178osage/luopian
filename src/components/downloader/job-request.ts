import { abortSignalTimeout } from "../../lib/abort-signal.ts";
import type { JobView } from "../../lib/downloader/types.ts";

export type PendingRequest = { key: string; id: string };

export function createRequestId() {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
  );
}

export function getOrCreateRequestId(
  slot: { current: PendingRequest | null },
  key: string,
  makeId: () => string = createRequestId,
) {
  if (slot.current?.key === key) return slot.current.id;
  const id = makeId();
  slot.current = { key, id };
  return id;
}

function isTerminalClientError(status: number) {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

export function partitionReplayedJobs(jobs: JobView[], fallbackError: string) {
  const active: JobView[] = [];
  const expired: JobView[] = [];
  for (const job of jobs) {
    if (job.expired) expired.push(job);
    else active.push(job);
  }
  return {
    active,
    expired,
    expiredError: expired.length ? expired[0].error || fallbackError : null,
  };
}

export type SourcePartMap = Record<string, string>;

export type PasteSelection = {
  previousValue: string;
  selectionStart: number;
  selectionEnd: number;
};

export function partUrlsForPasteSelection(
  current: SourcePartMap,
  { previousValue, selectionStart, selectionEnd }: PasteSelection,
  extractLinks: (raw: string) => string[],
): SourcePartMap {
  if (selectionStart <= 0 && selectionEnd >= previousValue.length) return {};
  const untouched = new Set([
    ...extractLinks(previousValue.slice(0, selectionStart)),
    ...extractLinks(previousValue.slice(selectionEnd)),
  ]);
  return Object.fromEntries(Object.entries(current).filter(([link]) => untouched.has(link)));
}

export function resolveTextareaPasteChange({
  previousValue,
  nextValue,
  nativeEvent,
  pasteSelection,
}: {
  previousValue: string;
  nextValue: string;
  nativeEvent: { inputType?: unknown; data?: unknown } | undefined;
  pasteSelection: PasteSelection | null;
}): { resetParts?: boolean; pasteSelection?: PasteSelection } | null {
  const inputType = typeof nativeEvent?.inputType === "string" ? nativeEvent.inputType : undefined;
  if (
    pasteSelection &&
    pasteSelection.previousValue === previousValue &&
    (inputType === undefined || inputType === "insertFromPaste")
  ) {
    return { pasteSelection };
  }
  if (inputType === "insertFromPaste") {
    const pastedData = typeof nativeEvent?.data === "string" ? nativeEvent.data : null;
    return { resetParts: pastedData === null || pastedData === nextValue };
  }
  return null;
}

export function resolveQueueUrls(links: readonly string[], partUrls: SourcePartMap) {
  return [...new Set(links.map((link) => partUrls[link] ?? link))];
}

export function nextPartUrlsAfterSourceChange(
  current: SourcePartMap,
  nextVideoLinks: readonly string[],
  resetParts = false,
): SourcePartMap {
  if (resetParts) return {};
  return Object.fromEntries(
    nextVideoLinks.flatMap((link) => (current[link] ? [[link, current[link]]] : [])),
  );
}

export function applySubmitReplay({
  created,
  fallbackError,
  unchangedSinceSubmit,
}: {
  created: JobView[];
  fallbackError: string;
  unchangedSinceSubmit: boolean;
}) {
  const { active, expired, expiredError } = partitionReplayedJobs(created, fallbackError);
  if (expiredError) {
    return {
      active,
      expiredError,
      sourceUpdate:
        unchangedSinceSubmit && active.length > 0
          ? { value: expired.map((job) => job.url).join("\n"), resetParts: true }
          : null,
    };
  }
  return {
    active,
    expiredError: null,
    sourceUpdate: unchangedSinceSubmit ? { value: "", resetParts: true } : null,
  };
}

export async function postIdempotentJobs({
  slot,
  key,
  payload,
  fallbackError,
  timeoutMs = 12_000,
  fetchImpl = fetch,
  makeId = createRequestId,
}: {
  slot: { current: PendingRequest | null };
  key: string;
  payload: Record<string, unknown>;
  fallbackError: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  makeId?: () => string;
}): Promise<JobView[]> {
  const requestId = getOrCreateRequestId(slot, key, makeId);
  const response = await fetchImpl("/api/jobs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...payload, requestId }),
    signal: abortSignalTimeout(timeoutMs),
  });
  if (response.ok) {
    const data = (await response.json()) as unknown;
    if (!Array.isArray(data)) throw new Error(fallbackError);
    slot.current = null;
    return data as JobView[];
  }
  const data = (await response.json().catch(() => null)) as { error?: unknown } | null;
  if (isTerminalClientError(response.status)) slot.current = null;
  throw new Error(typeof data?.error === "string" && data.error ? data.error : fallbackError);
}
