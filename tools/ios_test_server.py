#!/usr/bin/env python3
"""
iOS 実機向け ローカル HTTPS テスト配信ラッパー（GitHub push 不要・標準ライブラリのみ）

使い方:
  python3 tools/ios_test_server.py                     # src/ を配信 + HTTPSトンネル起動 (localhost.run -> pinggy)
  python3 tools/ios_test_server.py --provider pinggy   # pinggy.io を優先（60分・高速）
  python3 tools/ios_test_server.py --dir ../OpticalTEST # 別ディレクトリ（OpticalTEST等）を配信
  python3 tools/ios_test_server.py --with-sw           # Service Worker を無効化せずそのまま配信
  python3 tools/ios_test_server.py --local-only        # トンネルを張らずローカル HTTP のみ起動

特徴:
  - Termux / Linux の ssh だけで一時 HTTPS URL を発行（iOS Safari の WebGPU / Cache API / WebCodecs が動作）
  - 全レスポンスに Cache-Control: no-store を付与し、既定で sw.js をキャッシュ無効化版に差し替えるため
    iOS Safari で古いキャッシュが残らず、リロードだけで即座に修正を反映できる
"""

import argparse
import functools
import http.server
import mimetypes
import os
import re
import signal
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DIR = ROOT / 'src'

# 既定のテストモード時に sw.js の代わりに返すキャッシュ解除用ワーカー
NO_SW_JS = """\
// ios_test_server.py: テスト中は Service Worker キャッシュを無効化します（--with-sw で本来の sw.js を使用）
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith('miditomp4-app-')).map((k) => caches.delete(k)));
    await self.registration.unregister();
    const clients = await self.clients.matchAll({ type: 'window' });
    clients.forEach((c) => c.navigate(c.url));
  })());
});
""".encode('utf-8')

ANSI_RE = re.compile(r'\x1b\[[0-9;?]*[ -/]*[@-~]')
LHR_URL_RE = re.compile(r'https://[a-zA-Z0-9._-]+\.(?:lhr\.life|localhost\.run)')
PINGGY_URL_RE = re.compile(r'https://[a-zA-Z0-9._-]+\.(?:pinggy\.net|pinggy-free\.link|pinggy\.link|a\.free\.pinggy\.link)')


def strip_ansi(s: str) -> str:
    return ANSI_RE.sub('', s)


def pick_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def get_lan_ip() -> str:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(('8.8.8.8', 80))
            return s.getsockname()[0]
    except Exception:
        return '127.0.0.1'


class NoCacheHandler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        '.js': 'application/javascript; charset=utf-8',
        '.mjs': 'application/javascript; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.html': 'text/html; charset=utf-8',
        '.json': 'application/json; charset=utf-8',
        '.webmanifest': 'application/manifest+json; charset=utf-8',
        '.wasm': 'application/wasm',
        '.svg': 'image/svg+xml',
        '.onnx': 'application/octet-stream',
    }

    def __init__(self, *args, disable_sw: bool = True, **kwargs):
        self.disable_sw = disable_sw
        super().__init__(*args, **kwargs)

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
        self.send_header('Pragma', 'no-cache')
        self.send_header('Expires', '0')
        super().end_headers()

    def do_GET(self):
        clean_path = self.path.split('?', 1)[0]
        if clean_path == '/__ping':
            body = b'ok'
            self.send_response(200)
            self.send_header('Content-Type', 'text/plain; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        if self.disable_sw and clean_path == '/sw.js':
            self.send_response(200)
            self.send_header('Content-Type', 'application/javascript; charset=utf-8')
            self.send_header('Content-Length', str(len(NO_SW_JS)))
            self.end_headers()
            self.wfile.write(NO_SW_JS)
            return

        super().do_GET()

    def log_message(self, fmt, *args):
        # 静音すぎず見やすい1行アクセスログ
        ts = time.strftime('%H:%M:%S')
        msg = fmt % args
        if any(ext in msg for ext in ('GET / ', 'miditomp4.html', 'rife.js', 'sw.js', ' 404 ', ' 500 ')):
            print(f'[{ts}] HTTP {msg}', flush=True)


def start_http_server(directory: Path, port: int, disable_sw: bool):
    handler = functools.partial(NoCacheHandler, directory=str(directory), disable_sw=disable_sw)
    server = http.server.ThreadingHTTPServer(('0.0.0.0', port), handler)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server


def build_ssh_cmd(provider: str, port: int) -> list[str]:
    base = [
        'ssh',
        '-T',
        '-o', 'BatchMode=yes',
        '-o', 'StrictHostKeyChecking=no',
        '-o', 'UserKnownHostsFile=/dev/null',
        '-o', 'ServerAliveInterval=25',
        '-o', 'ServerAliveCountMax=3',
        '-o', 'ConnectTimeout=10',
        '-o', 'ExitOnForwardFailure=yes',
    ]
    if provider == 'pinggy':
        return base + ['-p', '443', f'-R0:127.0.0.1:{port}', 'a.pinggy.io']
    return base + ['-R', f'80:127.0.0.1:{port}', 'nokey@localhost.run']


def extract_tunnel_url(provider: str, raw_line: str) -> str | None:
    line = strip_ansi(raw_line)
    if provider == 'pinggy':
        m = PINGGY_URL_RE.search(line)
        return m.group(0) if m else None
    m = LHR_URL_RE.search(line)
    if m:
        url = m.group(0)
        if 'admin.localhost.run' not in url and url != 'https://localhost.run':
            return url
    return None


def print_banner(url: str, serve_dir: Path, port: int, provider: str, disable_sw: bool):
    has_miditomp4 = (serve_dir / 'miditomp4.html').exists()
    app_url = f'{url}/miditomp4.html' if has_miditomp4 else f'{url}/'
    print('\n' + '=' * 64, flush=True)
    print(f' iOS HTTPS テスト環境が起動しました ({provider})', flush=True)
    print('=' * 64, flush=True)
    print(f' 配信ディレクトリ : {serve_dir}', flush=True)
    print(f' iOS Safari URL   : {app_url}', flush=True)
    if has_miditomp4:
        print(f' ルート URL       : {url}/', flush=True)
    print(f' ローカル URL     : http://127.0.0.1:{port}/  (LAN: http://{get_lan_ip()}:{port}/)', flush=True)
    print(f' キャッシュ対策   : no-store + {"sw.js 無効化中" if disable_sw else "本来の sw.js を配信"}', flush=True)
    print('-' * 64, flush=True)
    print(' 終了するには Ctrl+C を押してください（サーバーとトンネルを同時終了）', flush=True)
    print('=' * 64 + '\n', flush=True)


def run_tunnel(provider: str, serve_dir: Path, port: int, disable_sw: bool, stop_event: threading.Event) -> bool:
    cmd = build_ssh_cmd(provider, port)
    print(f'[*] HTTPS トンネル接続中 ({provider})...', flush=True)
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        stdin=subprocess.DEVNULL,
        text=True,
        bufsize=1,
    )

    found_url = None
    printing_qr = False
    qr_lines = 0
    started_at = time.monotonic()

    def killer():
        stop_event.wait()
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()

    t_kill = threading.Thread(target=killer, daemon=True)
    t_kill.start()

    try:
        assert proc.stdout is not None
        for raw_line in proc.stdout:
            if stop_event.is_set():
                break
            clean = strip_ansi(raw_line).strip()

            if not found_url:
                url = extract_tunnel_url(provider, raw_line)
                if url:
                    found_url = url
                    print_banner(url, serve_dir, port, provider, disable_sw)
                    continue
                # 15秒以内に URL が出なければ次プロバイダへ切替できるよう打ち切り
                if time.monotonic() - started_at > 15:
                    print(f'[!] {provider} から HTTPS URL を取得できませんでした（タイムアウト）', flush=True)
                    proc.terminate()
                    return False

            # localhost.run が出す ANSI QR コードはそのまま端末に表示する
            if provider == 'localhost.run':
                if 'Open your tunnel address on your mobile with this QR' in clean:
                    printing_qr = True
                    qr_lines = 0
                    print('--- モバイル読み取り用 QR ---', flush=True)
                    continue
                if printing_qr:
                    if '\x1b[' in raw_line or (clean == '' and qr_lines < 35):
                        sys.stdout.write(raw_line)
                        sys.stdout.flush()
                        qr_lines += 1
                    else:
                        printing_qr = False
                        print('-----------------------------\n', flush=True)

            if 'Your tunnel will expire' in clean:
                print(f'[{provider}] {clean}', flush=True)
    finally:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                proc.kill()

    return found_url is not None


