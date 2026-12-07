// Component tests without a browser dependency: render the admin view builders
// directly from live service snapshots. Interaction and layout are covered by
// scripts/verify-admin.py (real Firefox).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement as reactCreateElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as rawViews from '../src/admin/views.tsx';
import type { Snapshot } from '../src/contract/types.ts';
import { URLS } from './helpers.ts';
import { ScriptedDisplay, organizer, startApp, startNight } from './admin-helpers.ts';

type Views = Record<'AccessGate' | 'AddBar' | 'NowPlayingPanel' | 'TurnPanel' | 'RequestQueuePanel' | 'MasterQueuePanel' | 'AlertsBand' | 'NightPanel' | 'ActivityPanel', (props: any) => string>;
type Actions = rawViews.Actions;
const views = rawViews as unknown as Views;
const createElement = (view: (props: any) => unknown, props: any) => renderToStaticMarkup(reactCreateElement(view as never, props));

const noop = () => { throw new Error('not called during render'); };
const actions = new Proxy({}, { get: () => noop }) as Actions;

test('pending add renders a spinner and blocks both queue buttons until failure clears it', () => {
  for (const type of ['master.add', 'request.submit']) {
    const intent = { type, status: 'pending' };
    const pending = html(createElement(views.AddBar, { actions, lastAdd: intent, nightOpen: true }));
    assert.match(pending, /aria-busy="true"/);
    assert.match(pending, /role="status"/);
    assert.match(pending, /adm-spinner/);
    assert.match(pending, /Adding to /);
    assert.match(pending, /<button[^>]*disabled="">Add to master/);
    assert.match(pending, /<button[^>]*disabled="">Add to requests/);
    const failed = html(createElement(views.AddBar, { actions, lastAdd: { ...intent, status: 'failed', error: { code: 'INTERNAL', message: 'Failed', retryable: true } }, nightOpen: true }));
    assert.match(failed, /aria-busy="false"/);
    assert.doesNotMatch(failed, /adm-spinner|role="status"/);
  }
});
const html = (markup: string) => markup;
const text = (markup: string) => markup.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ');

test('access gates: signed out, expired, and forbidden are distinct and actionable', () => {
  const out = text(html(createElement(views.AccessGate, { access: { state: 'signed_out', expired: false }, onRetry: noop })));
  assert.match(out, /Organizer sign-in/);
  const expired = html(createElement(views.AccessGate, { access: { state: 'signed_out', expired: true }, onRetry: noop }));
  assert.match(text(expired), /Session expired/);
  assert.match(text(expired), /Nothing you tried since then was applied/);
  assert.match(expired, /href="\/auth\/login\?returnTo=\/admin"/);
  const forbidden = text(html(createElement(views.AccessGate, { access: { state: 'forbidden', name: 'alice' }, onRetry: noop })));
  assert.match(forbidden, /Organizer access required/);
  assert.match(forbidden, /signed in as alice/);
});

test('now playing: requested vs confirmed vs unconfirmed vs offline are rendered distinctly', async () => {
  const app = await startApp();
  try {
    const admin = await organizer(app);
    assert.ok((await admin.raw('night.open', {})).body.ok);
    assert.ok((await admin.raw('master.add', { url: URLS.mix })).body.ok);
    await app.service.reconcile();
    const render = (snapshot: Snapshot, pendingVolume: number | null = null) =>
      html(createElement(views.NowPlayingPanel, { snapshot, serverNow: snapshot.serverTime, actions, pendingVolume }));

    const noDisplayOut = render(await admin.snapshot());
    assert.match(noDisplayOut, /Waiting for playback/);
    assert.doesNotMatch(text(noDisplayOut), /Display not open|Enable sound/);
    assert.match(noDisplayOut, /data-adm-play="true"[^>]*disabled=""|disabled=""[^>]*data-adm-play="true"/);

    const display = await ScriptedDisplay.pair(app, admin);
    const readyToPlay = render(await admin.snapshot());
    assert.match(readyToPlay, /Firefox blocked autoplay/);
    assert.match(text(readyToPlay), /Allow autoplay/);
    assert.doesNotMatch(readyToPlay, /data-adm-play="true"[^>]*disabled=""|disabled=""[^>]*data-adm-play="true"/);

    assert.ok((await admin.raw('playback.play', {})).body.ok);
    let out = render(await admin.snapshot());
    assert.match(out, /data-confirmation="requested"/);
    assert.doesNotMatch(text(out), /Sending to display|hasn’t confirmed/);
    assert.match(out, /Hour Mix/);
    assert.match(out, />Master queue</);

    await display.report('playing', 42);
    out = render(await admin.snapshot());
    assert.match(out, /data-confirmation="confirmed"/);
    assert.match(out, /data-testid="player-state">Playing</);
    assert.doesNotMatch(text(out), /Sending to display/, 'a confirmed change is not shown as pending');
    assert.match(out, /Pause</, 'playing intent shows Pause');
    assert.match(out, /data-testid="position">0:42</);

    const { entryId } = (await admin.snapshot()).nowPlaying!;
    assert.ok((await admin.raw('playback.seek', { entryId, positionSec: 100 })).body.ok);
    app.clock.advance(11_000);
    out = render(await admin.snapshot());
    assert.match(out, /data-confirmation="unconfirmed"/);
    assert.doesNotMatch(text(out), /may not have happened/);
    assert.match(out, /class="adm-display-wait"[^>]*hidden/);

    assert.match(text(render(await admin.snapshot(), 0.37)), /37%/, 'the local slider value is shown without moving the layout');
    await display.report('buffering', 100);
    assert.match(render(await admin.snapshot()), /Buffering/);
    await display.report('error', 100);
    assert.match(text(render(await admin.snapshot())), /Display error/);

    await display.report('playing', 100); // the seek is acknowledged, then the display goes silent
    app.clock.advance(20_000);
    out = render(await admin.snapshot());
    assert.match(out, /Reconnecting/);
    assert.match(out, /data-confirmation="lapsed"/);
    assert.doesNotMatch(out, />Confirmed by display</, 'a lapsed confirmation is not presented as current');
    assert.doesNotMatch(text(out), /Times shown are its last report/);
    assert.doesNotMatch(text(out), /last known/);
  } finally {
    await app.stop();
  }
});

