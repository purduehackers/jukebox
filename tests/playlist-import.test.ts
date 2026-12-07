// Admin playlist/album import: URL parsing, catalog/worker adapters, service import, throttling, and round-robin.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { FakeClock, FakeSource } from '../src/adapters/fakes.ts';
import { LiveCatalog } from '../src/adapters/live-catalog.ts';
import { FixtureCandidateSearch, FixtureCatalog, MATCHING_FIXTURE_PLAYLISTS } from '../src/adapters/matching-fixtures.ts';
import { MatchingSource } from '../src/adapters/matching-source.ts';
import { WorkerAdapter } from '../src/adapters/worker.ts';
import type { ResolvedSource } from '../src/contract/types.ts';
import type { MediaPort } from '../src/core/ports.ts';
import { PortError } from '../src/core/ports.ts';
import { canonicalizePlaylistUrl, canonicalizeUrl, isPlaylistUrl } from '../src/core/sources.ts';
import { JukeboxService } from '../src/server/service.ts';
import { URLS, harness, submit } from './helpers.ts';

test('canonicalizePlaylistUrl and isPlaylistUrl accept all supported playlists/albums and stay disjoint from single tracks', () => {
  const playlistCases: [string, { provider: string; kind: string; canonicalUrl: string }][] = [
    ['https://www.youtube.com/playlist?list=PL12345_abcde&si=share', { provider: 'youtube', kind: 'playlist', canonicalUrl: 'https://www.youtube.com/playlist?list=PL12345_abcde' }],
    ['https://music.youtube.com/playlist?list=OLAK5uy_abc123', { provider: 'youtube', kind: 'playlist', canonicalUrl: 'https://www.youtube.com/playlist?list=OLAK5uy_abc123' }],
    ['https://m.soundcloud.com/Artist-One/sets/Chill_Mix/s-Secret12?utm_source=x', { provider: 'soundcloud', kind: 'playlist', canonicalUrl: 'https://soundcloud.com/artist-one/sets/chill_mix/s-Secret12' }],
    ['https://open.spotify.com/intl-fr/playlist/37i9dQZF1DXcBWIGoYBM5M?si=123', { provider: 'spotify', kind: 'playlist', canonicalUrl: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M' }],
    ['https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy', { provider: 'spotify', kind: 'album', canonicalUrl: 'https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy' }],
    ['https://www.deezer.com/us/playlist/908222972', { provider: 'deezer', kind: 'playlist', canonicalUrl: 'https://www.deezer.com/playlist/908222972' }],
    ['https://deezer.com/album/302127', { provider: 'deezer', kind: 'album', canonicalUrl: 'https://www.deezer.com/album/302127' }],
    ['https://music.apple.com/us/playlist/todays-hits/pl.f4d106fed2bd41149aaacabb233eb5eb', { provider: 'apple_music', kind: 'playlist', canonicalUrl: 'https://music.apple.com/playlist/pl.f4d106fed2bd41149aaacabb233eb5eb' }],
    ['https://music.apple.com/gb/album/some-album/1440857781', { provider: 'apple_music', kind: 'album', canonicalUrl: 'https://music.apple.com/gb/album/1440857781' }],
  ];
  for (const [url, expected] of playlistCases) {
    const parsed = canonicalizePlaylistUrl(url);
    assert.equal(parsed.provider, expected.provider, url);
    assert.equal(parsed.kind, expected.kind, url);
    assert.equal(parsed.canonicalUrl, expected.canonicalUrl, url);
    assert.deepEqual(canonicalizePlaylistUrl(parsed.canonicalUrl), parsed, url);
    assert.equal(isPlaylistUrl(url), true, url);
    assert.throws(() => canonicalizeUrl(url), PortError, `single-track parser must reject ${url}`);
  }

  // Single-track links (including watch?v=...&list=... and Apple album?i=...) must stay single-track only.
  for (const trackUrl of [
    'https://www.youtube.com/watch?v=REQreqreq01&list=PL12345_abcde',
    'https://music.apple.com/us/album/some-album/1440857781?i=1440857782',
    'https://open.spotify.com/track/1OAFmguvHB2OI2AMYXpmyG',
    'https://soundcloud.com/artist-one/cool-song',
    'https://www.deezer.com/track/3135556',
  ]) {
    assert.equal(isPlaylistUrl(trackUrl), false, trackUrl);
    assert.doesNotThrow(() => canonicalizeUrl(trackUrl), trackUrl);
  }
});

test('playlist.import is admin-only and supports master and request queues with deduplication, duration rules, and activity log', async () => {
  const h = harness();
  try {
    const plUrl = 'https://www.youtube.com/playlist?list=PLhacknight01';
    const plMix = 'https://youtu.be/PLmix000001';
    const plShort1 = 'https://youtu.be/PLshrt00001';
    const plShort2 = 'https://youtu.be/PLshrt00002';
    const plMissing = 'https://youtu.be/PLmiss00001';
    h.source.add(plMix, { title: 'Long Mix', durationSec: 1200 });
    h.source.add(plShort1, { title: 'Short Track 1', durationSec: 180 });
    h.source.add(plShort2, { title: 'Short Track 2', durationSec: 210 });
    // Include duplicates and an unavailable track.
    h.source.addPlaylist(plUrl, [plShort1, plMix, plShort1, plMissing, plShort2], 'Late Night Set');

    // Public and attendee cannot invoke playlist.import; attendees still cannot submit playlists via request.submit.
    await h.fails('UNAUTHENTICATED', { kind: 'public' }, 'playlist.import', { url: plUrl, queue: 'master' });
    await h.fails('FORBIDDEN', h.alice, 'playlist.import', { url: plUrl, queue: 'master' });
    await h.fails('SOURCE_UNSUPPORTED', h.alice, 'request.submit', { url: plUrl });

    // Importing to requests fails when night is closed.
    await h.fails('NIGHT_CLOSED', h.admin, 'playlist.import', { url: plUrl, queue: 'request' });

    // Import into master (mixes allowed, duplicates skipped, missing counted as failed).
    const cmdId = randomUUID();
    const masterImport = await h.ok(h.admin, 'playlist.import', { url: plUrl, queue: 'master' }, { commandId: cmdId });
    assert.equal(masterImport.queue, 'master');
    assert.equal(masterImport.playlistTitle, 'Late Night Set');
    assert.equal(masterImport.added, 3);
    assert.equal(masterImport.skipped, 1);
    assert.equal(masterImport.failed, 1);
    assert.equal(masterImport.totalCount, 5);
    assert.equal(masterImport.truncated, false);
    assert.deepEqual(h.snap(h.admin).master?.map((m) => m.title), ['Short Track 1', 'Long Mix', 'Short Track 2']);

    // Replaying the same commandId does not duplicate entries.
    const replay = await h.cmd(h.admin, 'playlist.import', { url: plUrl, queue: 'master' }, { commandId: cmdId });
    assert.ok(replay.ok && replay.replayed);
    assert.deepEqual(replay.result, masterImport);
    assert.equal(h.snap(h.admin).master?.length, 3);

    // Importing a playlist whose tracks are all already in master rejects with DUPLICATE_REQUEST.
    const dupPlaylist = 'https://www.youtube.com/playlist?list=PLdup00001';
    h.source.addPlaylist(dupPlaylist, [plShort1, plShort2], 'Dup Only');
    await h.fails('DUPLICATE_REQUEST', h.admin, 'playlist.import', { url: dupPlaylist, queue: 'master' });
    // Importing a playlist with only unavailable tracks rejects with SOURCE_UNAVAILABLE.
    const badPlaylist = 'https://www.youtube.com/playlist?list=PLbad00001';
    h.source.addPlaylist(badPlaylist, [plMissing], 'Missing Only');
    await h.fails('SOURCE_UNAVAILABLE', h.admin, 'playlist.import', { url: badPlaylist, queue: 'master' });

    // Open night, Alice submits a song, then organizer imports playlist into requests -> long mix filtered, round-robin interleaved!
    await h.ok(h.admin, 'night.open', {});
    await submit(h, h.alice, URLS.r1);
    const reqImport = await h.ok(h.admin, 'playlist.import', { url: plUrl, queue: 'request' });
    assert.equal(reqImport.added, 2);
    assert.equal(reqImport.skipped, 1);
    assert.equal(reqImport.failed, 2); // plMix (>= 360s) + plMissing
    // Alice has Request One; admin imported Short Track 1 & Short Track 2 -> round-robin [Request One, Short Track 1, Short Track 2].
    assert.deepEqual(
      h.snap(h.admin).requests.map((r) => [r.title, r.requester]),
      [['Request One', 'alice'], ['Short Track 1', 'organizer1'], ['Short Track 2', 'organizer1']],
    );

    const activity = h.snap(h.admin).queueActivity ?? [];
    assert.ok(activity.some((a) => a.title === 'Late Night Set (2 songs)' && a.queue === 'request'));
    assert.ok(activity.some((a) => a.title === 'Late Night Set (3 songs)' && a.queue === 'master'));
  } finally {
    await h.svc.settle();
    h.svc.close();
  }
});

test('playlist.import enforces the 50-track cap per import', async () => {
  const h = harness({ playlistMaxItems: 50 });
  try {
    const plUrl = 'https://www.youtube.com/playlist?list=PLbiglist001';
    const urls: string[] = [];
    for (let i = 0; i < 55; i++) {
      const code = String(i).padStart(4, '0');
      const url = `https://youtu.be/PLBIG${code}ab`;
      urls.push(url);
      h.source.add(url, { title: `Big ${i}`, durationSec: 120 });
    }
    h.source.addPlaylist(plUrl, urls, 'Big List');
    const result = await h.ok(h.admin, 'playlist.import', { url: plUrl, queue: 'master' });
    assert.equal(result.added, 50);
    assert.equal(result.totalCount, 55);
    assert.equal(result.truncated, true);
    assert.equal(h.snap(h.admin).master?.length, 50);
  } finally {
    await h.svc.settle();
    h.svc.close();
  }
});

test('LiveCatalog.lookupPlaylist handles Spotify Web API, Spotify embed, Deezer, Apple Music API, and iTunes albums', async () => {
  // 1) Spotify public embed (__NEXT_DATA__) + Deezer + iTunes album + Apple playlist error without token
  const requests: string[] = [];
  const catalog = new LiveCatalog({
    fetch: async (input) => {
      const url = String(input);
      requests.push(url);
      if (url === 'https://open.spotify.com/embed/playlist/1111111111111111111111') {
        const nextData = {
          props: {
            pageProps: {
              state: {
                data: {
                  entity: {
                    type: 'playlist',
                    id: '1111111111111111111111',
                    name: 'Embed Mix',
                    trackList: [
                      { uri: 'spotify:track:1OAFmguvHB2OI2AMYXpmyG', title: 'A New Kind Of Love', subtitle: 'Ghost Funk Orchestra,\u00a0Friend', duration: 212_000 },
                      { uri: 'spotify:episode:0000000000000000000000', title: 'Podcast', subtitle: 'Host', duration: 100_000 },
                    ],
                  },
                },
              },
            },
          },
        };
        return new Response(`<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script>`, { status: 200 });
      }
      if (url === 'https://api.deezer.com/playlist/908222972') {
        return Response.json({
          title: 'Deezer Hits',
          nb_tracks: 2,
          tracks: {
            data: [
              { id: 3135556, title: 'Song A', duration: 180, artist: { name: 'Artist A' }, album: { title: 'Album A' }, isrc: 'ISRC1' },
            ],
          },
        });
      }
      if (url === 'https://itunes.apple.com/lookup?id=1440857781&entity=song&country=us&limit=200') {
        return Response.json({
          results: [
            { wrapperType: 'collection', collectionName: 'Apple Album' },
            { wrapperType: 'track', kind: 'song', trackId: 1440857782, trackName: 'Track 1', artistName: 'Apple Artist', trackTimeMillis: 195_000, collectionName: 'Apple Album' },
          ],
        });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const sp = await catalog.lookupPlaylist(canonicalizePlaylistUrl('https://open.spotify.com/playlist/1111111111111111111111'), 50);
  assert.equal(sp?.title, 'Embed Mix');
  assert.equal(sp?.tracks.length, 1);
  assert.deepEqual(sp?.tracks[0]?.artists, ['Ghost Funk Orchestra', 'Friend']);

  const dz = await catalog.lookupPlaylist(canonicalizePlaylistUrl('https://www.deezer.com/playlist/908222972'), 50);
  assert.equal(dz?.title, 'Deezer Hits');
  assert.equal(dz?.totalCount, 2);
  assert.equal(dz?.tracks[0]?.title, 'Song A');

  const amAlbum = await catalog.lookupPlaylist(canonicalizePlaylistUrl('https://music.apple.com/us/album/foo/1440857781'), 50);
  assert.equal(amAlbum?.title, 'Apple Album');
  assert.equal(amAlbum?.tracks.length, 1);
  assert.equal(amAlbum?.tracks[0]?.title, 'Track 1');

  await assert.rejects(
    () => catalog.lookupPlaylist(canonicalizePlaylistUrl('https://music.apple.com/us/playlist/hits/pl.f4d106fed2bd41149aaacabb233eb5eb'), 50),
    (err: unknown) => err instanceof PortError && err.code === 'SOURCE_UNSUPPORTED' && err.details?.kind === 'catalog_configuration',
  );

  // 2) Spotify Web API + Apple Music API with tokens
  const apiCatalog = new LiveCatalog({
    spotifyClientId: 'id',
    spotifyClientSecret: 'secret',
    appleDeveloperToken: 'dev-token',
    fetch: async (input) => {
      const url = String(input);
      if (url === 'https://accounts.spotify.com/api/token') {
        return Response.json({ access_token: 'tok', expires_in: 3600 });
      }
      if (url.startsWith('https://api.spotify.com/v1/playlists/2222222222222222222222')) {
        return Response.json({
          name: 'API Playlist',
          tracks: {
            total: 1,
            items: [{ track: { id: '1OAFmguvHB2OI2AMYXpmyG', type: 'track', name: 'API Track', duration_ms: 205_000, artists: [{ name: 'API Artist' }], album: { name: 'Alb' }, external_ids: { isrc: 'US1' } } }],
          },
        });
      }
      if (url.startsWith('https://api.music.apple.com/v1/catalog/us/playlists/pl.f4d106fed2bd41149aaacabb233eb5eb')) {
        return Response.json({
          data: [{
            attributes: { name: 'Apple API Playlist' },
            relationships: { tracks: { data: [{ id: '999001', type: 'songs', attributes: { name: 'Song One', artistName: 'AM Artist', durationInMillis: 190_000, albumName: 'Alb' } }] } },
          }],
        });
      }
      return new Response('', { status: 404 });
    },
  });

  const spApi = await apiCatalog.lookupPlaylist(canonicalizePlaylistUrl('https://open.spotify.com/playlist/2222222222222222222222'), 50);
  assert.equal(spApi?.title, 'API Playlist');
  assert.equal(spApi?.tracks[0]?.provenance, 'spotify_web_api');

  const amApi = await apiCatalog.lookupPlaylist(canonicalizePlaylistUrl('https://music.apple.com/us/playlist/hits/pl.f4d106fed2bd41149aaacabb233eb5eb'), 50);
  assert.equal(amApi?.title, 'Apple API Playlist');
  assert.equal(amApi?.tracks[0]?.provenance, 'apple_music_api');
  void requests;
});

test('MatchingSource.resolvePlaylist matches Spotify/Deezer/Apple playlists through YouTube candidates', async () => {
  const inner = new FakeSource()
    .add('https://youtu.be/GFOtrack001', { title: 'A New Kind Of Love Pt 1', artist: 'Ghost Funk Orchestra', durationSec: 212, recordingKey: 'youtube:GFOtrack001' })
    .add('https://youtu.be/EDITshort01', { title: 'Different Edit Song', artist: 'Edit Artist', durationSec: 197, recordingKey: 'youtube:EDITshort01' });
  const source = new MatchingSource(inner, new FixtureCatalog(), new FixtureCandidateSearch());
  const resolved = await source.resolvePlaylist(canonicalizePlaylistUrl(MATCHING_FIXTURE_PLAYLISTS.spotify), 'request', 50);
  assert.equal(resolved.title, 'Hack Night Mixtape');
  assert.equal(resolved.items.length, 2);
  assert.equal(resolved.items[0]?.ref.canonicalUrl, 'https://open.spotify.com/track/1OAFmguvHB2OI2AMYXpmyG');
  assert.equal(resolved.items[1]?.match?.url, 'https://www.youtube.com/watch?v=EDITshort01');
});

test('WorkerAdapter.resolvePlaylist and pumpPreparation respect the 4-job worker backlog without dropping retries', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/api/playlist' && req.method === 'POST') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        source: 'https://www.youtube.com/playlist?list=PLworker01',
        provider: 'youtube',
        title: 'Worker Playlist',
        totalCount: 6,
        truncated: false,
        skippedUnavailable: 0,
        items: Array.from({ length: 6 }, (_, i) => ({
          url: `https://www.youtube.com/watch?v=WORK000000${i}`,
          title: `Worker Track ${i}`,
          artist: 'Worker Artist',
          durationSec: 120,
          recordingKey: `youtube:WORK000000${i}`,
        })),
      }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // Custom MediaPort simulating a strict 4-job worker backlog (like jukebox/store.py).
  const active = new Map<string, { source: ResolvedSource; ready: boolean }>();
  let inflightCount = 0;
  let maxConcurrentSeen = 0;
  const strictMedia: MediaPort = {
    async prepare(source) {
      if (inflightCount >= 4) {
        throw new PortError('SOURCE_UNAVAILABLE', 'Preparation backlog full', true, { kind: 'worker_busy' });
      }
      inflightCount++;
      maxConcurrentSeen = Math.max(maxConcurrentSeen, inflightCount);
      const jobId = randomUUID();
      active.set(jobId, { source, ready: false });
      return { jobId };
    },
    async job(jobId) {
      const entry = active.get(jobId);
      if (!entry) return { status: 'failed', error: 'Unknown', retryable: false };
      if (!entry.ready) return { status: 'preparing' };
      return {
        status: 'ready',
        asset: { assetId: randomUUID(), url: `/media/${jobId}`, mime: 'audio/webm', codec: 'opus', durationSec: entry.source.durationSec, byteLength: 1000 },
      };
    },
    async retain() {},
  };

  const svc = new JukeboxService({
    dbPath: ':memory:',
    clock: new FakeClock(),
    source: new WorkerAdapter({ baseUrl }),
    media: strictMedia,
  });
  const admin = { kind: 'user' as const, identity: { key: 'test#admin', issuer: 'test', subject: 'admin', displayName: 'admin', roles: ['organizer'] } };
  try {
    const res = await svc.execute(admin, {
      commandId: randomUUID(),
      type: 'playlist.import',
      payload: { url: 'https://www.youtube.com/playlist?list=PLworker01', queue: 'master' },
    });
    assert.ok(res.ok, JSON.stringify(res));
    await svc.settle();
    assert.equal(maxConcurrentSeen, 4, 'never exceeds the worker 4-job backlog');
    assert.equal(svc.snapshot(admin).master?.filter((m) => m.status === 'ready').length, 0);

    // Complete first batch of 4 jobs -> next reconcile submits remaining 2.
    for (const entry of active.values()) entry.ready = true;
    inflightCount = 0;
    await svc.reconcile();
    assert.equal(svc.snapshot(admin).master?.filter((m) => m.status === 'ready').length, 4);
    assert.equal(svc.snapshot(admin).master?.filter((m) => m.status === 'preparing').length, 2);

    // Complete remaining 2 jobs -> all 6 become ready without any prep_attempts errors.
    for (const entry of active.values()) entry.ready = true;
    inflightCount = 0;
    await svc.reconcile();
    assert.equal(svc.snapshot(admin).master?.filter((m) => m.status === 'ready').length, 6);
  } finally {
    svc.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // Also verify FakeMedia (synchronous autoReady) prepares > 4 tracks in a single reconcile().
  const h = harness();
  try {
    const plUrl = 'https://www.youtube.com/playlist?list=PLsix00001';
    const urls = Array.from({ length: 6 }, (_, i) => {
      const u = `https://youtu.be/PLSIX00000${i}`;
      h.source.add(u, { title: `Six ${i}`, durationSec: 100 });
      return u;
    });
    h.source.addPlaylist(plUrl, urls, 'Six');
    await h.ok(h.admin, 'playlist.import', { url: plUrl, queue: 'master' });
    await h.svc.settle();
    assert.equal(h.snap(h.admin).master?.filter((m) => m.status === 'ready').length, 6);
  } finally {
    await h.svc.settle();
    h.svc.close();
  }
});
