// Per-user round-robin ordering unit tests and full-service integration tests.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { orderRequestsRoundRobin } from '../src/core/round-robin.ts';
import type { QueuedRequestItem } from '../src/core/round-robin.ts';
import { MIN, URLS, harness, submit, user } from './helpers.ts';

function item(id: string, requesterKey: string, createdAt: number, arrivalSeq: number, manualOrder = false): QueuedRequestItem {
  return { id, requesterKey, createdAt, arrivalSeq, manualOrder };
}

test('orderRequestsRoundRobin interleaves burst submissions fairly across users', () => {
  const waiting = [
    item('a1', 'A', 100, 1),
    item('a2', 'A', 100, 2),
    item('a3', 'A', 100, 3),
    item('b1', 'B', 100, 4),
    item('b2', 'B', 100, 5),
    item('c1', 'C', 100, 6),
  ];
  assert.deepEqual(
    orderRequestsRoundRobin(waiting, new Map()),
    ['a1', 'b1', 'c1', 'a2', 'b2', 'a3'],
  );
});

test('orderRequestsRoundRobin puts users with no recent turn ahead of someone who just played', () => {
  const waiting = [
    item('a2', 'A', 100, 2),
    item('a3', 'A', 100, 3),
    item('b1', 'B', 200, 4),
    item('b2', 'B', 200, 5),
  ];
  assert.deepEqual(
    orderRequestsRoundRobin(waiting, new Map([['A', 1]])),
    ['b1', 'a2', 'b2', 'a3'],
  );
});

test('orderRequestsRoundRobin prevents back-to-back after a single-user streak', () => {
  const waiting = [
    item('b1', 'B', 200, 4),
    item('b2', 'B', 200, 5),
    item('a4', 'A', 300, 6),
  ];
  assert.deepEqual(
    orderRequestsRoundRobin(waiting, new Map([['A', 3]])),
    ['b1', 'a4', 'b2'],
  );
});

test('orderRequestsRoundRobin slots a late-arriving new user into the front of the rotation', () => {
  const waiting = [
    item('b1', 'B', 100, 4),
    item('c1', 'C', 100, 6),
    item('a2', 'A', 100, 2),
    item('b2', 'B', 100, 5),
    item('c2', 'C', 100, 7),
    item('d1', 'D', 200, 8),
    item('d2', 'D', 200, 9),
  ];
  assert.deepEqual(
    orderRequestsRoundRobin(waiting, new Map([['A', 1]])),
    ['b1', 'c1', 'd1', 'a2', 'b2', 'c2', 'd2'],
  );
});

test('orderRequestsRoundRobin preserves manual admin slots while interleaving automatic entries', () => {
  const waiting = [
    item('a1', 'A', 100, 1, false),
    item('a2', 'A', 100, 2, false),
    item('pinned', 'A', 100, 3, true),
    item('b1', 'B', 100, 4, false),
    item('b2', 'B', 100, 5, false),
  ];
  // Automatic items are [a1, a2, b1, b2] -> interleaved [a1, b1, a2, b2].
  // Manual slot at index 2 keeps 'pinned', producing [a1, b1, pinned, a2, b2].
  assert.deepEqual(
    orderRequestsRoundRobin(waiting, new Map()),
    ['a1', 'b1', 'pinned', 'a2', 'b2'],
  );
});

test('unlimited requests are accepted per user and interleaved round-robin in requests-only and auto modes', async () => {
  const h = harness();
  try {
    const p = await h.startNight([URLS.mix]);
    const carol = user('carol');
    const extra1 = 'https://youtu.be/EXTRA000001';
    const extra2 = 'https://youtu.be/EXTRA000002';
    h.source.add(extra1, { title: 'Extra One', durationSec: 120 });
    h.source.add(extra2, { title: 'Extra Two', durationSec: 120 });

    // Alice submits 4 in a burst, Bob submits 2, Carol submits 1 -> no quota rejection.
    await submit(h, h.alice, URLS.r1);
    await submit(h, h.alice, URLS.r2);
    await submit(h, h.alice, URLS.r3);
    await submit(h, h.alice, URLS.r4);
    await submit(h, h.bob, extra1);
    await submit(h, h.bob, extra2);
    await submit(h, carol, URLS.almost);

    assert.deepEqual(
      h.snap(h.admin).requests.map((r) => [r.title, r.requester]),
      [
        ['Request One', 'alice'],
        ['Extra One', 'bob'],
        ['Almost Six', 'carol'],
        ['Request Two', 'alice'],
        ['Extra Two', 'bob'],
        ['Request Three', 'alice'],
        ['Request Four', 'alice'],
      ],
    );

    // Switch to requests-only and verify actual playback order follows round-robin.
    await h.ok(h.admin, 'queue.mode', { mode: 'requests' });
    const playedTitles: string[] = [];
    for (let i = 0; i < 7; i++) {
      const now = h.snap().nowPlaying!;
      assert.equal(now.kind, 'request');
      playedTitles.push(now.title);
      await p.sync('ended', 120);
    }
    assert.deepEqual(playedTitles, [
      'Request One',
      'Extra One',
      'Almost Six',
      'Request Two',
      'Extra Two',
      'Request Three',
      'Request Four',
    ]);
    assert.equal(h.snap().schedule.requestsIdle, true);

    // Return to auto mode and verify a new user beats someone with a prior turn.
    await h.ok(h.admin, 'queue.mode', { mode: 'auto' });
    const dave = user('dave');
    const extra3 = 'https://youtu.be/EXTRA000003';
    const extra4 = 'https://youtu.be/EXTRA000004';
    h.source.add(extra3, { title: 'Extra Three', durationSec: 110 });
    h.source.add(extra4, { title: 'Extra Four', durationSec: 110 });
    await submit(h, h.alice, extra3);
    await submit(h, dave, extra4);
    assert.deepEqual(
      h.snap(h.admin).requests.filter((r) => r.status === 'ready').map((r) => r.title),
      ['Extra Four', 'Extra Three'],
    );
    await h.advance(15 * MIN, p);
    assert.equal(h.snap().nowPlaying?.title, 'Extra Four');
  } finally {
    h.svc.close();
  }
});

