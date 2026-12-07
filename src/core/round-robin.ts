// Pure per-user round-robin ordering for waiting requests.
// Keeps admin-pinned slots in place while interleaving automatic submissions across requesters.

export interface QueuedRequestItem {
  id: string;
  requesterKey: string;
  createdAt: number;
  arrivalSeq: number;
  manualOrder: boolean;
}

/**
 * Compute the fair display/playback order for waiting requests (`preparing` and `ready`).
 * Requesters with no recent turn (or lower `lastTurnSeq`) go earlier; within each requester,
 * automatic items stay in submission order (`createdAt`, tie-broken by `arrivalSeq`).
 * Items with `manualOrder === true` retain their current index slot in `waiting`.
 */
export function orderRequestsRoundRobin(
  waiting: readonly QueuedRequestItem[],
  lastTurnByRequester: ReadonlyMap<string, number>,
): string[] {
  if (waiting.length <= 1) return waiting.map((item) => item.id);

  const manualSlots = new Map<number, string>();
  const byUser = new Map<string, QueuedRequestItem[]>();

  for (let i = 0; i < waiting.length; i++) {
    const item = waiting[i]!;
    if (item.manualOrder) {
      manualSlots.set(i, item.id);
      continue;
    }
    const list = byUser.get(item.requesterKey);
    if (list) list.push(item);
    else byUser.set(item.requesterKey, [item]);
  }

  if (byUser.size === 0) return waiting.map((item) => item.id);

  for (const list of byUser.values()) {
    list.sort((a, b) => a.createdAt - b.createdAt || a.arrivalSeq - b.arrivalSeq);
  }

  const users = [...byUser.entries()].sort(([keyA, itemsA], [keyB, itemsB]) => {
    const turnA = lastTurnByRequester.get(keyA) ?? 0;
    const turnB = lastTurnByRequester.get(keyB) ?? 0;
    if (turnA !== turnB) return turnA - turnB;
    const firstA = itemsA[0]!;
    const firstB = itemsB[0]!;
    return firstA.createdAt - firstB.createdAt || firstA.arrivalSeq - firstB.arrivalSeq;
  });

  const interleaved: string[] = [];
  const maxLen = users.reduce((max, [, items]) => Math.max(max, items.length), 0);
  for (let round = 0; round < maxLen; round++) {
    for (const [, items] of users) {
      const item = items[round];
      if (item) interleaved.push(item.id);
    }
  }

  const result: string[] = [];
  let nextAuto = 0;
  for (let i = 0; i < waiting.length; i++) {
    const pinned = manualSlots.get(i);
    if (pinned !== undefined) result.push(pinned);
    else result.push(interleaved[nextAuto++]!);
  }
  return result;
}
