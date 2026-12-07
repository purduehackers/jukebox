// Authoritative queue, scheduler, and device-authority service.
// All state changes run in one SQLite `begin immediate` transaction; async work
// (source resolution, preparation, cache retention) happens outside transactions
// and is re-validated when its result is applied.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Database } from 'bun:sqlite';
import type {
  Alert, ApiError, MasterStatus, PreviewResult, AssetDescriptor, CommandEnvelope, CommandPayloads, CommandResponse, CommandType, DesiredPlayback,
  ErrorCode, EventRecord, RequestStatus, Identity, MediaPurpose, ObservedPlayback, Phase, PlayerReport, Policy, ResolvedSource,
  QueueMode, Role, Snapshot, VisualizerMode,
} from '../contract/types.ts';
import { CONTRACT_VERSION, POLICY } from '../contract/types.ts';
import { COMMAND_ROLES, ValidationError, parseEnvelope } from '../contract/validate.ts';
import type { Clock, JobState, MediaPort, PlaylistResolution, SourcePort } from '../core/ports.ts';
import { PortError } from '../core/ports.ts';
import { orderRequestsRoundRobin } from '../core/round-robin.ts';
import { canonicalizePlaylistUrl, canonicalizeUrl } from '../core/sources.ts';
import { openDatabase } from './db.ts';

function isHttpArtworkUrl(value: string): boolean {
  try { const url = new URL(value); return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password; }
  catch { return false; }
}

function normalizeUsername(value: string): string { return value.trim().toLowerCase(); }

export type Actor =
  | { kind: 'public' }
  | { kind: 'user'; identity: Identity }
  | { kind: 'device'; deviceId: string };

export interface ServiceOptions {
  dbPath: string;
  clock: Clock;
  source: SourcePort;
  media: MediaPort;
  policy?: Partial<Policy>;
  /** Identity keys granted admin regardless of PH ID roles (e.g. `issuer#sub`). */
  adminKeys?: string[];
  /** PH ID role names that grant Jukebox admin. Default organizer/admin. */
  adminRoles?: string[];
  /** `request.preview` resolves links (bounded, possibly slow), so it is rate limited per identity. */
  previewLimit?: { max: number; windowMs: number };
}

export class CommandError extends Error {
  code: ErrorCode;
  retryable: boolean;
  constructor(code: ErrorCode, message: string, retryable = false) {
    super(message);
    this.code = code;
    this.retryable = retryable;
  }
}

interface MasterRow {
  id: string; order_key: number; source_url: string; provider: string; title: string; artist: string | null;
  artwork_url: string | null; duration_sec: number; recording_key: string; selection: string; status: string; job_id: string | null;
  asset: string | null; prep_attempts: number; failures: number; error: string | null; removed: number; created_at: number;
}
interface RequestRow {
  id: string; night_id: string; requester_key: string; requester_name: string; order_key: number; source_url: string;
  provider: string; title: string; artist: string | null; duration_sec: number; recording_key: string; selection: string;
  artwork_url: string | null;
  status: string; job_id: string | null; asset: string | null; prep_attempts: number; play_attempts: number;
  charged: number; refunded: number; error: string | null; created_at: number; finished_at: number | null;
  turn_seq: number | null; manual_order: number;
}
interface PlaybackRow {
  phase: Phase; intent: 'playing' | 'paused'; period_started_at: number | null; current_id: string | null;
  master_cursor: string | null; master_position: number; suspended: string | null; epoch: number; load_id: number;
  start_position: number; seek_seq: number; seek_epoch: number; volume: number; desired_at: number; generation: number;
  lease_device: string | null; lease_expires: number; observed: string | null; acked_epoch: number | null;
  unconfirmed_noted: number; no_master: number; autostart: number; mode: QueueMode; period_ms: number | null; period_paused_at: number | null;
  quota_enabled: number; visualizer_mode: VisualizerMode; visualizer_preset: string | null; visualizer_preset_nonce: number;
  request_turn_seq: number;
}
interface Suspended { itemId: string; positionSec: number; loadId: number }
interface NightRow { id: string; status: 'open' | 'closed'; opened_at: number; closed_at: number | null }

/** Per-transaction context: mutable playback row plus pending events. */
interface Tx {
  now: number;
  pb: PlaybackRow;
  events: { type: string; data: Record<string, unknown> }[];
  /** Force a revision bump even without events (e.g. observed status). */
  touched: boolean;
}

