// Pure server-side URL parsing. Never fetches; never builds shell commands.
import type { PlaylistKind, PlaylistRef, SourceRef } from '../contract/types.ts';
import { PortError } from './ports.ts';

const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
const YOUTUBE_PLAYLIST_ID = /^[A-Za-z0-9_-]{2,128}$/;
const SPOTIFY_ID = /^[A-Za-z0-9]{22}$/;
const NUMERIC_ID = /^\d{1,15}$/;
const APPLE_PLAYLIST_ID = /^pl\.[A-Za-z0-9._-]{4,80}$/;
const SOUNDCLOUD_ARTIST = /^[A-Za-z0-9_-]{1,100}$/;
const SOUNDCLOUD_TRACK = /^[A-Za-z0-9_-]{1,200}$/;
const SOUNDCLOUD_SECRET = /^s-[A-Za-z0-9_-]{4,64}$/;
const YOUTUBE_HOSTS = new Set(['www.youtube.com', 'youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be']);
const SOUNDCLOUD_HOSTS = new Set(['soundcloud.com', 'www.soundcloud.com', 'm.soundcloud.com']);
const SOUNDCLOUD_RESERVED_FIRST = new Set([
  'discover', 'stream', 'upload', 'search', 'you', 'settings', 'notifications', 'messages',
  'charts', 'stations', 'popular', 'pages', 'terms-of-use', 'imprint', 'jobs', 'pro', 'go',
  'mobile', 'creators', 'people', 'tags', 'tracks', 'sets', 'albums', 'playlists',
]);
const SOUNDCLOUD_RESERVED_SECOND = new Set([
  'tracks', 'albums', 'sets', 'reposts', 'likes', 'spotlight', 'comments', 'popular-tracks',
  'followers', 'following', 'recommended',
]);
export const FIXTURE_SOURCES = ['fixture:master', 'fixture:request', 'fixture:song', 'fixture:aac'] as const;

