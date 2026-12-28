import { $, isIOS, log, setIosUnlocked } from './util.js';

// ---------------------------------------------------------------
// 設定（タブ列の右上の歯車）とアプリ名・バージョンの表示
// ---------------------------------------------------------------
export const APP_NAME = 'miditomp4';
export const APP_VERSION = '0.0.0';

const SETTINGS_KEY = 'miditomp4.settings.v1';
const VALID_ENCODER_MODES = ['auto', 'webcodecs', 'recorder'];
// iosUnlock: iOS の制限を外す（util.js も起動時に同じキーを読む）
// encoderMode: 'auto'（自動） / 'webcodecs'（高速・AudioEncoder非対応時は音声なし） / 'recorder'（MediaRecorder）
const DEFAULTS = { showOpenTab: false, iosUnlock: false, encoderMode: 'auto' };

function load() {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') };
  } catch (_) {
    return { ...DEFAULTS };
  }
}

const settings = load();

function save() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch (_) {
    // 保存できない環境では毎回既定値
  }
}

export function getEncoderMode() {
  return VALID_ENCODER_MODES.includes(settings.encoderMode) ? settings.encoderMode : 'auto';
}

function apply() {
  // エンコード方式
  const encEl = $('encoderMode');
  if (encEl) encEl.value = getEncoderMode();
  // 「別タブで開く」ボタン（既定: 隠す）
  $('openBtn').hidden = !settings.showOpenTab;
  $('showOpenTab').checked = settings.showOpenTab;
  // iOS の制限の解除（iOS のときだけ項目を出す）
  $('iosUnlockRow').hidden = !isIOS;
  $('iosUnlock').checked = settings.iosUnlock;
  setIosUnlocked(isIOS && settings.iosUnlock);
}

// テスト版（tools/build_tester.py）は window.MIDITOMP4_BUILD、
// GitHub Pages（tools/build_pages.py）は <meta name="app-build"> にビルド番号を入れる
export function getAppBuild() {
  if (typeof window !== 'undefined' && window.MIDITOMP4_BUILD) return window.MIDITOMP4_BUILD;
  const meta = typeof document !== 'undefined' && document.querySelector('meta[name="app-build"]');
  return (meta && meta.content && meta.content.trim()) || 'dev';
}

const build = getAppBuild();
$('appVersion').textContent = `${APP_NAME}\nv${APP_VERSION}`;
$('settingsVersion').textContent = `${APP_NAME} v${APP_VERSION}（ビルド: ${build}）`;

$('encoderMode')?.addEventListener('change', (e) => {
  const v = e.target.value;
  settings.encoderMode = VALID_ENCODER_MODES.includes(v) ? v : 'auto';
  save();
  apply();
  log(`エンコード方式を変更: ${settings.encoderMode}`);
});

$('showOpenTab').addEventListener('change', (e) => {
  settings.showOpenTab = e.target.checked;
  save();
  apply();
});

$('iosUnlock').addEventListener('change', (e) => {
  settings.iosUnlock = e.target.checked;
  save();
  apply();
  log(settings.iosUnlock ? 'iOS の制限を解除しました（試験的）' : 'iOS の制限に戻しました');
});

apply();