test('alerts band, request turn, queues, and unsupported-source guidance', async () => {
  const app = await startApp({ periodMs: 60_000 });
  try {
    const admin = await organizer(app);
    const display = await startNight(app, admin, [URLS.mix]);
    const alice = await app.client().login('alice');
    assert.ok((await alice.raw('request.submit', { url: URLS.r1 })).body.ok);
    await app.service.reconcile();
    const snap = await admin.snapshot();

    const turn = text(html(createElement(views.TurnPanel, { snapshot: snap, serverNow: snap.serverTime })));
    assert.match(turn, /Next request in 1:00/);
    assert.doesNotMatch(turn, /1 ready request will take this turn/);
    assert.doesNotMatch(turn, /This mix gets cut in/);

    const requests = html(createElement(views.RequestQueuePanel, { snapshot: snap, actions }));
    assert.match(requests, /Request One/);
    assert.match(requests, />Requests queue</);
    assert.match(text(requests), /from alice/);
    assert.match(requests, /Remove…/);

    const master = html(createElement(views.MasterQueuePanel, { snapshot: snap, actions }));
    const addBar = text(html(createElement(views.AddBar, { actions, lastAdd: null, nightOpen: true })));
    assert.match(addBar, /Queue/);
    assert.match(addBar, /Add to master/);
    assert.match(addBar, /Add to requests/);
    assert.match(addBar, /YouTube, SoundCloud, Spotify, Apple Music, or Deezer track or playlist link/);
    assert.doesNotMatch(addBar, /Master mixes welcome/);
    assert.match(text(master), /· mix/);
    assert.match(master, /Move up/);

    const failedAdd = { id: 'x', label: 'Add', type: 'master.add', payload: {}, status: 'failed', replayed: false, startedAt: 0, finishedAt: 1, attempts: 1,
      error: { code: 'SOURCE_UNSUPPORTED', message: 'Spotify/Apple Music matching is not implemented yet', retryable: false } } as const;
    const withError = text(html(createElement(views.AddBar, { actions, lastAdd: failedAdd, nightOpen: true })));
    assert.match(withError, /matching is not implemented yet/);

    // Offline display + conflicts surface as alerts; an external queue change can be dismissed.
    app.clock.advance(16_000);
    const offline = await admin.snapshot();
    const band = html(createElement(views.AlertsBand, { snapshot: offline, link: 'reconnecting', external: true, onAckExternal: noop }));
    assert.match(band, /data-alert="player_offline"/);
    assert.match(text(band), /Connection to the jukebox service was lost/);
    assert.match(band, /data-alert="external_change"/);
    assert.equal(html(createElement(views.AlertsBand, { snapshot: snap, link: 'live', external: false, onAckExternal: noop })), '');
    void display;
  } finally {
    await app.stop();
  }
});

test('session panel; activity list explains failures and offers retry only when safe', async () => {
  const app = await startApp();
  try {
    const admin = await organizer(app);
    const snapClosed = await admin.snapshot();
    assert.match(text(html(createElement(views.NightPanel, { snapshot: snapClosed, actions }))), /Start night/);
    await startNight(app, admin);
    const snap = await admin.snapshot();
    const night = html(createElement(views.NightPanel, { snapshot: snap, actions }));
    assert.match(night, /End night…/);

    const base = { type: 'playback.skip', payload: {}, replayed: false, startedAt: 0, finishedAt: 1, attempts: 1 } as const;
    const intents = [
      { ...base, id: '1', label: 'Skip current item', status: 'failed', error: { code: 'GUARD_MISMATCH', message: 'That item is no longer playing', retryable: false } },
      { ...base, id: '2', label: 'Set volume 40%', status: 'failed', error: { code: 'INTERNAL', message: 'Network error: down', retryable: true } },
      { ...base, id: '3', label: 'Pause', status: 'ok', error: null, replayed: true },
      { ...base, id: '4', label: 'Play', status: 'pending', error: null },
    ] as const;
    const activity = html(createElement(views.ActivityPanel, { intents: [...intents], actions }));
    assert.match(text(activity), /no longer playing/);
    assert.match(activity, /not applied/);
    assert.equal((activity.match(/>Retry</g) ?? []).length, 1, 'only the retryable failure offers Retry');
    assert.match(text(activity), /Already applied earlier/);
    assert.match(text(activity), /sending…/);
    assert.match(activity, /<time[^>]*dateTime="1970-01-01T00:00:00.000Z"/);
    assert.match(activity, /<h2[^>]*>Action log</);
    assert.doesNotMatch(activity, /<details|<summary/);
  } finally {
    await app.stop();
  }
});


