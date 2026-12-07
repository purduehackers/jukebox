"""Metadata-only YouTube/SoundCloud playlist extraction subprocess. Never downloads media."""
import json
import math
import re
import sys
from urllib.parse import urlsplit
from .media import validate_playlist_source, validate_source

DEFAULT_LIMIT = 50
MAX_LIMIT = 50
PLACEHOLDER_TITLES = frozenset({'[Private video]', '[Deleted video]'})


def _valid_thumbnail(entry):
    thumb = entry.get('thumbnail')
    if isinstance(thumb, str) and urlsplit(thumb).scheme in ('http', 'https'):
        return thumb
    thumbs = entry.get('thumbnails')
    if isinstance(thumbs, list):
        for item in reversed(thumbs):
            if isinstance(item, dict):
                url = item.get('url')
                if isinstance(url, str) and urlsplit(url).scheme in ('http', 'https'):
                    return url
    return None


def _clamp_limit(limit):
    if limit is None:
        return DEFAULT_LIMIT
    if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1:
        raise ValueError('limit must be a positive integer')
    return min(limit, MAX_LIMIT)


def playlist_items(info, provider, limit=DEFAULT_LIMIT):
    limit = _clamp_limit(limit)
    if not isinstance(info, dict):
        raise ValueError('Playlist metadata unavailable')
    raw_entries = list(info.get('entries') or [])
    truncated = len(raw_entries) > limit
    playlist_count = info.get('playlist_count')
    total_count = playlist_count if isinstance(playlist_count, int) and not isinstance(playlist_count, bool) and playlist_count >= len(raw_entries) else len(raw_entries)
    raw_title = info.get('title')
    playlist_title = raw_title.strip()[:300] if isinstance(raw_title, str) and raw_title.strip() else None

    items = []
    skipped = 0
    for entry in raw_entries[:limit]:
        if not isinstance(entry, dict):
            skipped += 1
            continue
        if entry.get('is_live') or entry.get('live_status') in ('is_live', 'is_upcoming'):
            skipped += 1
            continue
        title = entry.get('title')
        if not isinstance(title, str) or not title.strip() or title.strip() in PLACEHOLDER_TITLES:
            skipped += 1
            continue

        if provider == 'youtube':
            vid = str(entry.get('id') or '')
            if not re.fullmatch(r'[A-Za-z0-9_-]{11}', vid):
                skipped += 1
                continue
            url = 'https://www.youtube.com/watch?v=' + vid
            recording_key = 'youtube:' + vid
        else:
            candidate_url = entry.get('url') or entry.get('webpage_url')
            try:
                url = validate_source(candidate_url)
            except ValueError:
                skipped += 1
                continue
            if not url.startswith('https://soundcloud.com/'):
                skipped += 1
                continue
            sc_id = str(entry.get('id') or '')
            recording_key = ('soundcloud:' + sc_id) if re.fullmatch(r'\d{1,20}', sc_id) else None

        duration = entry.get('duration')
        duration_sec = float(duration) if isinstance(duration, (int, float)) and not isinstance(duration, bool) and math.isfinite(duration) and duration > 0 else None
        raw_artist = entry.get('artist') or entry.get('track_artist') or entry.get('channel') or entry.get('uploader')
        artist = raw_artist.strip()[:300] if isinstance(raw_artist, str) and raw_artist.strip() else None
        items.append({
            'url': url,
            'title': title.strip()[:500],
            'artist': artist,
            'durationSec': duration_sec,
            'recordingKey': recording_key,
            'thumbnail': _valid_thumbnail(entry),
        })

    return {
        'title': playlist_title,
        'totalCount': total_count,
        'truncated': truncated,
        'items': items,
        'skippedUnavailable': skipped,
    }


def extract_playlist(source, limit=DEFAULT_LIMIT):
    import yt_dlp
    canonical = validate_playlist_source(source)
    limit = _clamp_limit(limit)
    provider = 'soundcloud' if canonical.startswith('https://soundcloud.com/') else 'youtube'
    options = {
        'extract_flat': 'in_playlist',
        'skip_download': True,
        'playlistend': limit + 1,
        'socket_timeout': 15,
        'retries': 1,
        'extractor_retries': 1,
        'quiet': True,
        'noprogress': True,
        'cachedir': False,
        'remote_components': [],
        'js_runtimes': {'bun': {}},
    }
    with yt_dlp.YoutubeDL(options) as ydl:
        info = ydl.extract_info(canonical, download=False)
    parsed = playlist_items(info, provider, limit)
    return {'source': canonical, 'provider': provider, **parsed}


def main():
    source = sys.argv[1]
    limit = int(sys.argv[2]) if len(sys.argv) > 2 else DEFAULT_LIMIT
    print(json.dumps(extract_playlist(source, limit)))


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        print(json.dumps({'error': f'{type(exc).__name__}: {exc}'}), file=sys.stderr)
        sys.exit(1)