def main():
    parser = argparse.ArgumentParser(description='iOS 実機向け ローカル HTTPS テスト配信ラッパー')
    parser.add_argument('--dir', default=str(DEFAULT_DIR), help='配信するディレクトリ（既定: src/）')
    parser.add_argument('--port', type=int, default=0, help='ローカル待受ポート（0 で自動選択）')
    parser.add_argument(
        '--provider',
        choices=['auto', 'localhost.run', 'pinggy'],
        default='auto',
        help='HTTPS トンネル先（既定: auto = localhost.run -> pinggy）',
    )
    parser.add_argument('--with-sw', action='store_true', help='本来の sw.js をそのまま配信する（PWA挙動確認用）')
    parser.add_argument('--local-only', action='store_true', help='HTTPS トンネルを使わずローカル HTTP のみ起動')
    args = parser.parse_args()

    serve_dir = Path(args.dir).expanduser().resolve()
    if not serve_dir.is_dir():
        sys.exit(f'エラー: 配信ディレクトリが見つかりません: {serve_dir}')

    port = args.port or pick_free_port()
    disable_sw = not args.with_sw
    server = start_http_server(serve_dir, port, disable_sw=disable_sw)
    stop_event = threading.Event()

    def on_signal(_signum, _frame):
        if not stop_event.is_set():
            print('\n[*] 終了処理中...', flush=True)
            stop_event.set()

    signal.signal(signal.SIGINT, on_signal)
    signal.signal(signal.SIGTERM, on_signal)

    try:
        if args.local_only:
            print(f'[*] ローカル HTTP のみ起動: http://127.0.0.1:{port}/  (LAN: http://{get_lan_ip()}:{port}/)')
            print(f'[*] 配信ディレクトリ: {serve_dir}')
            while not stop_event.is_set():
                time.sleep(0.3)
            return

        providers = ['localhost.run', 'pinggy'] if args.provider == 'auto' else [args.provider]
        for idx, prov in enumerate(providers):
            if stop_event.is_set():
                break
            ok = run_tunnel(prov, serve_dir, port, disable_sw, stop_event)
            if ok or stop_event.is_set():
                break
            if idx + 1 < len(providers):
                print(f'[*] 別のトンネル先 ({providers[idx + 1]}) に切り替えます...', flush=True)
        else:
            if not stop_event.is_set():
                sys.exit('エラー: HTTPS トンネルを確立できませんでした（ネット接続または ssh を確認してください）')
    finally:
        server.shutdown()
        server.server_close()
        print('[*] 停止しました。', flush=True)


if __name__ == '__main__':
    main()
