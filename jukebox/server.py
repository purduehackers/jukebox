"""Loopback-only audio worker HTTP API and range-capable media delivery."""
import argparse
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit
from .monitoring import capture_exception, init_monitoring
from .store import Store, Conflict

WEB = Path(__file__).resolve().parent.parent / 'web'
RESOLVES = threading.BoundedSemaphore(2)


def resolve_source(source, kind):
    from .media import FIXTURES, source_provider, validate_source
    canonical = validate_source(source)
    provider = source_provider(canonical)
    label = 'SoundCloud' if provider == 'soundcloud' else 'YouTube'
    if kind not in ('master', 'request'):
        raise ValueError('kind must be master or request')
    if canonical in FIXTURES:
        from .media import duration_ok
        duration = FIXTURES[canonical][0]
        duration_ok(duration, kind)
        name = canonical.split(':', 1)[1]
        return {'source':canonical,'id':name,'title':name,'artist':None,'duration':duration,'recordingKey':canonical}
    if not RESOLVES.acquire(blocking=False):
        raise ResolveBusy('Metadata resolve limit reached')
    proc = None
    try:
        proc = subprocess.Popen([sys.executable, '-m', 'jukebox.resolve', canonical, kind], stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
        try:
            out, err = proc.communicate(timeout=30)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL); proc.communicate()
            raise ResolveUnavailable('Metadata resolve timed out')
        if proc.returncode:
            message = f'{label} metadata resolve failed; try again later'
            # yt-dlp may emit warnings before our final JSON error. Read only our
            # structured error and remove upstream URLs rather than losing the cause.
            for line in reversed(err.decode(errors='replace').splitlines()):
                try:
                    detail = json.loads(line).get('error')
                    if isinstance(detail, str):
                        message = re.sub(r'https?://\S+', '[provider URL omitted]', detail)[:600]
                        break
                except (ValueError, AttributeError):
                    continue
            if 'requested format is not available' in message.lower():
                if provider == 'soundcloud':
                    raise ResolveUnavailable('SoundCloud did not expose a full audio-only stream for this track (Go+ preview-only or restricted tracks cannot be played).')
                raise ResolveUnavailable('YouTube did not expose a suitable audio-only format to this worker. Try again later or use another recording; no video fallback is allowed.')
            if any(s in message.lower() for s in ('duration', 'six minutes', 'audio-only', 'combined/video', 'completed individual', 'byte limit', 'preview')):
                raise ValueError(message)
            raise ResolveUnavailable(message)
        data = json.loads(out)
        return {'source':canonical, **data, 'recordingKey':f'{provider}:'+str(data['id'])}
    except ResolveUnavailable:
        raise
    except ValueError:
        raise
    except Exception as exc:
        raise ResolveUnavailable('Metadata resolve subprocess failed') from exc
    finally:
        if proc is not None:
            try: os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError: pass
        RESOLVES.release()


def search_candidates(query):
    if not isinstance(query, str) or not 1 <= len(query) <= 300 or any(ord(c) < 32 for c in query):
        raise ValueError('Search requires a short title and artist')
    if not RESOLVES.acquire(blocking=False):
        raise ResolveBusy('Metadata search/resolve limit reached')
    proc = None
    try:
        proc = subprocess.Popen([sys.executable, '-m', 'jukebox.search', query],
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
        try:
            out, _ = proc.communicate(timeout=30)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL); proc.communicate()
            raise ResolveUnavailable('YouTube candidate search timed out')
        if proc.returncode:
            raise ResolveUnavailable('YouTube candidate search failed; try again later')
        return json.loads(out)
    finally:
        if proc is not None:
            try: os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError: pass
        RESOLVES.release()


def extract_playlist_source(source, limit=50):
    from .media import validate_playlist_source
    canonical = validate_playlist_source(source)
    if limit is None:
        limit = 50
    if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1:
        raise ValueError('limit must be a positive integer')
    clamped_limit = min(limit, 50)
    provider = 'SoundCloud' if canonical.startswith('https://soundcloud.com/') else 'YouTube'
    if not RESOLVES.acquire(blocking=False):
        raise ResolveBusy('Metadata search/resolve limit reached')
    proc = None
    try:
        proc = subprocess.Popen(
            [sys.executable, '-m', 'jukebox.playlist', canonical, str(clamped_limit)],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True,
        )
        try:
            out, err = proc.communicate(timeout=45)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL); proc.communicate()
            raise ResolveUnavailable(f'{provider} playlist extract timed out')
        if proc.returncode:
            message = f'{provider} playlist extract failed; try again later'
            for line in reversed(err.decode(errors='replace').splitlines()):
                try:
                    detail = json.loads(line).get('error')
                    if isinstance(detail, str):
                        message = re.sub(r'https?://\S+', '[provider URL omitted]', detail)[:600]
                        break
                except (ValueError, AttributeError):
                    continue
            raise ResolveUnavailable(message)
        return json.loads(out)
    except (ResolveUnavailable, ValueError):
        raise
    except Exception as exc:
        raise ResolveUnavailable('Playlist extract subprocess failed') from exc
    finally:
        if proc is not None:
            try: os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError: pass
        RESOLVES.release()