const UNSTORED: CommandType[] = ['player.report', 'device.pair', 'display.connect', 'request.preview'];
const NOT_REPLAYED: ErrorCode[] = ['REVISION_CONFLICT', 'UNAUTHENTICATED', 'FORBIDDEN', 'INTERNAL', 'IDEMPOTENCY_MISMATCH'];
const MAX_ADMITTED_JOBS = 4;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const PAIR_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export class JukeboxService {
  readonly db: Database;
  readonly clock: Clock;
  readonly source: SourcePort;
  readonly media: MediaPort;
  readonly policy: Policy;
  private adminKeys: Set<string>;
  private adminRoles: Set<string>;
  private inflight = new Map<string, Promise<unknown>>();
  private preparing = new Set<string>();
  private listeners = new Set<(revision: number) => void>();
  private retained: string | null = null;
  private reconciling: Promise<void> | null = null;
  private closed = false;
  private previewLimit: { max: number; windowMs: number };
  private previewTimes = new Map<string, number[]>();
  private openDisplayStreams = new Map<string, number>();
  private noDisplaySince: number | null = null;

  private writerLock: Database | null;

  constructor(options: ServiceOptions) {
    this.writerLock = options.dbPath === ':memory:' ? null : acquireLock(`${options.dbPath}.authority-lock`);
    try {
      this.db = openDatabase(options.dbPath);
    } catch (error) {
      this.writerLock?.close();
      throw error;
    }
    this.clock = options.clock;
    this.source = options.source;
    this.media = options.media;
    this.policy = { ...POLICY, ...options.policy };
    this.adminKeys = new Set(options.adminKeys ?? []);
    this.adminRoles = new Set(options.adminRoles ?? ['organizer', 'admin']);
    this.previewLimit = options.previewLimit ?? { max: 12, windowMs: 60_000 };
  }

  async settle() {
    await Promise.allSettled([...this.inflight.values(), ...(this.reconciling ? [this.reconciling] : [])]);
  }

  close() {
    this.closed = true;
    this.db.close();
    this.writerLock?.close();
    this.writerLock = null;
  }

  onChange(listener: (revision: number) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Called by the HTTP transport when a display player's SSE stream opens. */
  displayConnected(deviceId: string) {
    this.openDisplayStreams.set(deviceId, (this.openDisplayStreams.get(deviceId) ?? 0) + 1);
    this.noDisplaySince = null;
  }

  /** Called by the HTTP transport when a display player's SSE stream closes. */
  displayDisconnected(deviceId: string) {
    const remaining = (this.openDisplayStreams.get(deviceId) ?? 0) - 1;
    if (remaining > 0) this.openDisplayStreams.set(deviceId, remaining);
    else this.openDisplayStreams.delete(deviceId);
    if (this.openDisplayStreams.size === 0) {
      this.noDisplaySince = this.clock.now();
      if (this.policy.noDisplayPauseMs <= 0) this.tick();
    }
  }

  /** Number of currently open displays (active player SSE streams + live legacy paired lease). */
  openDisplayCount(pb?: PlaybackRow, now = this.clock.now()): number {
    let count = 0;
    for (const n of this.openDisplayStreams.values()) count += n;
    const row = pb ?? (this.db.prepare('select * from playback where id = 1').get() as unknown as PlaybackRow);
    if (row.lease_device && !this.automaticDevice(row.lease_device) && this.leaseLive(row, now) && !this.openDisplayStreams.has(row.lease_device)) {
      count++;
    }
    return count;
  }

  isAdmin(identity: Identity) {
    return this.adminKeys.has(identity.key) || identity.roles.some((r) => this.adminRoles.has(r));
  }

  roleOf(actor: Actor): Role {
    if (actor.kind === 'device') return 'player';
    if (actor.kind === 'user') return this.isAdmin(actor.identity) ? 'admin' : 'attendee';
    return 'public';
  }

  revision(): number {
    return Number((this.db.prepare("select value from meta where key = 'revision'").get() as { value: string }).value);
  }

  // commands

  async execute(actor: Actor, body: unknown): Promise<CommandResponse> {
    let envelope: CommandEnvelope;
    try {
      envelope = parseEnvelope(body);
    } catch (error) {
      const commandId = typeof (body as { commandId?: unknown })?.commandId === 'string' ? (body as { commandId: string }).commandId : null;
      return { ok: false, commandId, replayed: false, error: { code: 'BAD_REQUEST', message: (error as Error).message, retryable: false } };
    }
    // Serialize retries of one commandId that arrive while the first is still resolving.
    const previous = this.inflight.get(envelope.commandId);
    if (previous) await previous.catch(() => undefined);
    const run = this.executeOnce(actor, envelope);
    this.inflight.set(envelope.commandId, run);
    try {
      return await run;
    } finally {
      if (this.inflight.get(envelope.commandId) === run) this.inflight.delete(envelope.commandId);
    }
  }

  private actorKey(actor: Actor) {
    return actor.kind === 'user' ? `user:${actor.identity.key}` : actor.kind === 'device' ? `device:${actor.deviceId}` : 'public';
  }

  private async executeOnce(actor: Actor, envelope: CommandEnvelope): Promise<CommandResponse> {
    const { commandId, type } = envelope;
    const actorKey = this.actorKey(actor);
    const payloadHash = hash(JSON.stringify([type, envelope.expectedRevision ?? null, envelope.payload]));
    const stored = this.db.prepare('select actor, payload_hash, response from commands where id = ?').get(commandId) as
      { actor: string; payload_hash: string; response: string } | undefined;
    if (stored) {
      if (stored.actor !== actorKey || stored.payload_hash !== payloadHash) {
        return this.failure(commandId, new CommandError('IDEMPOTENCY_MISMATCH', 'This commandId was already used for a different command'));
      }
      return { ...(JSON.parse(stored.response) as CommandResponse), replayed: true };
    }
    let response: CommandResponse;
    try {
      this.authorize(actor, type);
      if (type === 'request.preview') return await this.preview(actor, envelope);
      const prepared = await this.precheck(actor, envelope);
      response = this.transaction((tx) => {
        if (envelope.expectedRevision !== undefined && envelope.expectedRevision !== this.revision()) {
          throw new CommandError('REVISION_CONFLICT', 'State changed; refresh and retry with a new decision');
        }
        const result = this.apply(tx, actor, envelope, prepared);
        this.schedule(tx);
        return result;
      }, (result, revision) => {
        const ok: CommandResponse = { ok: true, commandId, revision, result: result as never, replayed: false };
        if (!UNSTORED.includes(type)) this.storeCommand(commandId, actorKey, type, payloadHash, ok);
        return ok;
      });
    } catch (error) {
      response = this.failure(commandId, error);
      if (!response.ok && !UNSTORED.includes(type) && !response.error.retryable && !NOT_REPLAYED.includes(response.error.code)) {
        this.storeCommand(commandId, actorKey, type, payloadHash, response);
      }
    }
    if (response.ok && type !== 'player.report') void this.reconcile();
    return response;
  }

  private storeCommand(id: string, actor: string, type: string, payloadHash: string, response: CommandResponse) {
    this.db.prepare('insert or ignore into commands values(?, ?, ?, ?, ?, ?)')
      .run(id, actor, type, payloadHash, JSON.stringify(response), this.clock.now());
  }

  private failure(commandId: string | null, error: unknown): CommandResponse {
    let api: ApiError;
    if (error instanceof CommandError) api = { code: error.code, message: error.message, retryable: error.retryable };
    else if (error instanceof PortError) api = { code: error.code, message: error.message, retryable: error.technical, ...(error.details ? { details: error.details } : {}) };
    else if (error instanceof ValidationError) api = { code: 'BAD_REQUEST', message: error.message, retryable: false };
    else {
      console.error('[jukebox] internal error', error);
      api = { code: 'INTERNAL', message: 'Internal error', retryable: true };
    }
    return { ok: false, commandId, replayed: false, error: api };
  }

  private authorize(actor: Actor, type: CommandType) {
    const needed = COMMAND_ROLES[type];
    const role = this.roleOf(actor);
    if (needed === 'public') return;
    if (role === 'public') throw new CommandError('UNAUTHENTICATED', needed === 'player' ? 'Pair this device first' : 'Sign in with Purdue Hackers ID');
    // Admins may also submit requests (they are attendees too); nothing else crosses roles.
    if (needed === role || (needed === 'attendee' && role === 'admin')) return;
    throw new CommandError('FORBIDDEN', `This action requires the ${needed} role`);
  }

  /** Async validation that must not run inside a transaction. */
  private async precheck(actor: Actor, envelope: CommandEnvelope): Promise<ResolvedSource | { playlist: PlaylistResolution } | null> {
    if (envelope.type === 'playlist.import') {
      const { url, queue } = envelope.payload as { url: string; queue: 'master' | 'request' };
      const ref = canonicalizePlaylistUrl(url);
      if (queue === 'request' && !this.openNight()) {
        throw new CommandError('NIGHT_CLOSED', 'Requests are closed until an organizer opens tonight’s session');
      }
      if (!this.source.resolvePlaylist) {
        throw new PortError('SOURCE_UNSUPPORTED', 'Playlist import is not supported by this source');
      }
      const raw = await this.source.resolvePlaylist(ref, queue, this.policy.playlistMaxItems);
      const validItems: ResolvedSource[] = [];
      let failed = raw.failed;
      const errors = [...raw.errors];
      for (const item of raw.items) {
        if (item.artworkUrl !== undefined && !isHttpArtworkUrl(item.artworkUrl)) {
          failed++;
          if (errors.length < 5) errors.push(`${item.title}: invalid artwork URL`);
          continue;
        }
        if (!(item.durationSec > 0)) {
          failed++;
          if (errors.length < 5) errors.push(`${item.title}: recording has no known duration`);
          continue;
        }
        if (queue === 'request' && item.durationSec >= this.policy.requestMaxSec) {
          failed++;
          if (errors.length < 5) errors.push(`${item.title}: exceeds 6 minute request limit`);
          continue;
        }
        if (queue === 'master' && item.durationSec > this.policy.masterMaxSec) {
          failed++;
          if (errors.length < 5) errors.push(`${item.title}: exceeds 4 hour master limit`);
          continue;
        }
        validItems.push(item);
      }
      return { playlist: { ...raw, items: validItems, failed, errors } };
    }
    if (envelope.type !== 'request.submit' && envelope.type !== 'master.add') return null;
    const { url } = envelope.payload as { url: string };
    const ref = this.source.canonicalize(url);
    if (envelope.type === 'request.submit') {
      const night = this.openNight();
      if (!night) throw new CommandError('NIGHT_CLOSED', 'Requests are closed until an organizer opens tonight’s session');
      const identity = (actor as { identity: Identity }).identity;
      this.assertUsernameCanRequest(identity);
    }
    const purpose: MediaPurpose = envelope.type === 'request.submit' ? 'request' : 'master';
    const resolved = await this.source.resolve(ref, purpose);
    if (resolved.artworkUrl !== undefined && !isHttpArtworkUrl(resolved.artworkUrl)) {
      throw new PortError('SOURCE_UNAVAILABLE', 'Source returned an invalid artwork URL');
    }
    if (!(resolved.durationSec > 0)) throw new PortError('SOURCE_UNAVAILABLE', 'Recording has no known duration');
    if (purpose === 'request' && resolved.durationSec >= this.policy.requestMaxSec) {
      throw new PortError('DURATION_REJECTED', 'Requests must be shorter than six minutes');
    }
    if (purpose === 'master' && resolved.durationSec > this.policy.masterMaxSec) {
      throw new PortError('DURATION_REJECTED', 'Master items are limited to four hours');
    }
    const expected = (envelope.payload as { expectRecordingKey?: string }).expectRecordingKey;
    if (envelope.type === 'request.submit' && expected !== undefined && expected !== resolved.recordingKey) {
      throw new CommandError('GUARD_MISMATCH', 'This link now resolves to a different recording than the one you previewed; check the link again');
    }
    return resolved;
  }

  /**
   * Read-only "what would submit do now?". Reserves nothing, writes nothing, bumps no revision.
   * Same validation order as submit; post-resolution rejections come back as a verdict so the
   * requester still sees what the link resolved to.
   */
  private async preview(actor: Actor, envelope: CommandEnvelope): Promise<CommandResponse> {
    const identity = (actor as { identity: Identity }).identity;
    const now = this.clock.now();
    const recent = (this.previewTimes.get(identity.key) ?? []).filter((t) => now - t < this.previewLimit.windowMs);
    if (recent.length >= this.previewLimit.max) {
      this.previewTimes.set(identity.key, recent);
      return this.failure(envelope.commandId, new CommandError('RATE_LIMITED', 'Too many link checks; wait a moment and try again', true));
    }
    this.previewTimes.set(identity.key, [...recent, now]);
    try {
      this.assertUsernameCanRequest(identity);
      const ref = this.source.canonicalize((envelope.payload as { url: string }).url);
      const night = this.openNight();
      if (!night) throw new CommandError('NIGHT_CLOSED', 'Requests are closed until an organizer opens tonight’s session');
      const resolved = await this.source.resolve(ref, 'request');
      this.assertUsernameCanRequest(identity);
      if (!(resolved.durationSec > 0)) throw new PortError('SOURCE_UNAVAILABLE', 'Recording has no known duration');
      let verdict: PreviewResult['verdict'] = { accepted: true };
      if (resolved.durationSec >= this.policy.requestMaxSec) {
        verdict = { accepted: false, code: 'DURATION_REJECTED', message: 'Requests must be shorter than six minutes' };
      } else if (this.openNight()?.id === night.id && this.db.prepare("select 1 from requests where night_id = ? and recording_key = ? and status in ('preparing','ready')")
        .get(night.id, resolved.recordingKey)) {
        verdict = { accepted: false, code: 'DUPLICATE_REQUEST', message: 'That recording is already waiting in the queue' };
      }
      const result: PreviewResult = {
        source: { provider: resolved.ref.provider, canonicalUrl: resolved.ref.canonicalUrl, title: resolved.title, artist: resolved.artist,
          durationSec: resolved.durationSec, recordingKey: resolved.recordingKey },
        match: resolved.match ?? null,
        verdict,
      };
      return { ok: true, commandId: envelope.commandId, revision: this.revision(), result: result as never, replayed: false };
    } catch (error) {
      return this.failure(envelope.commandId, error);
    }
  }

  private apply(tx: Tx, actor: Actor, envelope: CommandEnvelope, prepared: ResolvedSource | { playlist: PlaylistResolution } | null): unknown {
    const p = envelope.payload as Record<string, unknown>;
    const type = envelope.type;
    const resolved = prepared && !('playlist' in prepared) ? prepared : null;
    switch (type) {
      case 'night.open': return this.nightOpen(tx);
      case 'night.close': return this.nightClose(tx);
      case 'master.add': return this.masterAdd(tx, resolved!, (actor as { identity: Identity }).identity, envelope.commandId);
      case 'master.remove': return this.masterRemove(tx, p.entryId as string);
      case 'master.move': return this.move(tx, 'master_items', p.entryId as string, p.afterEntryId as string | null);
      case 'playlist.import': return this.playlistImport(tx, (actor as { identity: Identity }).identity, p.queue as 'master' | 'request', (prepared as { playlist: PlaylistResolution }).playlist, envelope.commandId);
      case 'request.remove': return this.requestRemove(tx, p.entryId as string);
      case 'request.move': return this.move(tx, 'requests', p.entryId as string, p.afterEntryId as string | null);
      case 'request.preview': throw new Error('request.preview is handled before the transaction');
      case 'request.submit': return this.requestSubmit(tx, (actor as { identity: Identity }).identity, resolved!, envelope.commandId);
      case 'playback.play': return this.play(tx);
      case 'playback.pause': return this.pause(tx);
      case 'playback.seek': return this.seek(tx, p.entryId as string, p.positionSec as number);
      case 'playback.skip': return this.skip(tx, p.entryId as string);
      case 'queue.mode': return this.setMode(tx, p.mode as QueueMode);
      case 'queue.timer': return this.setTimerPaused(tx, p.paused as boolean);
      case 'queue.interval': return this.setInterval(tx, p.periodMs as number | null);
      case 'visualizer.mode': return this.setVisualizerMode(tx, p.mode as VisualizerMode);
      case 'visualizer.preset': return this.setVisualizerPreset(tx, p.preset as string | null, p.next === true);
      case 'request.playNow': return this.playNow(tx, p.entryId as string);
      case 'playback.volume': {
        tx.pb.volume = p.volume as number;
        this.bumpEpoch(tx);
        return this.emit(tx, 'playback.volume', { volume: tx.pb.volume });
      }
      case 'device.pairing.create': return this.pairingCreate(tx, p.name as string);
      case 'device.revoke': return this.deviceRevoke(tx, p.deviceId as string);
      case 'requester.ban': return this.setUsernameBan(tx, p.username as string, true);
      case 'requester.unban': return this.setUsernameBan(tx, p.username as string, false);
      case 'device.pair': return this.devicePair(tx, p.code as string);
      case 'display.connect': return this.displayConnect(tx, p.secret as string);
      case 'player.claim': return this.claim(tx, (actor as { deviceId: string }).deviceId, p.takeover === true);
      case 'player.release': return this.release(tx, (actor as { deviceId: string }).deviceId, p.generation as number);
      case 'player.report': return this.report(tx, (actor as { deviceId: string }).deviceId, envelope.payload as PlayerReport);
    }
  }

  // transactions

  private transaction<T, R>(fn: (tx: Tx) => T, finish: (result: T, revision: number) => R): R {
    this.db.run('begin immediate');
    let revision = this.revision();
    let result: R;
    let changed = false;
    try {
      const pb = this.db.prepare('select * from playback where id = 1').get() as unknown as PlaybackRow;
      const tx: Tx = { now: this.clock.now(), pb, events: [], touched: false };
      const value = fn(tx);
      this.savePlayback(tx.pb);
      if (tx.events.length || tx.touched) {
        changed = true;
        revision++;
        this.db.prepare("update meta set value = ? where key = 'revision'").run(String(revision));
        const insert = this.db.prepare('insert into events(revision, at, type, data) values(?, ?, ?, ?)');
        for (const event of tx.events) insert.run(revision, tx.now, event.type, JSON.stringify(event.data));
      }
      result = finish(value, revision);
      this.db.run('commit');
    } catch (error) {
      this.db.run('rollback');
      throw error;
    }
    if (changed) for (const listener of this.listeners) listener(revision);
    return result;
  }

  private savePlayback(pb: PlaybackRow) {
    const keys = Object.keys(pb).filter((k) => k !== 'id');
    this.db.prepare(`update playback set ${keys.map((k) => `${k} = ?`).join(', ')} where id = 1`)
      .run(...keys.map((k) => (pb as unknown as Record<string, string | number | null>)[k]!));
  }

  private emit(tx: Tx, type: string, data: Record<string, unknown> = {}) {
    tx.events.push({ type, data });
    return {};
  }

  // queries

  private openNight(): NightRow | undefined {
    return this.db.prepare("select * from nights where status = 'open'").get() as unknown as NightRow | undefined;
  }

  private rebalanceRequestQueue(nightId: string) {
    const rows = this.db.prepare(
      "select rowid, id, requester_key, created_at, order_key, manual_order from requests where night_id = ? and status in ('preparing', 'ready') order by order_key asc, rowid asc",
    ).all(nightId) as { rowid: number; id: string; requester_key: string; created_at: number; order_key: number; manual_order: number }[];
    if (rows.length <= 1) return;
    const turns = this.db.prepare(
      "select requester_key, max(turn_seq) as last_turn from requests where night_id = ? and turn_seq is not null and status in ('playing', 'played', 'skipped', 'removed') group by requester_key",
    ).all(nightId) as { requester_key: string; last_turn: number }[];
    const lastTurnByRequester = new Map(turns.map((t) => [t.requester_key, t.last_turn]));
    const orderedIds = orderRequestsRoundRobin(
      rows.map((r) => ({
        id: r.id,
        requesterKey: r.requester_key,
        createdAt: r.created_at,
        arrivalSeq: r.rowid,
        manualOrder: !!r.manual_order,
      })),
      lastTurnByRequester,
    );
    const currentOrder = new Map(rows.map((r) => [r.id, r.order_key]));
    const update = this.db.prepare('update requests set order_key = ? where id = ?');
    for (let i = 0; i < orderedIds.length; i++) {
      const id = orderedIds[i]!;
      const nextKey = i + 1;
      if (currentOrder.get(id) !== nextKey) update.run(nextKey, id);
    }
  }

  private master(id: string | null): MasterRow | undefined {
    return id ? this.db.prepare('select * from master_items where id = ?').get(id) as unknown as MasterRow | undefined : undefined;
  }

  private request(id: string | null): RequestRow | undefined {
    return id ? this.db.prepare('select * from requests where id = ?').get(id) as unknown as RequestRow | undefined : undefined;
  }

  private nextReadyRequest(): RequestRow | undefined {
    const night = this.openNight();
    if (!night) return undefined;
    return this.db.prepare("select * from requests where night_id = ? and status = 'ready' and asset is not null order by order_key limit 1")
      .get(night.id) as unknown as RequestRow | undefined;
  }

  private playableMaster(row: MasterRow | undefined): row is MasterRow {
    return !!row && !row.removed && row.status === 'ready' && row.failures < this.policy.masterFailureLimit && !!row.asset;
  }

  /** Next playable master after the cursor, looping the organizer's list. */
  private nextMaster(cursor: string | null, includeCursor: boolean): MasterRow | undefined {
    const all = this.db.prepare('select * from master_items where removed = 0 order by order_key').all() as unknown as MasterRow[];
    const at = this.master(cursor);
    const key = at?.order_key ?? -Infinity;
    const after = all.filter((r) => (includeCursor ? r.order_key >= key : r.order_key > key));
    return [...after, ...all].find((r) => this.playableMaster(r));
  }

  private isMix(row: MasterRow) {
    return row.duration_sec > this.policy.mixThresholdSec;
  }

  // scheduler core

  private newLoad(tx: Tx, startPosition: number) {
    tx.pb.load_id++;
    tx.pb.start_position = startPosition;
    tx.pb.seek_seq = 0;
    this.bumpEpoch(tx);
  }

  private bumpEpoch(tx: Tx) {
    tx.pb.epoch++;
    tx.pb.desired_at = tx.now;
    tx.pb.unconfirmed_noted = 0;
  }

  /** Select the next master item (or the cursor itself) and load it from the start. */
  private selectMaster(tx: Tx, includeCursor: boolean) {
    const next = this.nextMaster(tx.pb.master_cursor, includeCursor);
    if (!next) {
      tx.pb.current_id = null;
      if (tx.pb.intent === 'playing' || !tx.pb.no_master) {
        tx.pb.intent = 'paused';
        tx.pb.no_master = 1;
        this.emit(tx, 'alert.no_master_available');
      }
      return;
    }
    tx.pb.no_master = 0;
    tx.pb.current_id = next.id;
    tx.pb.master_cursor = next.id;
    tx.pb.master_position = 0;
    this.newLoad(tx, 0);
    this.emit(tx, 'master.loaded', { entryId: next.id });
  }

  private startRequest(tx: Tx, request: RequestRow, suspend: Suspended | null) {
    if (request.status !== 'ready' || !request.asset) {
      throw new CommandError('NOT_READY', 'That request is still loading');
    }
    tx.pb.phase = 'request';
    tx.pb.current_id = request.id;
    tx.pb.suspended = suspend ? JSON.stringify(suspend) : null;
    tx.pb.request_turn_seq++;
    this.db.prepare("update requests set status = 'playing', play_attempts = play_attempts + 1, turn_seq = ? where id = ?")
      .run(tx.pb.request_turn_seq, request.id);
    this.rebalanceRequestQueue(request.night_id);
    this.newLoad(tx, 0);
    this.emit(tx, 'request.started', { entryId: request.id, suspendedMaster: suspend });
  }

  /** End of a request turn (played, failed, skipped, removed, archived): fresh master period. */
  private finishTurn(tx: Tx, resetPeriod: boolean) {
    const suspended = this.suspendedOf(tx.pb);
    if (tx.pb.mode === 'requests' && this.openNight()) {
      // Requests only: chain the next ready request, else wait silently. The suspended master stays pinned.
      tx.pb.period_started_at = null;
      tx.pb.period_paused_at = null;
      const next = this.nextReadyRequest();
      if (next) this.startRequest(tx, next, suspended);
      else this.enterRequestsIdle(tx, suspended);
      this.emit(tx, 'turn.finished', {});
      return;
    }
    tx.pb.phase = 'master';
    tx.pb.suspended = null;
    // Only `auto` runs the request interval.
    tx.pb.period_started_at = resetPeriod && tx.pb.mode === 'auto' ? tx.now : null;
    tx.pb.period_paused_at = null;
    const resume = this.master(suspended?.itemId ?? null);
    if (suspended && this.playableMaster(resume)) {
      tx.pb.current_id = resume.id;
      tx.pb.master_cursor = resume.id;
      tx.pb.master_position = suspended.positionSec;
      this.newLoad(tx, suspended.positionSec);
      this.emit(tx, 'master.resumed', { entryId: resume.id, positionSec: suspended.positionSec });
    } else {
      this.selectMaster(tx, false);
    }
    this.emit(tx, 'turn.finished', {});
  }

  /** Admin-configured interval, else the default. Always read through here so the override applies to a running countdown. */
  private periodOf(pb: PlaybackRow) {
    return pb.period_ms ?? this.policy.periodMs;
  }

  private periodDue(tx: Tx) {
    return tx.pb.period_paused_at === null && tx.pb.mode === 'auto' && tx.pb.phase === 'master' && tx.pb.period_started_at !== null
      && tx.now - tx.pb.period_started_at >= this.periodOf(tx.pb);
  }

  private suspendCurrent(tx: Tx): Suspended | null {
    const current = this.master(tx.pb.current_id);
    return current ? { itemId: current.id, positionSec: tx.pb.master_position, loadId: tx.pb.load_id } : null;
  }

  private suspendedOf(pb: PlaybackRow): Suspended | null {
    return pb.suspended ? (JSON.parse(pb.suspended) as Suspended) : null;
  }

  /** `requests` mode with nothing ready: silent, master stays suspended and pinned. */
  private enterRequestsIdle(tx: Tx, suspended: Suspended | null) {
    tx.pb.phase = 'request';
    tx.pb.current_id = null;
    tx.pb.suspended = suspended ? JSON.stringify(suspended) : null;
    this.newLoad(tx, 0); // a new load fences reports for the request that just ended
    this.emit(tx, 'requests.idle', {});
  }

  /** Time/queue-driven transitions. Runs after every command and on reconcile. */
  private schedule(tx: Tx) {
    const pb = tx.pb;
    if (pb.phase === 'master' && pb.current_id === null) {
      if (pb.autostart && this.openNight() && this.openDisplayCount(pb, tx.now) > 0 && this.nextMaster(pb.master_cursor, true)) {
        pb.intent = 'playing';
        pb.autostart = 0;
        pb.period_started_at = tx.now;
        pb.period_paused_at = null;
      }
      // Clear the exhausted-master alert once items become playable; stay paused until an organizer plays.
      if (pb.no_master && this.nextMaster(pb.master_cursor, true)) {
        pb.no_master = 0;
        this.emit(tx, 'alert.cleared');
      }
      if (pb.intent === 'playing') this.selectMaster(tx, true);
    }
    if (pb.mode === 'requests' && pb.phase === 'request' && pb.current_id === null && this.openNight()) {
      const next = this.nextReadyRequest();
      if (next) this.startRequest(tx, next, this.suspendedOf(pb));
      return;
    }
    if (!this.periodDue(tx)) return;
    const request = this.nextReadyRequest();
    if (!request) {
      // Empty turn: reset the elapsed period, even while deliberately paused; never touch audio.
      pb.period_started_at = tx.now;
      pb.period_paused_at = null;
      this.emit(tx, 'turn.empty', {});
      return;
    }
    if (pb.intent === 'paused') return; // due; wait for organizer resume
    const current = this.master(pb.current_id);
    if (current && this.isMix(current)) {
      this.startRequest(tx, request, { itemId: current.id, positionSec: pb.master_position, loadId: pb.load_id });
    }
    // Normal song: the transition happens on its `ended` report.
  }

  private onMasterEnded(tx: Tx) {
    if (this.periodDue(tx) && tx.pb.intent === 'playing') {
      const request = this.nextReadyRequest();
      if (request) {
        const finished = tx.pb.current_id;
        this.startRequest(tx, request, null);
        // After the request, continue with the item after the finished song.
        if (finished) tx.pb.master_cursor = finished;
        return;
      }
    }
    this.selectMaster(tx, false);
  }

  private onRequestEnded(tx: Tx, status: 'played' | 'skipped' | 'removed' | 'failed' | 'archived', error: string | null = null) {
    const id = tx.pb.current_id;
    if (id) {
      const row = this.request(id);
      this.db.prepare('update requests set status = ?, error = ?, finished_at = ? where id = ?')
        .run(status, error, tx.now, id);
      if (status === 'failed' && row) this.rebalanceRequestQueue(row.night_id);
      this.emit(tx, `request.${status}`, { entryId: id });
    }
    this.finishTurn(tx, status !== 'archived');
  }

  // admin commands

  private nightOpen(tx: Tx) {
    if (this.openNight()) throw new CommandError('NIGHT_ALREADY_OPEN', 'A night session is already open');
    const id = randomUUID();
    this.db.prepare("insert into nights values(?, 'open', ?, null)").run(id, tx.now);
    this.resetMode(tx);
    this.noDisplaySince = null;
    if (this.openDisplayCount(tx.pb, tx.now) > 0) {
      // Starting a session with an open display starts its music, including when preparation finishes later.
      tx.pb.intent = 'playing';
      if (tx.pb.current_id === null) this.selectMaster(tx, true);
      tx.pb.autostart = tx.pb.current_id === null ? 1 : 0;
      tx.pb.period_started_at = tx.pb.current_id === null ? null : tx.now;
    } else {
      // With 0 displays open, stay paused until a display is opened and an organizer presses Play.
      tx.pb.intent = 'paused';
      tx.pb.autostart = 0;
      if (tx.pb.current_id === null && this.nextMaster(tx.pb.master_cursor, true)) this.selectMaster(tx, true);
      tx.pb.period_started_at = null;
    }
    tx.pb.period_paused_at = null;
    this.bumpEpoch(tx);
    this.emit(tx, 'night.opened', { nightId: id });
    return { nightId: id };
  }

  private nightClose(tx: Tx) {
    const night = this.openNight();
    if (!night) throw new CommandError('NIGHT_CLOSED', 'No night session is open');
    this.noDisplaySince = null;
    tx.pb.intent = 'paused';
    tx.pb.autostart = 0;
    this.bumpEpoch(tx);
    this.resetMode(tx); // before the playing request is archived, so it resumes master instead of chaining
    if (tx.pb.phase === 'request') this.onRequestEnded(tx, 'archived');
    this.db.prepare("update requests set status = 'archived', finished_at = ? where night_id = ? and status in ('preparing','ready')")
      .run(tx.now, night.id);
    this.db.prepare("update nights set status = 'closed', closed_at = ? where id = ?").run(tx.now, night.id);
    tx.pb.period_started_at = null;
    tx.pb.period_paused_at = null;
    this.emit(tx, 'night.closed', { nightId: night.id });
    return {};
  }

  private masterAdd(tx: Tx, resolved: ResolvedSource, identity: Identity, commandId: string) {
    const id = randomUUID();
    const max = (this.db.prepare('select max(order_key) as k from master_items').get() as { k: number | null }).k ?? 0;
    this.db.prepare(`insert into master_items(id, order_key, source_url, provider, title, artist, artwork_url, duration_sec, recording_key,
      selection, status, created_at) values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'preparing', ?) `)
      .run(id, max + 1, resolved.ref.canonicalUrl, resolved.ref.provider, resolved.title, resolved.artist, resolved.artworkUrl ?? null, resolved.durationSec,
        resolved.recordingKey, JSON.stringify(resolved.selection ?? null), tx.now);
    this.emit(tx, 'master.added', { entryId: id, commandId, username: identity.username ?? identity.displayName, title: resolved.title });
    return { entryId: id };
  }

  private playlistImport(
    tx: Tx,
    identity: Identity,
    queue: 'master' | 'request',
    resolution: PlaylistResolution,
    commandId: string,
  ) {
    let night: NightRow | undefined;
    if (queue === 'request') {
      night = this.openNight();
      if (!night) throw new CommandError('NIGHT_CLOSED', 'Requests are closed until an organizer opens tonight’s session');
    }
    const seen = new Set<string>();
    if (queue === 'request') {
      const existing = this.db.prepare("select recording_key from requests where night_id = ? and status in ('preparing','ready')")
        .all(night!.id) as { recording_key: string }[];
      for (const row of existing) seen.add(row.recording_key);
    } else {
      const existing = this.db.prepare('select recording_key from master_items where removed = 0')
        .all() as { recording_key: string }[];
      for (const row of existing) seen.add(row.recording_key);
    }

    let nextKey = queue === 'request'
      ? ((this.db.prepare('select max(order_key) as k from requests where night_id = ?').get(night!.id) as { k: number | null }).k ?? 0)
      : ((this.db.prepare('select max(order_key) as k from master_items').get() as { k: number | null }).k ?? 0);

    const entryIds: string[] = [];
    let skipped = 0;
    const insertMaster = this.db.prepare(`insert into master_items(id, order_key, source_url, provider, title, artist, artwork_url, duration_sec, recording_key,
      selection, status, created_at) values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'preparing', ?)`);
    const insertRequest = this.db.prepare(`insert into requests(id, night_id, requester_key, requester_name, order_key, source_url, provider, title, artist, artwork_url,
      duration_sec, recording_key, selection, status, created_at) values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'preparing', ?)`);
    const requesterName = identity.username ?? identity.displayName;

    for (const item of resolution.items) {
      if (seen.has(item.recordingKey)) {
        skipped++;
        continue;
      }
      seen.add(item.recordingKey);
      const id = randomUUID();
      nextKey++;
      if (queue === 'master') {
        insertMaster.run(
          id, nextKey, item.ref.canonicalUrl, item.ref.provider, item.title, item.artist,
          item.artworkUrl ?? null, item.durationSec, item.recordingKey, JSON.stringify(item.selection ?? null), tx.now,
        );
      } else {
        insertRequest.run(
          id, night!.id, identity.key, requesterName, nextKey, item.ref.canonicalUrl, item.ref.provider, item.title, item.artist,
          item.artworkUrl ?? null, item.durationSec, item.recordingKey, JSON.stringify(item.selection ?? null), tx.now,
        );
      }
      entryIds.push(id);
    }

    if (entryIds.length === 0) {
      if (skipped > 0 && resolution.failed === 0) {
        throw new CommandError(
          'DUPLICATE_REQUEST',
          queue === 'request'
            ? 'All tracks from that playlist are already waiting in the queue'
            : 'All tracks from that playlist are already in the master list',
        );
      }
      throw new CommandError('SOURCE_UNAVAILABLE', resolution.errors[0] ?? 'No playable audio tracks could be imported from that playlist');
    }

    if (queue === 'request') this.rebalanceRequestQueue(night!.id);
    const countLabel = `${entryIds.length} song${entryIds.length === 1 ? '' : 's'}`;
    const summaryTitle = resolution.title ? `${resolution.title} (${countLabel})` : `Playlist (${countLabel})`;
    this.emit(tx, 'playlist.imported', {
      commandId,
      queue,
      username: requesterName,
      title: summaryTitle,
      added: entryIds.length,
      skipped,
      failed: resolution.failed,
    });
    return {
      queue,
      playlistTitle: resolution.title,
      entryIds,
      added: entryIds.length,
      skipped,
      failed: resolution.failed,
      totalCount: resolution.totalCount,
      truncated: resolution.truncated,
      errors: resolution.errors,
    };
  }

  private masterRemove(tx: Tx, id: string) {
    const row = this.master(id);
    if (!row || row.removed) throw new CommandError('NOT_FOUND', 'Master item not found');
    this.db.prepare('update master_items set removed = 1 where id = ?').run(id);
    const suspended = tx.pb.suspended ? (JSON.parse(tx.pb.suspended) as Suspended) : null;
    if (suspended?.itemId === id) tx.pb.suspended = null;
    if (tx.pb.phase === 'master' && tx.pb.current_id === id) this.selectMaster(tx, false);
    this.emit(tx, 'master.removed', { entryId: id });
    return {};
  }

  private move(tx: Tx, table: 'master_items' | 'requests', id: string, after: string | null) {
    const scope = table === 'requests'
      ? "night_id = (select id from nights where status = 'open') and status in ('preparing','ready')"
      : 'removed = 0';
    const rows = this.db.prepare(`select id, order_key from ${table} where ${scope} order by order_key`).all() as { id: string; order_key: number }[];
    if (!rows.some((r) => r.id === id)) throw new CommandError('NOT_FOUND', 'Entry is not in this queue');
    if (after === id) throw new CommandError('BAD_REQUEST', 'Cannot move an entry after itself');
    const others = rows.filter((r) => r.id !== id);
    const index = after === null ? -1 : others.findIndex((r) => r.id === after);
    if (after !== null && index < 0) throw new CommandError('NOT_FOUND', 'Target entry is not in this queue');
    const before = index >= 0 ? others[index]!.order_key : (others[0]?.order_key ?? 1) - 1;
    const next = others[index + 1]?.order_key ?? before + 2;
    if (table === 'requests') {
      this.db.prepare('update requests set order_key = ?, manual_order = 1 where id = ?').run((before + next) / 2, id);
    } else {
      this.db.prepare('update master_items set order_key = ? where id = ?').run((before + next) / 2, id);
    }
    this.emit(tx, `${table === 'requests' ? 'request' : 'master'}.moved`, { entryId: id, afterEntryId: after });
    return {};
  }

  private requestRemove(tx: Tx, id: string) {
    const row = this.request(id);
    if (!row || !['preparing', 'ready', 'playing'].includes(row.status)) throw new CommandError('NOT_FOUND', 'Request is not waiting or playing');
    if (row.status === 'playing') {
      this.onRequestEnded(tx, 'removed');
    } else {
      this.db.prepare("update requests set status = 'removed', finished_at = ? where id = ?").run(tx.now, id);
      this.rebalanceRequestQueue(row.night_id);
      this.emit(tx, 'request.removed', { entryId: id });
    }
    return {};
  }

  private play(tx: Tx) {
    tx.pb.autostart = 0;
    if (this.openDisplayCount(tx.pb, tx.now) === 0) {
      throw new CommandError('NO_DISPLAY', 'No display is open; open a display before playing music');
    }
    this.noDisplaySince = null;
    if (tx.pb.intent === 'playing') return {};
    tx.pb.intent = 'playing';
    if (tx.pb.phase === 'master') {
      if (tx.pb.current_id === null) this.selectMaster(tx, true);
      if (tx.pb.current_id === null) throw new CommandError('NOTHING_PLAYABLE', 'No playable master music; add or fix master items');
      if (tx.pb.period_started_at === null && tx.pb.mode === 'auto') tx.pb.period_started_at = tx.now;
    }
    this.bumpEpoch(tx);
    this.emit(tx, 'playback.play');
    return {};
  }

  private pauseForNoDisplay(tx: Tx) {
    tx.pb.autostart = 0;
    if (tx.pb.intent === 'paused') return;
    tx.pb.intent = 'paused';
    this.bumpEpoch(tx);
    this.emit(tx, 'playback.paused_no_display');
  }

  private pause(tx: Tx) {
    tx.pb.autostart = 0;
    if (tx.pb.intent === 'paused') return {};
    tx.pb.intent = 'paused';
    this.bumpEpoch(tx);
    this.emit(tx, 'playback.pause');
    return {};
  }

  private requireCurrent(tx: Tx, entryId: string) {
    if (tx.pb.current_id !== entryId) throw new CommandError('GUARD_MISMATCH', 'That item is no longer playing');
  }

  private seek(tx: Tx, entryId: string, positionSec: number) {
    this.requireCurrent(tx, entryId);
    const row = tx.pb.phase === 'master' ? this.master(entryId) : this.request(entryId);
    const duration = row ? (JSON.parse(row.asset ?? 'null') as AssetDescriptor | null)?.durationSec ?? row.duration_sec : 0;
    const position = Math.min(positionSec, Math.max(0, duration - 0.5));
    tx.pb.start_position = position;
    tx.pb.seek_seq++;
    this.bumpEpoch(tx);
    tx.pb.seek_epoch = tx.pb.epoch;
    if (tx.pb.phase === 'master') tx.pb.master_position = position;
    // Seeking never moves period_started_at.
    this.emit(tx, 'playback.seek', { entryId, positionSec: position });
    return {};
  }

  private skip(tx: Tx, entryId: string) {
    this.requireCurrent(tx, entryId);
    if (tx.pb.phase === 'request') {
      this.onRequestEnded(tx, 'skipped');
    } else {
      // Advances without resetting the accumulated master period.
      this.emit(tx, 'master.skipped', { entryId });
      this.selectMaster(tx, false);
    }
    return {};
  }

  // queue control

  private resetMode(tx: Tx) {
    if (tx.pb.mode === 'auto') return;
    this.emit(tx, 'queue.mode', { mode: 'auto', previous: tx.pb.mode });
    tx.pb.mode = 'auto';
  }

  /**
   * Absolute, idempotent mode set. Explicit organizer actions cut in immediately (the interrupted
   * master item, mix or song, is suspended and resumes at its saved position). A request that is
   * already playing is never cut off: it finishes, and `finishTurn` applies the new mode.
   */
  private setMode(tx: Tx, mode: QueueMode) {
    const pb = tx.pb;
    if (pb.mode === mode) return {};
    if (mode === 'requests' && !this.openNight()) throw new CommandError('NIGHT_CLOSED', 'Start a night session before playing requests only');
    const previous = pb.mode;
    pb.mode = mode;
    this.emit(tx, 'queue.mode', { mode, previous });
    if (mode === 'requests') {
      pb.period_started_at = null;
      pb.period_paused_at = null;
      if (pb.phase === 'master') {
        const suspended = this.suspendCurrent(tx);
        const next = this.nextReadyRequest();
        if (next) this.startRequest(tx, next, suspended);
        else this.enterRequestsIdle(tx, suspended);
      }
      return {};
    }
    if (previous === 'requests' && pb.phase === 'request' && pb.current_id === null) this.finishTurn(tx, true); // resume the suspended master
    // Leaving `master` starts a fresh interval now (no catch-up turn); non-auto modes run no interval.
    pb.period_started_at = mode === 'auto' && pb.phase === 'master' && pb.current_id !== null ? tx.now : null;
    pb.period_paused_at = null;
    return {};
  }

  private setTimerPaused(tx: Tx, paused: boolean) {
    const pb = tx.pb;
    if (pb.mode !== 'auto' || pb.phase !== 'master' || pb.period_started_at === null) {
      throw new CommandError('BAD_REQUEST', 'The request timer is not running');
    }
    if (paused && pb.period_paused_at === null) pb.period_paused_at = tx.now;
    else if (!paused && pb.period_paused_at !== null) {
      pb.period_started_at += tx.now - pb.period_paused_at;
      pb.period_paused_at = null;
    } else return {};
    this.emit(tx, 'queue.timer', { paused });
    return {};
  }

  /** Applies to the running countdown: due = periodStartedAt + the new period. */
  private setInterval(tx: Tx, periodMs: number | null) {
    if (periodMs !== null && (periodMs < this.policy.periodMinMs || periodMs > this.policy.periodMaxMs)) {
      throw new CommandError('BAD_REQUEST', `The request interval must be between ${this.policy.periodMinMs / 60_000} and ${this.policy.periodMaxMs / 60_000} minutes`);
    }
    if (tx.pb.period_ms !== periodMs) {
      this.emit(tx, 'queue.interval', { periodMs, previousMs: this.periodOf(tx.pb) });
      tx.pb.period_ms = periodMs;
    }
    return {};
  }

  /** Absolute, idempotent visualizer mode toggle; never touches audio playback epoch. */
  private setVisualizerMode(tx: Tx, mode: VisualizerMode) {
    const previous = tx.pb.visualizer_mode;
    if (previous === mode) return {};
    tx.pb.visualizer_mode = mode;
    this.emit(tx, 'visualizer.mode', { mode, previous });
    return {};
  }

  /** Set or advance the MilkDrop preset; never touches audio playback epoch. */
  private setVisualizerPreset(tx: Tx, preset: string | null, next: boolean) {
    if (next) {
      tx.pb.visualizer_preset_nonce++;
      tx.pb.visualizer_preset = preset;
      this.emit(tx, 'visualizer.preset', { preset, next: true, nonce: tx.pb.visualizer_preset_nonce });
      return {};
    }
    if (tx.pb.visualizer_preset === preset) return {};
    tx.pb.visualizer_preset = preset;
    this.emit(tx, 'visualizer.preset', { preset, next: false });
    return {};
  }

  private playNow(tx: Tx, entryId: string) {
    if (!this.openNight()) throw new CommandError('NIGHT_CLOSED', 'No night session is open');
    const row = this.request(entryId);
    if (!row || row.night_id !== this.openNight()!.id || !['preparing', 'ready'].includes(row.status)) {
      throw new CommandError('NOT_FOUND', 'That request is no longer waiting');
    }
    if (row.status !== 'ready' || !row.asset) throw new CommandError('NOT_READY', 'That request is still loading');
    if (tx.pb.phase === 'request' && tx.pb.current_id !== null) {
      throw new CommandError('GUARD_MISMATCH', 'A request is already playing; move this one to the top of the queue instead');
    }
    // Master phase: suspend the current item (mix or song). Idle requests-only: keep the existing suspended master.
    this.startRequest(tx, row, tx.pb.phase === 'master' ? this.suspendCurrent(tx) : this.suspendedOf(tx.pb));
    this.emit(tx, 'request.play_now', { entryId });
    return {};
  }

  // device authority

  private pairingCreate(tx: Tx, name: string) {
    const bytes = randomBytes(8);
    const code = [...bytes].map((b) => PAIR_ALPHABET[b % PAIR_ALPHABET.length]).join('');
    const expiresAt = tx.now + this.policy.pairingCodeMs;
    this.db.prepare('insert into pairing_codes values(?, ?, ?, 0)').run(hash(code), name, expiresAt);
    this.emit(tx, 'device.pairing_created', { name, expiresAt });
    return { code, expiresAt };
  }

  private devicePair(tx: Tx, code: string) {
    const row = this.db.prepare('select * from pairing_codes where code_hash = ?').get(hash(code.toUpperCase())) as
      { code_hash: string; name: string; expires_at: number; used: number } | undefined;
    if (!row || row.used || row.expires_at <= tx.now) throw new CommandError('PAIRING_INVALID', 'Pairing code is invalid, used, or expired');
    this.db.prepare('update pairing_codes set used = 1 where code_hash = ?').run(row.code_hash);
    const deviceId = randomUUID();
    const secret = randomBytes(32).toString('base64url');
    this.db.prepare('insert into devices(id, name, token_hash, paired_at) values(?, ?, ?, ?)').run(deviceId, row.name, hash(secret), tx.now);
    this.emit(tx, 'device.paired', { deviceId, name: row.name });
    return { deviceId, token: `${deviceId}.${secret}` };
  }

  /** Automatic browser players must also have a current organizer session at the HTTP boundary. */
  deviceRequiresOrganizer(deviceId: string): boolean {
    return this.automaticDevice(deviceId);
  }

  /** Returns the device ID for a valid, unrevoked bearer token. */
  authenticateDevice(token: string): string | null {
    const [deviceId, secret] = token.split('.');
    if (!deviceId || !secret) return null;
    const row = this.db.prepare('select token_hash, revoked from devices where id = ?').get(deviceId) as { token_hash: string; revoked: number } | undefined;
    return row && !row.revoked && row.token_hash === hash(secret) ? deviceId : null;
  }

  private deviceRevoke(tx: Tx, deviceId: string) {
    const changes = this.db.prepare('update devices set revoked = 1 where id = ? and revoked = 0').run(deviceId).changes;
    if (!changes) throw new CommandError('NOT_FOUND', 'Device not found or already revoked');
    if (tx.pb.lease_device === deviceId) this.dropLease(tx);
    this.emit(tx, 'device.revoked', { deviceId });
    return {};
  }

  private leaseLive(pb: PlaybackRow, now: number) {
    return pb.lease_device !== null && pb.lease_expires > now;
  }

  private automaticDevice(deviceId: string) {
    return !!this.db.prepare('select 1 from devices where id = ? and automatic = 1 and revoked = 0').get(deviceId);
  }

  private displayConnect(tx: Tx, secret: string) {
    const existing = this.db.prepare('select id, revoked from devices where automatic = 1 and token_hash = ?')
      .get(hash(secret)) as { id: string; revoked: number } | undefined;
    if (existing?.revoked) throw new CommandError('DEVICE_REVOKED', 'This display was disconnected by an admin');
    const deviceId = existing?.id ?? randomUUID();
    // Credentials identify reports, not an exclusive playback device. Keep a bounded
    // set of recent pages; reconnecting/refreshing never waits for another tab.
    if (!existing) {
      this.db.prepare(`delete from devices where automatic = 1 and id not in
        (select id from devices where automatic = 1 order by paired_at desc, rowid desc limit 31)`).run();
      this.db.prepare('insert into devices(id, name, token_hash, paired_at, automatic) values(?, ?, ?, ?, 1)')
        .run(deviceId, 'Display browser', hash(secret), tx.now);
    }
    return { deviceId, token: `${deviceId}.${secret}`, generation: tx.pb.generation, expiresAt: tx.now + this.policy.leaseMs };
  }

  private dropLease(tx: Tx) {
    tx.pb.generation++; // fences every report from the previous holder
    tx.pb.lease_device = null;
    tx.pb.lease_expires = 0;
    tx.pb.observed = null;
  }

  private claim(tx: Tx, deviceId: string, takeover: boolean) {
    const pb = tx.pb;
    if (this.leaseLive(pb, tx.now) && (pb.lease_device !== deviceId || !takeover)) {
      throw new CommandError('LEASE_HELD', pb.lease_device === deviceId
        ? 'This device already plays in another tab; confirm takeover to move playback here'
        : 'Another paired display holds playback; an admin must revoke it or wait for its lease to expire', true);
    }
    pb.generation++;
    pb.lease_device = deviceId;
    pb.lease_expires = tx.now + this.policy.leaseMs;
    pb.acked_epoch = null;
    pb.observed = JSON.stringify({ deviceId, status: 'needs_activation', loadId: null, ackedEpoch: null, positionSec: null, observedAt: tx.now, error: null });
    this.emit(tx, 'player.claimed', { deviceId, generation: pb.generation });
    return { generation: pb.generation, expiresAt: pb.lease_expires };
  }

  private requireLease(tx: Tx, deviceId: string, generation: number) {
    if (tx.pb.lease_device !== deviceId || tx.pb.generation !== generation || !this.leaseLive(tx.pb, tx.now)) {
      throw new CommandError('STALE_LEASE', 'This player no longer holds playback; reclaim and reload current state');
    }
  }

  private release(tx: Tx, deviceId: string, generation: number) {
    this.requireLease(tx, deviceId, generation);
    this.dropLease(tx);
    this.emit(tx, 'player.released', { deviceId });
    return {};
  }

  private report(tx: Tx, deviceId: string, report: PlayerReport) {
    const pb = tx.pb;
    const automatic = this.automaticDevice(deviceId);
    if (!automatic) this.requireLease(tx, deviceId, report.generation);
    // A late unload report cannot change playback after the night ends.
    if (automatic && !this.openNight()) return {};
    if (report.loadId > pb.load_id || report.epoch > pb.epoch) throw new CommandError('BAD_REQUEST', 'Report is ahead of desired state');
    // Automatic displays use this timestamp only for observed health, never as a
    // lease that can prevent playback. Multiple tabs may report the same load.
    pb.lease_device = deviceId;
    pb.lease_expires = tx.now + this.policy.leaseMs;
    if (automatic) this.db.prepare('update devices set paired_at = ? where id = ?').run(tx.now, deviceId);
    const suspended = pb.suspended ? (JSON.parse(pb.suspended) as Suspended) : null;
    if (report.previous && suspended && report.previous.loadId === suspended.loadId) {
      // Actual paused position of the interrupted mix replaces the last heartbeat.
      suspended.positionSec = report.previous.positionSec;
      pb.suspended = JSON.stringify(suspended);
    } else if (suspended && pb.phase === 'request' && pb.current_id === null && report.loadId === suspended.loadId) {
      // Requests-only idle sends no new load, so no `previous` is ever reported. The player still holds the
      // suspended master paused and keeps heartbeating its actual position; track it as the checkpoint.
      suspended.positionSec = report.positionSec;
      pb.suspended = JSON.stringify(suspended);
    }
    if (report.loadId !== pb.load_id || report.epoch < pb.seek_epoch) return {}; // stale load/seek: no transitions
    const before = pb.observed ? (JSON.parse(pb.observed) as ObservedPlayback) : null;
    const acked = Math.max(pb.acked_epoch ?? 0, report.epoch);
    // A pause has one checkpoint for its applied epoch. Repeated heartbeats
    // (including other display tabs) cannot move it; an explicit seek/new intent
    // changes the epoch and permits a new checkpoint.
    const pausedCheckpoint = pb.intent === 'paused' && report.status === 'paused'
      && before?.status === 'paused' && before.loadId === report.loadId
      && before.ackedEpoch === pb.epoch && report.epoch === pb.epoch;
    const observed: ObservedPlayback = {
      deviceId, status: report.status, loadId: report.loadId, ackedEpoch: acked,
      positionSec: pausedCheckpoint ? before.positionSec : report.positionSec,
      observedAt: tx.now, error: report.error ?? null,
    };
    pb.observed = JSON.stringify(observed);
    if (before?.status !== observed.status || pb.acked_epoch !== acked) tx.touched = true;
    pb.acked_epoch = acked;
    if (pb.phase === 'master' && pb.current_id) pb.master_position = observed.positionSec ?? report.positionSec;
    if (report.status === 'ended' && report.epoch >= pb.seek_epoch) {
      this.emit(tx, 'player.ended', { kind: pb.phase, entryId: pb.current_id });
      if (pb.phase === 'master') this.onMasterEnded(tx);
      else this.onRequestEnded(tx, 'played');
    } else if (report.status === 'error') {
      this.onPlaybackError(tx, report.error ?? 'Playback error', report.positionSec);
    }
    return {};
  }

  private onPlaybackError(tx: Tx, error: string, positionSec: number) {
    const pb = tx.pb;
    this.emit(tx, 'player.error', { kind: pb.phase, entryId: pb.current_id, error });
    if (pb.phase === 'request') {
      const row = this.request(pb.current_id);
      if (!row) return;
      if (row.play_attempts < this.policy.playbackAttempts) {
        this.db.prepare('update requests set play_attempts = play_attempts + 1 where id = ?').run(row.id);
        this.newLoad(tx, positionSec);
      } else {
        this.onRequestEnded(tx, 'failed', error);
      }
      return;
    }
    const row = this.master(pb.current_id);
    if (!row) return;
    const failures = row.failures + 1;
    const unusable = failures >= this.policy.masterFailureLimit;
    this.db.prepare('update master_items set failures = ?, error = ?, status = ? where id = ?')
      .run(failures, error, unusable ? 'unusable' : row.status, row.id);
    if (unusable) this.selectMaster(tx, false);
    else this.newLoad(tx, positionSec);
  }

  // attendee commands

  private requestSubmit(tx: Tx, identity: Identity, resolved: ResolvedSource, commandId: string) {
    this.assertUsernameCanRequest(identity);
    const night = this.openNight();
    if (!night) throw new CommandError('NIGHT_CLOSED', 'Requests are closed until an organizer opens tonight’s session');
    const duplicate = this.db.prepare("select id from requests where night_id = ? and recording_key = ? and status in ('preparing','ready')")
      .get(night.id, resolved.recordingKey);
    if (duplicate) throw new CommandError('DUPLICATE_REQUEST', 'That recording is already waiting in the queue');
    const id = randomUUID();
    const max = (this.db.prepare('select max(order_key) as k from requests where night_id = ?').get(night.id) as { k: number | null }).k ?? 0;
    this.db.prepare(`insert into requests(id, night_id, requester_key, requester_name, order_key, source_url, provider, title, artist, artwork_url,
      duration_sec, recording_key, selection, status, created_at) values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'preparing', ?) `)
      .run(id, night.id, identity.key, identity.username ?? identity.displayName, max + 1, resolved.ref.canonicalUrl, resolved.ref.provider, resolved.title,
        resolved.artist, resolved.artworkUrl ?? null, resolved.durationSec, resolved.recordingKey, JSON.stringify(resolved.selection ?? null), tx.now);
    this.rebalanceRequestQueue(night.id);
    this.emit(tx, 'request.submitted', { entryId: id, commandId, username: identity.username ?? identity.displayName, title: resolved.title });
    return { entryId: id };
  }

  private usernameBanError(identity: Identity): CommandError | null {
    const hasBans = !!this.db.prepare('select 1 from banned_usernames limit 1').get();
    if (!hasBans) return null;
    if (!identity.username) return new CommandError('USERNAME_REQUIRED', 'Sign in again so your Purdue Hackers ID username can be checked');
    const username = normalizeUsername(identity.username);
    if (this.db.prepare('select 1 from banned_usernames where username = ?').get(username)) {
      return new CommandError('USERNAME_BANNED', 'This Purdue Hackers ID username cannot submit requests');
    }
    return null;
  }

  private assertUsernameCanRequest(identity: Identity) {
    const error = this.usernameBanError(identity);
    if (error) throw error;
  }

  private setUsernameBan(tx: Tx, raw: string, banned: boolean) {
    const username = normalizeUsername(raw);
    if (!/^[a-z0-9._-]{1,40}$/.test(username)) throw new CommandError('BAD_REQUEST', 'Enter a valid PH ID username');
    if (banned) {
      const result = this.db.prepare('insert or ignore into banned_usernames(username, created_at) values(?, ?)').run(username, tx.now);
      if (Number(result.changes)) this.emit(tx, 'requester.banned', { username });
    } else {
      const result = this.db.prepare('delete from banned_usernames where username = ?').run(username);
      if (Number(result.changes)) this.emit(tx, 'requester.unbanned', { username });
    }
    return { username, banned };
  }

  // reconcile

  /**
   * Time-based transitions, lease expiry, ack timeouts, preparation, and cache
   * retention. Safe to call repeatedly and concurrently; also run on a server
   * interval so no browser timer is the only trigger.
   */
  reconcile(): Promise<void> {
    if (this.reconciling) return this.reconciling;
    this.reconciling = this.reconcileOnce().finally(() => {
      this.reconciling = null;
    });
    return this.reconciling;
  }

  private async reconcileOnce() {
    if (this.closed) return;
    this.tick();
    if (this.closed) return;
    await this.pumpPreparation();
    if (this.closed) return;
    this.tick();
    if (this.closed) return;
    await this.syncRetention();
  }

  /** Synchronous time-driven transitions. */
  tick() {
    this.transaction((tx) => {
      const pb = tx.pb;
      if (this.openDisplayStreams.size === 0 && this.noDisplaySince !== null && tx.now - this.noDisplaySince >= this.policy.noDisplayPauseMs) {
        this.noDisplaySince = null;
        if (this.openDisplayCount(pb, tx.now) === 0 && this.openNight() && (pb.intent === 'playing' || pb.autostart === 1)) {
          this.pauseForNoDisplay(tx);
        }
      }
      if (pb.lease_device && pb.lease_expires <= tx.now) {
        const observed = pb.observed ? (JSON.parse(pb.observed) as ObservedPlayback) : null;
        if (observed?.status !== 'offline') {
          pb.observed = JSON.stringify({ ...(observed ?? {}), deviceId: pb.lease_device, status: 'offline' });
          this.emit(tx, 'player.offline', { deviceId: pb.lease_device });
        }
        if (this.openDisplayStreams.size === 0 && this.automaticDevice(pb.lease_device) && this.openNight() && (pb.intent === 'playing' || pb.autostart === 1)) {
          this.pauseForNoDisplay(tx);
        }
      }
      const openDisplays = this.openDisplayCount(pb, tx.now);
      if (pb.acked_epoch !== pb.epoch && pb.desired_at && tx.now - pb.desired_at >= this.policy.ackTimeoutMs && !pb.unconfirmed_noted && pb.lease_device && !(pb.intent === 'paused' && openDisplays === 0)) {
        pb.unconfirmed_noted = 1;
        this.emit(tx, 'player.unconfirmed', { epoch: pb.epoch });
      }
      this.schedule(tx);
    }, () => undefined);
  }

  private resolvedFromRow(row: MasterRow | RequestRow): ResolvedSource {
    return {
      ref: canonicalizeUrl(row.source_url),
      title: row.title,
      artist: row.artist,
      durationSec: row.duration_sec,
      recordingKey: row.recording_key,
      ...(row.artwork_url ? { artworkUrl: row.artwork_url } : {}),
      selection: JSON.parse(row.selection),
    };
  }

  private async pumpPreparation() {
    for (let pass = 0; pass < 64; pass++) {
      if (this.closed) return;
      const pending = [
        ...(this.db.prepare("select * from master_items where status = 'preparing' and removed = 0 order by order_key asc, rowid asc").all() as unknown as MasterRow[])
          .map((row) => ({ table: 'master_items' as const, row: row as MasterRow | RequestRow })),
        ...(this.db.prepare("select * from requests where status = 'preparing' order by order_key asc, rowid asc").all() as unknown as RequestRow[])
          .map((row) => ({ table: 'requests' as const, row: row as MasterRow | RequestRow })),
      ];
      if (!pending.length) return;

      const inFlight = pending.filter(({ row }) => row.job_id !== null);
      await Promise.all(inFlight.map(async ({ table, row }) => {
        if (this.preparing.has(row.id) || this.closed) return;
        this.preparing.add(row.id);
        try {
          await this.pollJob(table, row);
        } finally {
          this.preparing.delete(row.id);
        }
      }));
      if (this.closed) return;

      const activeCount =
        (this.db.prepare("select count(*) as n from master_items where status = 'preparing' and removed = 0 and job_id is not null").get() as { n: number }).n +
        (this.db.prepare("select count(*) as n from requests where status = 'preparing' and job_id is not null").get() as { n: number }).n;
      const slots = Math.max(0, MAX_ADMITTED_JOBS - activeCount);
      if (slots === 0) return;

      const queuedMaster = (this.db.prepare("select * from master_items where status = 'preparing' and removed = 0 and job_id is null order by order_key asc, rowid asc").all() as unknown as MasterRow[])
        .map((row) => ({ table: 'master_items' as const, row: row as MasterRow | RequestRow }));
      const queuedRequests = (this.db.prepare("select * from requests where status = 'preparing' and job_id is null order by order_key asc, rowid asc").all() as unknown as RequestRow[])
        .map((row) => ({ table: 'requests' as const, row: row as MasterRow | RequestRow }));
      const needMaster = !this.nextMaster(null, true) && queuedMaster.length > 0;
      const prioritized = needMaster
        ? [queuedMaster[0]!, ...queuedRequests, ...queuedMaster.slice(1)]
        : [...queuedRequests, ...queuedMaster];
      const toStart = prioritized.slice(0, slots);
      if (!toStart.length) return;

      let finishedAny = false;
      await Promise.all(toStart.map(async ({ table, row }) => {
        if (this.preparing.has(row.id)) return;
        this.preparing.add(row.id);
        try {
          const jobId = await this.startJob(table, row);
          if (jobId) {
            if (await this.pollJob(table, { ...row, job_id: jobId })) finishedAny = true;
          }
        } finally {
          this.preparing.delete(row.id);
        }
      }));
      if (!finishedAny || prioritized.length <= toStart.length) return;
    }
  }

  private async startJob(table: 'master_items' | 'requests', row: MasterRow | RequestRow): Promise<string | null> {
    const purpose: MediaPurpose = table === 'requests' ? 'request' : 'master';
    try {
      const { jobId } = await this.media.prepare(this.resolvedFromRow(row), purpose);
      return this.transaction((tx) => {
        const changes = this.db.prepare(`update ${table} set job_id = ?, prep_attempts = prep_attempts + 1 where id = ? and status = 'preparing' and job_id is null`)
          .run(jobId, row.id).changes;
        if (changes) this.emit(tx, 'media.preparing', { entryId: row.id });
        return changes ? jobId : null;
      }, (value) => value);
    } catch (error) {
      if (error instanceof PortError && error.details?.kind === 'worker_busy') {
        return null;
      }
      const technical = error instanceof PortError ? error.technical : true;
      this.transaction((tx) => {
        this.db.prepare(`update ${table} set prep_attempts = prep_attempts + 1 where id = ?`).run(row.id);
        if (!technical || row.prep_attempts + 1 >= this.policy.preparationAttempts) {
          this.preparationFailed(tx, table, row.id, (error as Error).message);
        }
      }, () => undefined);
      return null;
    }
  }

  private async pollJob(table: 'master_items' | 'requests', row: MasterRow | RequestRow): Promise<boolean> {
    let state: JobState;
    try {
      state = await this.media.job(row.job_id!);
    } catch {
      return false; // transient polling failure; try again next reconcile
    }
    if (state.status !== 'ready' && state.status !== 'failed') return false;
    let finished = false;
    this.transaction((tx) => {
      const current = this.db.prepare(`select status, job_id, prep_attempts from ${table} where id = ?`).get(row.id) as
        { status: string; job_id: string | null; prep_attempts: number } | undefined;
      if (!current || current.status !== 'preparing' || current.job_id !== row.job_id) return; // superseded
      if (state.status === 'ready') {
        // The prepared asset's validated duration is authoritative over metadata.
        const duration = state.asset.durationSec;
        if (!Number.isFinite(duration) || duration <= 0 || !Number.isInteger(state.asset.byteLength) || state.asset.byteLength <= 0) {
          if (current.prep_attempts < this.policy.preparationAttempts) {
            this.db.prepare(`update ${table} set job_id = null where id = ?`).run(row.id);
            this.emit(tx, 'media.retrying', { entryId: row.id });
          } else {
            this.preparationFailed(tx, table, row.id, 'Prepared audio asset is incomplete or invalid');
            finished = true;
          }
          return;
        }
        if (table === 'requests' && duration >= this.policy.requestMaxSec) {
          this.preparationFailed(tx, table, row.id, 'Prepared recording is six minutes or longer');
          finished = true;
          return;
        }
        if (table === 'master_items' && duration > this.policy.masterMaxSec) {
          this.preparationFailed(tx, table, row.id, 'Prepared master recording exceeds four hours');
          finished = true;
          return;
        }
        this.db.prepare(`update ${table} set status = 'ready', asset = ?, duration_sec = ?, error = null where id = ?`)
          .run(JSON.stringify(state.asset), duration, row.id);
        this.emit(tx, 'media.ready', { entryId: row.id });
        finished = true;
      } else if (state.retryable && current.prep_attempts < this.policy.preparationAttempts) {
        this.db.prepare(`update ${table} set job_id = null where id = ?`).run(row.id);
        this.emit(tx, 'media.retrying', { entryId: row.id });
      } else {
        this.preparationFailed(tx, table, row.id, state.error);
        finished = true;
      }
    }, () => undefined);
    return finished;
  }

  private preparationFailed(tx: Tx, table: 'master_items' | 'requests', id: string, error: string) {
    if (table === 'requests') {
      const row = this.request(id);
      this.db.prepare("update requests set status = 'failed', error = ?, finished_at = ? where id = ? and status = 'preparing'")
        .run(error.slice(0, 300), tx.now, id);
      if (row) this.rebalanceRequestQueue(row.night_id);
      this.emit(tx, 'request.failed', { entryId: id });
    } else {
      this.db.prepare("update master_items set status = 'failed', error = ? where id = ?").run(error.slice(0, 300), id);
      this.emit(tx, 'master.failed', { entryId: id });
    }
  }

  /** Every asset the queue still needs: current, suspended mix, ready masters, waiting requests. */
  retentionSet(): string[] {
    const ids = new Set<string>();
    const add = (asset: string | null) => {
      const parsed = asset ? (JSON.parse(asset) as AssetDescriptor) : null;
      if (parsed) ids.add(parsed.assetId);
    };
    for (const row of this.db.prepare("select asset from master_items where removed = 0 and status = 'ready'").all() as { asset: string | null }[]) add(row.asset);
    for (const row of this.db.prepare("select asset from requests where status in ('ready','playing')").all() as { asset: string | null }[]) add(row.asset);
    const pb = this.db.prepare('select current_id, suspended from playback').get() as { current_id: string | null; suspended: string | null };
    const suspended = pb.suspended ? (JSON.parse(pb.suspended) as Suspended) : null;
    add(this.master(suspended?.itemId ?? null)?.asset ?? null);
    add(this.master(pb.current_id)?.asset ?? this.request(pb.current_id)?.asset ?? null);
    return [...ids].sort();
  }

  private async syncRetention() {
    const set = this.retentionSet();
    const key = JSON.stringify(set);
    if (key === this.retained) return;
    const revision = Number((this.db.prepare("update meta set value = cast(value as integer) + 1 where key = 'retention_revision' returning value")
      .get() as { value: string }).value);
    try {
      await this.media.retain(revision, set);
      this.retained = key;
    } catch (error) {
      console.warn('[jukebox] cache retention sync failed; will retry', (error as Error).message);
    }
  }

  // snapshots

  events(after: number, limit = 200): EventRecord[] {
    return (this.db.prepare('select * from events where revision > ? order by seq limit ?').all(after, limit) as
      { seq: number; revision: number; at: number; type: string; data: string }[])
      .map((e) => ({ seq: e.seq, revision: e.revision, at: e.at, type: e.type, data: JSON.parse(e.data) }));
  }

  snapshot(actor: Actor): Snapshot {
    const role = this.roleOf(actor);
    const now = this.clock.now();
    const pb = this.db.prepare('select * from playback where id = 1').get() as unknown as PlaybackRow;
    const nightRow = this.openNight() ??
      (this.db.prepare('select * from nights order by opened_at desc limit 1').get() as unknown as NightRow | undefined);
    const night = nightRow ? { id: nightRow.id, status: nightRow.status, openedAt: nightRow.opened_at, closedAt: nightRow.closed_at } : null;
    const live = this.leaseLive(pb, now);
    const observedRaw = pb.observed ? (JSON.parse(pb.observed) as ObservedPlayback) : null;
    const observed = observedRaw && pb.lease_device ? { ...observedRaw, status: live ? observedRaw.status : 'offline' as const } : null;
    const currentRow = pb.phase === 'master' ? this.master(pb.current_id) : this.request(pb.current_id);
    const suspended = pb.suspended ? (JSON.parse(pb.suspended) as Suspended) : null;
    const suspendedRow = this.master(suspended?.itemId ?? null);
    const nextMasterRow = pb.phase === 'request' && suspendedRow
      ? suspendedRow
      : this.nextMaster(pb.master_cursor, pb.phase === 'master' && pb.current_id === null);
    const ready = !!this.nextReadyRequest();
    const due = pb.period_paused_at === null && pb.mode === 'auto' && pb.phase === 'master' && pb.period_started_at !== null && now - pb.period_started_at >= this.periodOf(pb) && ready;
    const openDisplays = this.openDisplayCount(pb, now);
    const confirmation = night?.status !== 'open' || pb.current_id === null || (pb.intent === 'paused' && openDisplays === 0) ? 'none'
      : (pb.acked_epoch ?? -1) >= pb.epoch ? 'confirmed'
      : now - pb.desired_at >= this.policy.ackTimeoutMs ? 'unconfirmed' : 'requested';
    const identity = actor.kind === 'user' ? actor.identity : null;
    const isAdmin = role === 'admin';
    const visible = isAdmin
      ? "status in ('preparing','ready','playing') or (finished_at is not null and finished_at > ?)"
      : "status in ('preparing','ready','playing') or (requester_key = ? and finished_at > ?)";
    const requestRows = night && nightRow
      ? this.db.prepare(`select * from requests where night_id = ? and (${visible}) order by case status when 'playing' then 0 when 'ready' then 1 when 'preparing' then 1 else 2 end, order_key, rowid`)
        .all(...(isAdmin ? [nightRow.id, now - 3600_000] : [nightRow.id, identity?.key ?? '', now - 3600_000])) as unknown as RequestRow[]
      : [];
    const alerts: Alert[] = [];
    if (night?.status === 'open' && pb.no_master) alerts.push({ code: 'no_master_available', message: 'No playable master music; playback is paused' });
    if (night?.status === 'open' && pb.lease_device && !live) alerts.push({ code: 'player_offline', message: 'Playback reports interrupted; the display reconnects automatically' });
    if (confirmation === 'unconfirmed') alerts.push({ code: 'unconfirmed_command', message: 'The player has not confirmed the latest change' });

    const snapshot: Snapshot = {
      contractVersion: CONTRACT_VERSION,
      revision: this.revision(),
      serverTime: now,
      role,
      night,
      visualizer: {
        mode: pb.visualizer_mode,
        preset: pb.visualizer_preset,
        presetNonce: pb.visualizer_preset_nonce,
      },
      openDisplays,
      schedule: {
        phase: pb.phase,
        intent: pb.intent,
        periodStartedAt: pb.period_started_at,
        periodPausedAt: pb.period_paused_at,
        periodMs: this.periodOf(pb),
        periodDefaultMs: this.policy.periodMs,
        periodMinMs: this.policy.periodMinMs,
        periodMaxMs: this.policy.periodMaxMs,
        mode: pb.mode,
        requestsIdle: pb.mode === 'requests' && pb.phase === 'request' && pb.current_id === null,
        turnDue: due,
        dueReason: !due ? null : pb.intent === 'paused' ? 'paused' : !live ? 'offline' : 'song_end',
      },
      nowPlaying: currentRow
        ? { kind: pb.phase, entryId: currentRow.id, title: currentRow.title, artist: currentRow.artist, durationSec: currentRow.duration_sec,
            ...(currentRow.artwork_url ? { artworkUrl: currentRow.artwork_url } : {}) }
        : null,
      nextMaster: nextMasterRow ? { title: nextMasterRow.title, artist: nextMasterRow.artist, durationSec: nextMasterRow.duration_sec,
        ...(nextMasterRow.artwork_url ? { artworkUrl: nextMasterRow.artwork_url } : {}) } : null,
      suspendedMaster: suspended && suspendedRow ? { entryId: suspendedRow.id, title: suspendedRow.title, positionSec: suspended.positionSec } : null,
      playback: {
        desiredEpoch: night?.status === 'open' && pb.current_id ? pb.epoch : null,
        ackedEpoch: pb.acked_epoch,
        confirmation,
        observed: role === 'public' || role === 'attendee' ? (observed ? { ...observed, deviceId: '', error: null } : null) : observed,
        volume: pb.volume,
      },
      requests: requestRows.map((r) => ({
        id: r.id,
        title: r.title,
        artist: r.artist,
        ...(r.artwork_url ? { artworkUrl: r.artwork_url } : {}),
        durationSec: r.duration_sec,
        status: r.status as RequestStatus,
        ...((isAdmin || (role === 'player' && r.status === 'playing')) ? { requester: r.requester_name } : {}),
        ...(isAdmin ? { sourceUrl: r.source_url, error: r.error ?? undefined } : {}),
        ...(identity && r.requester_key === identity.key ? { mine: true, sourceUrl: r.source_url, error: r.error ?? undefined } : {}),
      })),
      alerts: isAdmin ? alerts : [],
    };
    if (isAdmin) {
      snapshot.master = (this.db.prepare('select * from master_items where removed = 0 order by order_key').all() as unknown as MasterRow[]).map((m) => ({
        id: m.id, title: m.title, artist: m.artist, durationSec: m.duration_sec, isMix: this.isMix(m),
        ...(m.artwork_url ? { artworkUrl: m.artwork_url } : {}),
        status: m.status as MasterStatus, sourceUrl: m.source_url,
      }));
      snapshot.devices = (this.db.prepare('select * from devices order by paired_at').all() as { id: string; name: string; revoked: number; paired_at: number }[])
        .map((d) => ({ id: d.id, name: d.name, revoked: !!d.revoked, pairedAt: d.paired_at, holdsLease: live && pb.lease_device === d.id }));
      snapshot.bannedUsernames = (this.db.prepare('select username from banned_usernames order by username').all() as { username: string }[])
        .map((row) => row.username);
      snapshot.queueActivity = (this.db.prepare(`select seq, at, type, data from events
        where type in ('master.added', 'request.submitted', 'playlist.imported') and json_type(data, '$.username') = 'text'
        order by seq desc limit 12`).all() as { seq: number; at: number; type: string; data: string }[])
        .map(row => {
          const data = JSON.parse(row.data) as { commandId?: string; username: string; title: string; queue?: 'master' | 'request' };
          const queue = row.type === 'master.added'
            ? 'master' as const
            : row.type === 'playlist.imported' && data.queue === 'master'
              ? 'master' as const
              : 'request' as const;
          return { id: data.commandId ?? `event-${row.seq}`, at: row.at, username: data.username, title: data.title, queue };
        });
    }
    if (role === 'player') {
      const automatic = this.automaticDevice((actor as { deviceId: string }).deviceId);
      const holds = !automatic && live && pb.lease_device === (actor as { deviceId: string }).deviceId;
      snapshot.lease = holds ? { deviceId: pb.lease_device!, generation: pb.generation, expiresAt: pb.lease_expires } : null;
      snapshot.desired = (automatic || holds) && night?.status === 'open' ? this.desired(pb, currentRow) : null;
      if (automatic && snapshot.desired) {
        // New/reloaded pages start near the durable checkpoint. Existing pages
        // seek only when loadId/seekSeq changes, so reports never cause seek loops.
        const checkpoint = observedRaw?.loadId === pb.load_id && (observedRaw.ackedEpoch ?? -1) >= pb.seek_epoch
          ? observedRaw.positionSec : null;
        snapshot.desired.startPositionSec = checkpoint ?? (pb.phase === 'master' ? pb.master_position : pb.start_position);
      }
    }
    return snapshot;
  }

  private desired(pb: PlaybackRow, row: MasterRow | RequestRow | undefined): DesiredPlayback | null {
    const asset = row?.asset ? (JSON.parse(row.asset) as AssetDescriptor) : null;
    if (!row || !asset) return null;
    return {
      epoch: pb.epoch, loadId: pb.load_id, kind: pb.phase, entryId: row.id, asset, startPositionSec: pb.start_position,
      seekSeq: pb.seek_seq, intent: pb.intent, volume: pb.volume,
    };
  }
}

export type { CommandPayloads };

/** One service process per database: command dedupe and scheduling assume a single writer. */
function acquireLock(path: string): Database {
  // OS-backed SQLite locking survives PID reuse and container PID namespaces.
  // Hold a separate database's exclusive transaction for the authority's lifetime.
  // The kernel releases it even after SIGKILL; never delete this lock database.
  const lock = new Database(path);
  try {
    lock.run('pragma busy_timeout = 0; begin exclusive; create table if not exists authority (id integer);');
    return lock;
  } catch {
    lock.close();
    throw Error('Another Jukebox service is using this database');
  }
}
