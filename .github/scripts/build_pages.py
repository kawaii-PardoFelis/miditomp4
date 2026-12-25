#!/usr/bin/env python3
# GitHub Pages 配信用の静的サイトを作る（標準ライブラリのみ）
#
#   python3 .github/scripts/build_pages.py --out _site
#
# ・src/ 配下の配信ファイルだけを出力先へコピーする
# ・miditomp4.html の <meta name="app-build"> にビルド番号（日時＋コミット）を埋め込む
# ・sw.js の SW_VERSION と PRECACHE_FILES（js/*.js・icons/* の一覧）を自動で書き換える
#   → git push するたびに sw.js の中身が変わり、テスター側で自動アプデが走る

import argparse
import datetime
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent.parent
SRC = ROOT / 'src'
STATIC_FILES = [
    'index.html',
    'miditomp4.html',
    'style.css',
    'manifest.webmanifest',
    'sw.js',
    '.nojekyll',
]

META_BUILD_RE = re.compile(r'<meta\s+name="app-build"\s+content="[^"]*"\s*/?>')
SW_VERSION_RE = re.compile(r"const SW_VERSION = '[^']*';")
PRECACHE_RE = re.compile(r'const PRECACHE_FILES = \[[\s\S]*?\];')


def git(*args):
    try:
        return subprocess.run(
            ['git', *args], cwd=ROOT, capture_output=True, text=True, check=True
        ).stdout.strip()
    except Exception:
        return ''


def build_pages(out_dir: Path):
    commit = git('rev-parse', '--short', 'HEAD') or 'nogit'
    stamp = datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=9))).strftime('%Y%m%d-%H%M')
    build_label = f'{stamp} {commit}'
    sw_version = f'{stamp}-{commit}'

    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / 'js').mkdir(parents=True, exist_ok=True)
    (out_dir / 'icons').mkdir(parents=True, exist_ok=True)

    for name in STATIC_FILES:
        src = SRC / name
        if not src.exists():
            sys.exit(f'エラー: src/{name} が見つかりません')
        shutil.copy2(src, out_dir / name)

    js_files = sorted(p.name for p in (SRC / 'js').glob('*.js'))
    for name in js_files:
        shutil.copy2(SRC / 'js' / name, out_dir / 'js' / name)

    icon_files = sorted(p.name for p in (SRC / 'icons').iterdir() if p.is_file())
    for name in icon_files:
        shutil.copy2(SRC / 'icons' / name, out_dir / 'icons' / name)

    # miditomp4.html にビルド番号を埋め込む
    html_path = out_dir / 'miditomp4.html'
    html = html_path.read_text(encoding='utf-8')
    if not META_BUILD_RE.search(html):
        sys.exit('エラー: miditomp4.html に <meta name="app-build"> が見つかりません')
    html = META_BUILD_RE.sub(f'<meta name="app-build" content="{build_label}" />', html, count=1)
    html_path.write_text(html, encoding='utf-8')

    # sw.js の SW_VERSION と PRECACHE_FILES を自動更新する
    sw_path = out_dir / 'sw.js'
    sw = sw_path.read_text(encoding='utf-8')
    if not SW_VERSION_RE.search(sw) or not PRECACHE_RE.search(sw):
        sys.exit('エラー: sw.js の SW_VERSION または PRECACHE_FILES が見つかりません')

    precache = [
        './',
        './index.html',
        './miditomp4.html',
        './style.css',
        './manifest.webmanifest',
        *[f'./icons/{name}' for name in icon_files],
        *[f'./js/{name}' for name in js_files],
    ]
    precache_lines = ',\n'.join(f'  {json.dumps(p)}' for p in precache)
    precache_block = f'const PRECACHE_FILES = [\n{precache_lines},\n];'

    sw = SW_VERSION_RE.sub(f"const SW_VERSION = '{sw_version}';", sw, count=1)
    sw = PRECACHE_RE.sub(lambda _: precache_block, sw, count=1)
    sw_path.write_text(sw, encoding='utf-8')

    print(f'GitHub Pages 用ビルド完了: {out_dir}')
    print(f'ビルド: {build_label} / SW_VERSION: {sw_version} / 先読みファイル: {len(precache)}件')


def main():
    ap = argparse.ArgumentParser(description='GitHub Pages 配信用の静的サイトを作る')
    ap.add_argument('--out', default=str(ROOT / '_site'), help='出力先ディレクトリ（既定: _site）')
    args = ap.parse_args()
    build_pages(Path(args.out))


if __name__ == '__main__':
    main()