class ResolveBusy(Exception): pass
class ResolveUnavailable(Exception): pass


def byte_range(header, size):
    if header is None:
        return 0, size-1, False
    match = re.fullmatch(r'bytes=(\d*)-(\d*)', header)
    if not match or not any(match.groups()):
        raise ValueError('Unsupported or malformed range')
    a, b = match.groups()
    if not a:
        length = int(b)
        if length <= 0:
            raise ValueError('Empty suffix')
        start, end = max(0, size-length), size-1
    else:
        start, end = int(a), min(int(b),size-1) if b else size-1
    if start >= size or start > end:
        raise ValueError('Unsatisfiable range')
    return start, end, True


def make_server(store, port=8971):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'

        def handle(self):
            try:
                super().handle()
            except (BrokenPipeError, ConnectionResetError):
                pass  # media loads/seeks commonly close keep-alive connections

        def log_message(self, *_):
            pass  # do not log submitted/source URLs or device tokens

        def reply(self, status, value, mime='application/json'):
            data = json.dumps(value).encode() if mime == 'application/json' else value
            self.send_response(status)
            self.send_header('Content-Type', mime)
            self.send_header('Content-Length', str(len(data)))
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.send_header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; media-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'")
            self.end_headers()
            if self.command != 'HEAD':
                self.wfile.write(data)

        def guard(self):
            allowed = {f'localhost:{self.server.server_port}', f'127.0.0.1:{self.server.server_port}'}
            if self.headers.get('Host') not in allowed:
                raise ValueError('Loopback Host required')
            origin = self.headers.get('Origin')
            if origin and origin not in {'http://' + host for host in allowed}:
                raise ValueError('Same-origin local worker requests only')

        def do_HEAD(self):
            self.do_GET()

        def do_GET(self):
            try:
                self.guard()
                path = urlsplit(self.path).path
                if path == '/api/status':
                    self.reply(200, {**store.listing(), 'player': store.player(),
                                     'capabilities': {'candidateSearch': 1, 'playlistExtract': 1},
                                     'limits': {'cacheBytes': store.max_bytes, 'jobSeconds': store.job_seconds,
                                                'assetBytes': 256*1024*1024, 'admittedJobs': 4}})
                elif re.fullmatch(r'/api/jobs/[a-f0-9-]{36}', path):
                    result = store.job(path.rsplit('/',1)[1])
                    self.reply(200 if result else 404, result or {'error':'Unknown job'})
                elif re.fullmatch(r'/media/[a-f0-9-]{36}', path):
                    self.media(path.split('/')[-1])
                elif path in ('/', '/display', '/app.js', '/turn.js', '/style.css'):
                    file = 'index.html' if path in ('/', '/display') else path[1:]
                    mime = 'text/html; charset=utf-8' if file.endswith('html') else ('text/css' if file.endswith('css') else 'text/javascript')
                    self.reply(200, (WEB / file).read_bytes(), mime)
                else:
                    self.reply(404, {'error': 'Not found'})
            except (ValueError, FileNotFoundError) as exc:
                self.reply(404, {'error': str(exc)})
            except (BrokenPipeError, ConnectionResetError):
                pass

        def media(self, item):
            # Hold cache lock through open: deletion cannot race lookup/open.
            with store.lock:
                asset = store.asset(item)
                f = (store.assets / item / asset['file']).open('rb')
            with f:
                size = asset['bytes']
                if not isinstance(size, int) or isinstance(size, bool) or size <= 0 or os.fstat(f.fileno()).st_size != size:
                    raise ValueError('Asset size mismatch')
                etag = '"' + item + '"'
                header = self.headers.get('Range')
                if self.headers.get('If-Range') not in (None,etag):
                    header = None
                try:
                    start, end, partial = byte_range(header, size)
                except ValueError:
                    self.send_response(416)
                    self.send_header('Content-Range', f'bytes */{size}')
                    self.send_header('Content-Length', '0')
                    self.end_headers()
                    return
                self.send_response(206 if partial else 200)
                self.send_header('Content-Type', asset['mime'])
                self.send_header('Accept-Ranges', 'bytes')
                self.send_header('ETag', etag)
                self.send_header('Cache-Control', 'private, max-age=3600')
                self.send_header('X-Content-Type-Options', 'nosniff')
                self.send_header('Content-Length', str(end-start+1))
                if partial:
                    self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
                self.end_headers()
                if self.command == 'HEAD':
                    return
                f.seek(start)
                remaining = end-start+1
                while remaining:
                    block = f.read(min(65536, remaining))
                    if not block:
                        break
                    self.wfile.write(block)
                    remaining -= len(block)

        def do_POST(self):
            try:
                self.guard()
                length = int(self.headers.get('Content-Length', '0'))
                path = urlsplit(self.path).path
                limit = 65536 if path == '/api/retention' else 16384
                if not 0 < length <= limit or self.headers.get('Content-Type') != 'application/json':
                    raise ValueError('Small JSON body required')
                body = json.loads(self.rfile.read(length))
                if path == '/api/resolve':
                    try: self.reply(200, resolve_source(body.get('source'), body.get('kind')))
                    except ResolveBusy as exc: self.reply(503, {'error':str(exc),'retryable':True})
                    except ResolveUnavailable as exc: self.reply(503, {'error':str(exc),'retryable':True})
                    except (ValueError, TypeError) as exc: self.reply(400, {'error':str(exc),'retryable':False})
                elif path == '/api/search':
                    try: self.reply(200, {'candidates': search_candidates(body.get('query'))})
                    except ResolveBusy as exc: self.reply(503, {'error':str(exc),'retryable':True})
                    except ResolveUnavailable as exc: self.reply(503, {'error':str(exc),'retryable':True})
                    except (ValueError, TypeError) as exc: self.reply(400, {'error':str(exc),'retryable':False})
                elif path == '/api/playlist':
                    try: self.reply(200, extract_playlist_source(body.get('source'), body.get('limit', 50)))
                    except ResolveBusy as exc: self.reply(503, {'error':str(exc),'retryable':True})
                    except ResolveUnavailable as exc: self.reply(503, {'error':str(exc),'retryable':True})
                    except (ValueError, TypeError) as exc: self.reply(400, {'error':str(exc),'retryable':False})
                elif path == '/api/retention':
                    self.reply(200, store.retention(body.get('revision'), body.get('assets')))
                elif path == '/api/prepare':
                    self.reply(202, store.submit(body.get('source'), body.get('kind')))
                elif path == '/api/claim':
                    self.reply(200, store.claim(body.get('token')))
                elif path == '/api/checkpoint':
                    self.reply(200, store.checkpoint(body.get('token'), body.get('revision'), body.get('state')))
                elif path == '/api/release':
                    store.release(body.get('token'))
                    self.reply(200, {'released': True})
                elif path == '/api/delete':
                    store.delete(body.get('id'))
                    self.reply(200, {'deleted': True})
                elif path == '/api/cleanup':
                    self.reply(200, {'bytes': store.cleanup()})
                else:
                    self.reply(404, {'error': 'Not found'})
            except Conflict as exc:
                self.reply(409, {'error': str(exc), 'retryable': True})
            except (ValueError, TypeError, KeyError) as exc:
                self.reply(400, {'error': str(exc)})
            except (BrokenPipeError, ConnectionResetError):
                pass

    class Server(ThreadingHTTPServer):
        def handle_error(self, request, client_address):
            # Report handler-thread crashes to Sentry when monitoring is on,
            # then keep the default socketserver logging behavior.
            capture_exception(sys.exc_info()[1])
            super().handle_error(request, client_address)

    server = Server(('127.0.0.1', port), Handler)
    server.daemon_threads = True
    return server


def main():
    init_monitoring()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, default=8971)
    parser.add_argument('--data', default='.local/jukebox')
    parser.add_argument('--job-seconds', type=float, default=240)
    parser.add_argument('--cache-bytes', type=int, default=os.environ.get('JUKEBOX_CACHE_BYTES', str(50 * 1024**3)))
    args = parser.parse_args()
    if args.cache_bytes < 256 * 1024**2 or args.cache_bytes > 1024**4:
        parser.error('cache bytes must be between 256 MiB and 1 TiB')
    store = Store(args.data, job_seconds=args.job_seconds, max_bytes=args.cache_bytes)
    try:
        server = make_server(store, args.port)
    except BaseException:
        store.close()
        raise
    print(f'Audio worker: http://127.0.0.1:{server.server_port}/display', flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        store.close()


if __name__ == '__main__':
    main()
