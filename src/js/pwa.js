import { $, log } from './util.js';
import { state } from './state.js';
import { APP_NAME, APP_VERSION, getAppBuild } from './settings.js';

// ---------------------------------------------------------------
// PWA（Service Worker 登録・自動アプデ・オフライン対応）
// ---------------------------------------------------------------
// ・GitHub Pages（HTTPS）や localhost で動く。file:// やテスター配布 zip では登録しない
// ・通常の開き直しでは sw.js の Network-First（cache: 'no-cache'）で最新がそのまま届く
// ・ホーム画面 PWA を裏から復帰させた時など、メモリ上の古いページのまま新しい sw.js が来たら:
//   - 動画をまだ読み込んでいなければ自動で切り替えて再読み込み（ロールや設定は localStorage に保存済み）
//   - 動画を読み込み済みなら作業を消さないよう上部に更新バナーを出す

const CHECK_INTERVAL_MS = 30 * 1000;

let registration = null;
let waitingWorker = null;
let shouldReload = false;
let reloading = false;
let lastCheckAt = 0;

function normalizeVer(v) {
  return String(v || '').trim().replace(/\s+/g, '-');
}

function setStatus(text) {
  const el = $('pwaStatus');
  if (el) el.textContent = text;
}

function showUpdateBanner(show) {
  const el = $('updateBanner');
  if (el) el.hidden = !show;
}

function askWorker(worker, msg, timeoutMs = 1500) {
  return new Promise((resolve) => {
    if (!worker) return resolve(null);
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    try {
      const ch = new MessageChannel();
      ch.port1.onmessage = (e) => {
        clearTimeout(timer);
        done(e.data || null);
      };
      worker.postMessage(msg, [ch.port2]);
    } catch (_) {
      clearTimeout(timer);
      done(null);
    }
  });
}

function applyUpdate(worker, reload) {
  if (!worker) return;
  shouldReload = reload;
  try {
    worker.postMessage({ type: 'SKIP_WAITING' });
  } catch (_) {
    if (reload && !reloading) {
      reloading = true;
      location.reload();
    }
  }
}

async function handleWaitingWorker(worker, { fromUser = false } = {}) {
  if (!worker) return;
  waitingWorker = worker;

  const currentBuild = getAppBuild();
  const res = await askWorker(worker, { type: 'GET_VERSION' });
  const nextVer = res?.version || '';

  // 初回ロード時に Network-First ですでに最新版を読んでいる場合は、リロードせず裏で切り替えるだけ
  if (!fromUser && nextVer && nextVer !== 'dev' && normalizeVer(nextVer) === normalizeVer(currentBuild)) {
    log(`Service Worker を裏で更新（${nextVer}）`);
    applyUpdate(worker, false);
    setStatus('自動更新: 有効（最新・オフライン対応）');
    return;
  }

  // 動画を読み込み済みなら作業を消さないようにバナーで案内する
  if (state.videoReady && !fromUser) {
    log(`新しいバージョンがあります${nextVer ? `（${nextVer}）` : ''}。作業後に更新してください`);
    setStatus(`新しいバージョンがあります${nextVer ? `（${nextVer}）` : ''}`);
    showUpdateBanner(true);
    return;
  }

  // 動画未読み込み、またはユーザーが明示的に更新を押した場合はそのまま切り替えて再読み込み
  log(`新しいバージョン${nextVer ? `（${nextVer}）` : ''}を適用して再読み込みします`);
  setStatus('新しいバージョンを適用中…');
  applyUpdate(worker, true);
}

function watchInstalling(worker, opts) {
  if (!worker) return;
  worker.addEventListener('statechange', () => {
    if (worker.state === 'installed' && navigator.serviceWorker.controller) {
      handleWaitingWorker(worker, opts);
    }
  });
}