test('late-arriving requester cuts ahead of multi-song burst and restarts preserve rotation history', async () => {
  const h = harness();
  try {
    const p = await h.startNight([URLS.mix]);
    await submit(h, h.alice, URLS.r1);
    await submit(h, h.alice, URLS.r2);
    await submit(h, h.alice, URLS.r3);

    // Play Alice's first request, then restart before Bob arrives.
    await h.advance(15 * MIN, p);
    assert.equal(h.snap().nowPlaying?.title, 'Request One');
    await p.sync('ended', 180);

    h.restart();
    await submit(h, h.bob, URLS.r4);
    await submit(h, h.bob, URLS.almost);

    // Alice already had turn 1, Bob has had 0 turns -> Bob goes first, then Alice, then Bob, then Alice.
    assert.deepEqual(
      h.snap(h.admin).requests.filter((r) => r.status === 'ready').map((r) => r.title),
      ['Request Four', 'Request Two', 'Almost Six', 'Request Three'],
    );
  } finally {
    h.svc.close();
  }
});

test('admin move pins a slot across subsequent submissions; removing a waiting entry rebalances', async () => {
  const h = harness();
  try {
    await h.startNight([URLS.mix]);
    await submit(h, h.alice, URLS.r1);
    await submit(h, h.alice, URLS.r2);
    await submit(h, h.bob, URLS.r3);
    // Initial round-robin: [r1 (alice), r3 (bob), r2 (alice)].
    assert.deepEqual(
      h.snap().requests.map((r) => r.title),
      ['Request One', 'Request Three', 'Request Two'],
    );

    // Admin moves Request Two to the very top (manual_order = 1).
    const r2 = h.snap().requests.find((r) => r.title === 'Request Two')!;
    await h.ok(h.admin, 'request.move', { entryId: r2.id, afterEntryId: null });
    assert.deepEqual(
      h.snap().requests.map((r) => r.title),
      ['Request Two', 'Request One', 'Request Three'],
    );

    // Carol submits Request Four -> pinned Request Two stays at index 0; remaining auto entries interleave.
    const carol = user('carol');
    await submit(h, carol, URLS.r4);
    assert.deepEqual(
      h.snap().requests.map((r) => r.title),
      ['Request Two', 'Request One', 'Request Three', 'Request Four'],
    );

    // Removing Request Three (Bob) rebalances remaining non-pinned songs cleanly.
    const r3 = h.snap().requests.find((r) => r.title === 'Request Three')!;
    await h.ok(h.admin, 'request.remove', { entryId: r3.id });
    assert.deepEqual(
      h.snap().requests.filter((r) => r.status === 'ready').map((r) => r.title),
      ['Request Two', 'Request One', 'Request Four'],
    );
  } finally {
    h.svc.close();
  }
});

test('technical playback and preparation failures do not push a requester behind others', async () => {
  const h = harness();
  try {
    const p = await h.startNight([URLS.mix]);
    await submit(h, h.alice, URLS.r1);
    await submit(h, h.alice, URLS.r2);
    await submit(h, h.bob, URLS.r3);
    await submit(h, h.bob, URLS.r4);

    // Order is [r1 (alice), r3 (bob), r2 (alice), r4 (bob)].
    await h.ok(h.admin, 'queue.mode', { mode: 'requests' });
    assert.equal(h.snap().nowPlaying?.title, 'Request One');

    // Request One fails playback twice -> status='failed'. Alice's turn failed, so she stays ahead of Bob's second track (r4) and even ahead of r3 because she still has 0 successful turns.
    await p.sync('error', 0);
    await p.sync('error', 0);
    assert.equal(h.snap().requests.find((r) => r.title === 'Request One')?.status, 'failed');
    assert.equal(h.snap().nowPlaying?.title, 'Request Two');

    // Finish Request Two -> now Alice has turn_seq=2; next is Bob (r3), then Bob's r4.
    await p.sync('ended', 200);
    assert.equal(h.snap().nowPlaying?.title, 'Request Three');

    // Test preparation failure rebalancing on a waiting item.
    h.media.failures.set('https://www.youtube.com/watch?v=REQreqrq359', false);
    const carol = user('carol');
    await submit(h, carol, URLS.almost);
    assert.equal(h.snap(carol).requests.find((r) => r.title === 'Almost Six')?.status, 'failed');
    assert.deepEqual(
      h.snap().requests.filter((r) => r.status === 'ready').map((r) => r.title),
      ['Request Four'],
    );
  } finally {
    h.svc.close();
  }
});