function validateHttpsUrl(input: unknown, emptyMessage: string): { url: URL; host: string } {
  if (typeof input !== 'string' || input.length === 0 || input.length > 2048) {
    throw new PortError('INVALID_SOURCE', emptyMessage);
  }
  const raw = input.trim();
  if (/(?:^|\/)(?:\.|%2e){1,2}(?:\/|[?#]|$)/i.test(raw) || /[\\\u0000-\u0020\u007f]/.test(raw) || /^https:\/\/[^/]*:/.test(raw)) {
    throw new PortError('INVALID_SOURCE', 'Use a plain HTTPS link without a port');
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new PortError('INVALID_SOURCE', 'That is not a valid link');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) {
    throw new PortError('INVALID_SOURCE', 'Only plain HTTPS links are supported');
  }
  const authority = /^https:\/\/([^/?#]+)/i.exec(raw)?.[1];
  if (!authority || authority.toLowerCase() !== url.hostname) throw new PortError('INVALID_SOURCE', 'Use a plain provider hostname');
  return { url, host: url.hostname.toLowerCase() };
}

export function canonicalizeUrl(input: unknown): SourceRef {
  if (typeof input === 'string' && (FIXTURE_SOURCES as readonly string[]).includes(input.trim())) {
    const raw = input.trim();
    return { provider: 'fixture', itemId: raw.slice('fixture:'.length), canonicalUrl: raw };
  }
  const { url, host } = validateHttpsUrl(input, 'Paste a single YouTube, SoundCloud, Spotify, Apple Music, or Deezer track link');

  // Only the content ID matters. Every other query parameter and the fragment are
  // navigation/tracking context (si, drli, utm_*, redirects, #t=...): they are
  // discarded, never validated or forwarded, because the canonical URL is rebuilt
  // from the ID alone.
  let youtube: string | null = null;
  if (YOUTUBE_HOSTS.has(host) && host !== 'youtu.be' && url.pathname === '/watch') {
    youtube = url.searchParams.get('v');
  } else if (host === 'youtu.be') {
    youtube = url.pathname.slice(1);
  } else if (YOUTUBE_HOSTS.has(host) && host !== 'youtu.be' && /^\/(?:shorts|live)\/[^/]+$/.test(url.pathname)) {
    youtube = url.pathname.split('/')[2]!;
  }
  if (youtube !== null) {
    if (!YOUTUBE_ID.test(youtube)) throw new PortError('INVALID_SOURCE', 'Invalid YouTube video ID');
    return { provider: 'youtube', itemId: youtube, canonicalUrl: `https://www.youtube.com/watch?v=${youtube}` };
  }
  const spotify = /^\/(?:intl-[a-z]{2}\/)?track\/([^/]+)$/.exec(url.pathname);
  if (host === 'open.spotify.com' && spotify) {
    const id = spotify[1]!;
    if (!SPOTIFY_ID.test(id)) throw new PortError('INVALID_SOURCE', 'Invalid Spotify track ID');
    return { provider: 'spotify', itemId: id, canonicalUrl: `https://open.spotify.com/track/${id}` };
  }
  if (host === 'deezer.com' || host === 'www.deezer.com') {
    // Track URL with optional locale prefix, e.g. /track/<id> or /us/track/<id>.
    // Redirect shorteners (link.deezer.com, deezer.page.link) are not fetched, so
    // they stay unsupported; the canonical form re-parses to itself.
    const deezer = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?track\/([^/]+)$/i.exec(url.pathname);
    if (deezer) {
      if (!NUMERIC_ID.test(deezer[1]!)) throw new PortError('INVALID_SOURCE', 'Invalid Deezer track ID');
      return { provider: 'deezer', itemId: deezer[1]!, canonicalUrl: `https://www.deezer.com/track/${deezer[1]}` };
    }
  }
  if (host === 'music.apple.com') {
    // Album URL with ?i=<trackId> or /song/<slug>/<id>.
    // The service stores `canonicalUrl` and re-parses it for preparation, so the canonical
    // form `/song/<id>` must canonicalize to itself.
    const song = /^\/(?:[a-z]{2}\/)?song\/(?:[^/]+\/)?(\d{1,15})$/.exec(url.pathname);
    const album = /^\/[a-z]{2}\/album\/[^/]+\/\d{1,15}$/.test(url.pathname) ? url.searchParams.get('i') : null;
    if (song && url.searchParams.has('i') && url.searchParams.get('i') !== song[1]) throw new PortError('INVALID_SOURCE', 'Conflicting Apple Music track IDs');
    const id = song?.[1] ?? album;
    if (id && NUMERIC_ID.test(id)) {
      const country = /^\/([a-z]{2})\//.exec(url.pathname)?.[1];
      return { provider: 'apple_music', itemId: id, canonicalUrl: `https://music.apple.com/${country && country !== 'us' ? country + '/' : ''}song/${id}` };
    }
  }
  if (host === 'on.soundcloud.com') {
    throw new PortError('SOURCE_UNSUPPORTED', 'Shortened SoundCloud links are not supported; open the link and paste the full soundcloud.com track URL');
  }
  if (SOUNDCLOUD_HOSTS.has(host)) {
    const trimmedPath = url.pathname.length > 1 && url.pathname.endsWith('/') ? url.pathname.slice(0, -1) : url.pathname;
    const segments = trimmedPath.split('/').slice(1);
    const artist = segments[0] ?? '';
    const track = segments[1] ?? '';
    const third = segments[2];
    if (segments.length >= 2 && (track.toLowerCase() === 'sets' || track.toLowerCase() === 'albums')) {
      throw new PortError('SOURCE_UNSUPPORTED', 'Playlists and albums cannot be requested; send a single track link');
    }
    if ((segments.length === 2 || segments.length === 3)
      && SOUNDCLOUD_ARTIST.test(artist) && SOUNDCLOUD_TRACK.test(track)
      && !SOUNDCLOUD_RESERVED_FIRST.has(artist.toLowerCase())
      && !SOUNDCLOUD_RESERVED_SECOND.has(track.toLowerCase())
      && (third === undefined || SOUNDCLOUD_SECRET.test(third))) {
      const slug = `${artist.toLowerCase()}/${track.toLowerCase()}`;
      const itemId = third ? `${slug}/${third}` : slug;
      return { provider: 'soundcloud', itemId, canonicalUrl: `https://soundcloud.com/${itemId}` };
    }
    throw new PortError('SOURCE_UNSUPPORTED', 'Unsupported SoundCloud link; send a single soundcloud.com track link');
  }
  if (url.searchParams.has('list') || /playlist|album/.test(url.pathname)) {
    throw new PortError('SOURCE_UNSUPPORTED', 'Playlists and albums cannot be requested; send a single track link');
  }
  throw new PortError('SOURCE_UNSUPPORTED', 'Unsupported link; use a YouTube, SoundCloud, Spotify, Apple Music, or Deezer track');
}

export function canonicalizePlaylistUrl(input: unknown): PlaylistRef {
  const { url, host } = validateHttpsUrl(input, 'Paste a YouTube, SoundCloud, Spotify, Apple Music, or Deezer playlist or album link');

  if (YOUTUBE_HOSTS.has(host) && host !== 'youtu.be' && url.pathname === '/playlist') {
    const list = url.searchParams.get('list');
    if (list === null || !YOUTUBE_PLAYLIST_ID.test(list)) {
      throw new PortError('INVALID_SOURCE', 'Invalid YouTube playlist ID');
    }
    return { provider: 'youtube', kind: 'playlist', itemId: list, canonicalUrl: `https://www.youtube.com/playlist?list=${list}` };
  }

  if (SOUNDCLOUD_HOSTS.has(host)) {
    const trimmedPath = url.pathname.length > 1 && url.pathname.endsWith('/') ? url.pathname.slice(0, -1) : url.pathname;
    const segments = trimmedPath.split('/').slice(1);
    const artist = segments[0] ?? '';
    const kindSeg = segments[1] ?? '';
    const slug = segments[2] ?? '';
    const fourth = segments[3];
    if ((segments.length === 3 || segments.length === 4)
      && kindSeg.toLowerCase() === 'sets'
      && SOUNDCLOUD_ARTIST.test(artist)
      && !SOUNDCLOUD_RESERVED_FIRST.has(artist.toLowerCase())
      && SOUNDCLOUD_TRACK.test(slug)
      && (fourth === undefined || SOUNDCLOUD_SECRET.test(fourth))) {
      const base = `${artist.toLowerCase()}/sets/${slug.toLowerCase()}`;
      const itemId = fourth ? `${base}/${fourth}` : base;
      return { provider: 'soundcloud', kind: 'playlist', itemId, canonicalUrl: `https://soundcloud.com/${itemId}` };
    }
    throw new PortError('SOURCE_UNSUPPORTED', 'Unsupported SoundCloud playlist link; send a soundcloud.com/<artist>/sets/<playlist> link');
  }

  const spotify = /^\/(?:intl-[a-z]{2}\/)?(playlist|album)\/([^/]+)$/.exec(url.pathname);
  if (host === 'open.spotify.com' && spotify) {
    const kind = spotify[1] as PlaylistKind;
    const id = spotify[2]!;
    if (!SPOTIFY_ID.test(id)) throw new PortError('INVALID_SOURCE', `Invalid Spotify ${kind} ID`);
    return { provider: 'spotify', kind, itemId: id, canonicalUrl: `https://open.spotify.com/${kind}/${id}` };
  }

  if (host === 'deezer.com' || host === 'www.deezer.com') {
    const deezer = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(playlist|album)\/([^/]+)$/i.exec(url.pathname);
    if (deezer) {
      const kind = deezer[1]!.toLowerCase() as PlaylistKind;
      const id = deezer[2]!;
      if (!NUMERIC_ID.test(id)) throw new PortError('INVALID_SOURCE', `Invalid Deezer ${kind} ID`);
      return { provider: 'deezer', kind, itemId: id, canonicalUrl: `https://www.deezer.com/${kind}/${id}` };
    }
  }

  if (host === 'music.apple.com') {
    const applePlaylist = /^\/(?:([a-z]{2})\/)?playlist\/(?:[^/]+\/)?([^/]+)$/.exec(url.pathname);
    if (applePlaylist) {
      const country = applePlaylist[1];
      const id = applePlaylist[2]!;
      if (!APPLE_PLAYLIST_ID.test(id)) throw new PortError('INVALID_SOURCE', 'Invalid Apple Music playlist ID');
      return { provider: 'apple_music', kind: 'playlist', itemId: id, canonicalUrl: `https://music.apple.com/${country && country !== 'us' ? country + '/' : ''}playlist/${id}` };
    }
    if (!url.searchParams.has('i')) {
      const appleAlbum = /^\/(?:([a-z]{2})\/)?album\/(?:[^/]+\/)?(\d{1,15})$/.exec(url.pathname);
      if (appleAlbum) {
        const country = appleAlbum[1];
        const id = appleAlbum[2]!;
        return { provider: 'apple_music', kind: 'album', itemId: id, canonicalUrl: `https://music.apple.com/${country && country !== 'us' ? country + '/' : ''}album/${id}` };
      }
    }
  }

  throw new PortError('SOURCE_UNSUPPORTED', 'Unsupported playlist link; use a YouTube, SoundCloud, Spotify, Apple Music, or Deezer playlist or album link');
}

export function isPlaylistUrl(input: unknown): boolean {
  try {
    canonicalizePlaylistUrl(input);
    return true;
  } catch {
    return false;
  }
}