test('routine volume changes do not clutter activity; failed volume changes remain actionable', () => {
  const base = { id: 'volume', label: 'Set volume 40%', type: 'playback.volume', payload: { volume: .4 }, replayed: false, startedAt: 0, finishedAt: 1, attempts: 1 } as const;
  for (const status of ['pending', 'ok'] as const) {
    const out = html(createElement(views.ActivityPanel, { intents: [{ ...base, status, error: null }], actions }));
    assert.match(text(out), /Action log.*No actions yet/);
    assert.doesNotMatch(out, /data-intent=/);
  }
  const failed = html(createElement(views.ActivityPanel, { intents: [{ ...base, status: 'failed', error: { code: 'INTERNAL', message: 'Connection lost', retryable: true } }], actions }));
  assert.match(text(failed), /Connection lost/);
  assert.match(failed, />Retry</);
});

test('queue panels render drag handles for sortable items, spacer for playing request, and grabbed hints', async () => {
  const app = await startApp({ periodMs: 60_000 });
  try {
    const admin = await organizer(app);
    await startNight(app, admin, [URLS.mix, URLS.song]);
    const alice = await app.client().login('alice');
    const bob = await app.client().login('bob');
    assert.ok((await alice.raw('request.submit', { url: URLS.r1 })).body.ok);
    assert.ok((await bob.raw('request.submit', { url: URLS.r2 })).body.ok);
    assert.ok((await alice.raw('request.submit', { url: URLS.r3 })).body.ok);
    await app.service.reconcile();
    const firstReq = (await admin.snapshot()).requests[0]!;
    assert.ok((await admin.raw('request.playNow', { entryId: firstReq.id })).body.ok);
    const snap = await admin.snapshot();

    const master = html(createElement(views.MasterQueuePanel, { snapshot: snap, actions, grabbedId: snap.master![0]!.id }));
    assert.equal((master.match(/data-adm-drag-handle="master"/g) ?? []).length, 2);
    assert.match(master, /aria-label="Reorder Hour Mix"/);
    assert.match(master, /aria-pressed="true"/);
    assert.match(master, /data-grabbed="true"/);
    assert.match(master, /Arrows to move · Space to drop · Esc to cancel/);
    assert.match(master, /Space to reorder/);

    const requests = html(createElement(views.RequestQueuePanel, { snapshot: snap, actions }));
    assert.match(requests, /data-sortable="false"/);
    assert.match(requests, /adm-drag-spacer/);
    assert.equal((requests.match(/data-adm-drag-handle="request"/g) ?? []).length, 2);
    assert.match(requests, /data-sortable="true"/);

    // Single-item list disables the drag handle.
    const singleSnap = { ...snap, master: [snap.master![0]!] };
    const singleMaster = html(createElement(views.MasterQueuePanel, { snapshot: singleSnap, actions }));
    assert.match(singleMaster, /class="adm-drag-handle"[^>]*disabled=""|disabled=""[^>]*class="adm-drag-handle"/);
    assert.doesNotMatch(singleMaster, /adm-drag-hint/);
  } finally {
    await app.stop();
  }
});

test('AddBar renders importing spinner and playlist import summary', () => {
  const pending = html(createElement(views.AddBar, {
    actions,
    lastAdd: { id: 'p1', label: 'Import', type: 'playlist.import', payload: { url: 'https://www.youtube.com/playlist?list=PL1', queue: 'request' }, status: 'pending', error: null, replayed: false, startedAt: 0, finishedAt: null, attempts: 1 },
    nightOpen: true,
  }));
  assert.match(pending, /Importing playlist to requests…/);

  const done = html(createElement(views.AddBar, {
    actions,
    lastAdd: {
      id: 'p2',
      label: 'Import',
      type: 'playlist.import',
      payload: { url: 'https://www.youtube.com/playlist?list=PL1', queue: 'master' },
      status: 'ok',
      error: null,
      replayed: false,
      startedAt: 0,
      finishedAt: 1,
      attempts: 1,
      result: { queue: 'master', playlistTitle: 'Hack Night', entryIds: ['a', 'b'], added: 2, skipped: 1, failed: 1, totalCount: 10, truncated: true, errors: [] },
    },
    nightOpen: true,
  }));
  assert.match(done, /data-testid="playlist-summary"/);
  assert.match(text(done), /Added 2 songs from “Hack Night” to master \(first 4 of 10\); 1 already queued; 1 unavailable\./);
});
