/**
 * ============================================================================
 *  queue.ts — FIFO Offline Punch Queue for BioBridge Work Tablet Station
 * ============================================================================
 *
 *  Guarantees:
 *   1. FIFO ordering: auto-sync replays oldest punches first so IN -> OUT
 *      sequence inference remains chronological.
 *   2. Serialized access via `exclusive()` so UI submissions and background
 *      auto-sync never race on AsyncStorage.
 *   3. Permanent 4xx rejections (400, 403, 404) are retired so one invalid ID
 *      entry never stalls genuine punches queued behind it.
 */

import { readTabletQueue, writeTabletQueue } from "./storage";
import type {
  FlushDetail,
  FlushResult,
  QueuedTabletPunch,
  TabletClockPayload,
} from "./types";

let tail: Promise<unknown> = Promise.resolve();

function exclusive<T>(work: () => Promise<T>): Promise<T> {
  const run = tail.then(work, work);
  tail = run.catch(() => undefined);
  return run;
}

export function createClientPunchId(employeeRef: string, timestamp: number): string {
  const cleanRef = employeeRef.trim().toUpperCase().replace(/[^A-Za-z0-9_.-]/g, "") || "EMP";
  return `${cleanRef}:${timestamp}`;
}

export async function listQueuedPunches(): Promise<QueuedTabletPunch[]> {
  return readTabletQueue();
}

export async function enqueuePunch(
  payload: TabletClockPayload,
  meta?: { displayName?: string | null; branch?: string | null; error?: string }
): Promise<QueuedTabletPunch[]> {
  return exclusive(async () => {
    const queue = await readTabletQueue();
    if (!queue.some((entry) => entry.id === payload.clientPunchId)) {
      queue.push({
        id: payload.clientPunchId,
        payload,
        queuedAt: Date.now(),
        displayName: meta?.displayName ?? null,
        branch: meta?.branch ?? null,
        error: meta?.error,
      });
      await writeTabletQueue(queue);
    }
    return queue;
  });
}

export async function dropQueuedPunches(ids: string[]): Promise<QueuedTabletPunch[]> {
  return exclusive(async () => {
    const dropSet = new Set(ids);
    const next = (await readTabletQueue()).filter((entry) => !dropSet.has(entry.id));
    await writeTabletQueue(next);
    return next;
  });
}

export async function clearTabletQueue(): Promise<void> {
  return exclusive(async () => {
    await writeTabletQueue([]);
  });
}

export interface QueueSenderOutcome {
  ok: boolean;
  /** True when the server explicitly rejected this punch permanently (400/403/404). */
  permanentError?: boolean;
  /** True when connectivity or auth temporarily failed and flush should pause. */
  retryable?: boolean;
  message: string;
}

export async function flushTabletQueue(
  sender: (payload: TabletClockPayload) => Promise<QueueSenderOutcome>
): Promise<FlushResult> {
  const queue = await readTabletQueue();
  if (queue.length === 0) {
    return {
      attempted: 0,
      sent: 0,
      retired: 0,
      remaining: 0,
      message: "No pending punches.",
      details: [],
    };
  }

  const finishedIds: string[] = [];
  const details: FlushDetail[] = [];
  let sent = 0;
  let retired = 0;

  for (const entry of queue) {
    const outcome = await sender(entry.payload);
    if (outcome.ok) {
      sent += 1;
      finishedIds.push(entry.id);
      details.push({ id: entry.id, ok: true, message: outcome.message });
      continue;
    }

    if (outcome.permanentError) {
      retired += 1;
      finishedIds.push(entry.id);
      details.push({
        id: entry.id,
        ok: false,
        retired: true,
        message: outcome.message,
      });
      continue;
    }

    // Transport or temporary fault: stop here and preserve remaining FIFO queue.
    details.push({ id: entry.id, ok: false, message: outcome.message });
    break;
  }

  let remaining = queue.length;
  if (finishedIds.length > 0) {
    const updated = await dropQueuedPunches(finishedIds);
    remaining = updated.length;
  }

  const summary =
    sent > 0
      ? `Synced ${sent} queued punch${sent === 1 ? "" : "es"}${remaining > 0 ? ` (${remaining} remaining)` : ""}.`
      : retired > 0
        ? `Removed ${retired} invalid queued punch${retired === 1 ? "" : "es"}.`
        : details[0]?.message || "Offline — punches remain safely queued.";

  return {
    attempted: details.length,
    sent,
    retired,
    remaining,
    message: summary,
    details,
  };
}