function logEnvOnce() {
  // テスター zip（build_tester.py）は起動スクリプト側で端末情報を出すので重複させない
  if (typeof window !== 'undefined' && window.MIDITOMP4_BUILD) return;
  const build = getAppBuild();
  const standalone = window.matchMedia?.('(display-mode: standalone)')?.matches || navigator.standalone === true;
  const has = (k) => (typeof window[k] !== 'undefined' ? 'あり' : 'なし');
  log(`${APP_NAME} v${APP_VERSION} ${build}（${standalone ? 'PWA' : 'ブラウザ'} / ${location.protocol}）`);
  log(`VideoDecoder ${has('VideoDecoder')} / VideoEncoder ${has('VideoEncoder')} / AudioEncoder ${has('AudioEncoder')} / WebGL2 ${document.createElement('canvas').getContext('webgl2') ? 'あり' : 'なし'}`);
}

async function checkForUpdate(fromUser = false) {
  if (!registration) return;
  const now = Date.now();
  if (!fromUser && now - lastCheckAt < CHECK_INTERVAL_MS) return;
  lastCheckAt = now;

  if (fromUser) setStatus('更新を確認中…');
  try {
    await registration.update();
    if (registration.waiting) {
      await handleWaitingWorker(registration.waiting, { fromUser });
      return;
    }
    if (registration.installing) {
      watchInstalling(registration.installing, { fromUser });
      return;
    }
    if (fromUser) {
      setStatus('最新の状態です（オフライン対応）');
      log('更新確認: 最新です');
    }
  } catch (e) {
    if (fromUser) {
      setStatus('更新を確認できませんでした（オフラインの可能性があります）');
      log(`更新確認失敗: ${e?.message || e}`);
    }
  }
}

async function clearCacheAndReload() {
  setStatus('キャッシュを消して再読み込み中…');
  try {
    const active = registration?.active || navigator.serviceWorker?.controller;
    if (active) {
      await askWorker(active, { type: 'CLEAR_APP_CACHE' }, 1500);
    }
    if (registration) {
      await registration.update().catch(() => {});
      if (registration.waiting) {
        applyUpdate(registration.waiting, true);
        return;
      }
    }
  } catch (_) {
    // 失敗しても通常の再読み込みへ進む
  }
  location.reload();
}

export function initPWA() {
  logEnvOnce();

  const pwaRow = $('pwaRow');
  const isTesterZip = typeof window !== 'undefined' && typeof window.MIDITOMP4_BUILD !== 'undefined';
  const canUseSW = !isTesterZip
    && 'serviceWorker' in navigator
    && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1');

  if (!canUseSW) {
    if (pwaRow) pwaRow.hidden = true;
    return;
  }

  if (pwaRow) pwaRow.hidden = false;
  setStatus('自動更新: 有効（オフライン対応）');

  $('updateNowBtn')?.addEventListener('click', () => {
    if (waitingWorker) {
      showUpdateBanner(false);
      applyUpdate(waitingWorker, true);
    } else {
      location.reload();
    }
  });

  $('updateDismissBtn')?.addEventListener('click', () => {
    showUpdateBanner(false);
  });

  $('checkUpdateBtn')?.addEventListener('click', () => {
    checkForUpdate(true);
  });

  $('reloadCacheBtn')?.addEventListener('click', () => {
    clearCacheAndReload();
  });

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (shouldReload && !reloading) {
      reloading = true;
      location.reload();
    }
  });

  navigator.serviceWorker.register('./sw.js', { scope: './', updateViaCache: 'none' })
    .then((reg) => {
      registration = reg;
      lastCheckAt = Date.now();

      if (reg.waiting && navigator.serviceWorker.controller) {
        handleWaitingWorker(reg.waiting);
      }

      reg.addEventListener('updatefound', () => {
        watchInstalling(reg.installing, { fromUser: false });
      });

      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          checkForUpdate(false);
        }
      });

      window.addEventListener('online', () => {
        checkForUpdate(false);
      });
    })
    .catch((err) => {
      setStatus('自動更新: 登録できませんでした');
      log(`Service Worker 登録失敗: ${err?.message || err}`);
    });
}
