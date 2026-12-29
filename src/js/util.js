import { state } from './state.js';

export const $ = (id) => document.getElementById(id);
export const logEl = $('log');
export const progressEl = $('progress');
export const sourceVideo = $('sourceVideo');

export const MAX_IOS_FRAMES = 120;
// 抽出fpsを指定したときの、チョップ1つあたりのフレーム数の上限（メモリ対策の安全弁）
export const MAX_FIXED_FPS_FRAMES = 1800;
// iOS以外で抽出fpsが「自動」のときの画像メモリの目安（MB）。上限枚数はこれと出力解像度から決める
export const AUTO_FRAME_MEMORY_MB = 1024;
// iOS で保持する画像メモリの目安の上限（MB）。超える解像度×枚数は枚数を減らす（iPad 9 で約348MBの抽出が画像メモリ不足で失敗したため）
export const IOS_FRAME_MEMORY_MB = 300;
export const LOOP_TRIM_MARGIN_SECONDS = 1.5;

export function log(msg) {
  const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
  logEl.textContent += line + '\n';
  logEl.scrollTop = logEl.scrollHeight;
  console.log(msg);
}

export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------
// Canvas helpers
// ---------------------------------------------------------------
export function get2DContext(canvas, label) {
  const ctx = canvas.getContext('2d');

  if (!ctx) {
    throw new Error(`${label}の描画コンテキストを取得できませんでした。メモリ不足か解像度が高すぎます。出力解像度を下げてください。`);
  }

  return ctx;
}

export let workCanvas = null;
export let workCtx = null;

export function ensureWorkCanvas(width, height) {
  if (!workCanvas) {
    workCanvas = document.createElement('canvas');
  }

  if (workCanvas.width !== width) workCanvas.width = width;
  if (workCanvas.height !== height) workCanvas.height = height;

  if (!workCtx) {
    workCtx = get2DContext(workCanvas, '作業用キャンバス');
  }

  return workCtx;
}

export function makeCanvas(width, height) {
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  return c;
}

export function computeTargetSize(srcW, srcH, mode = 'auto') {
  const roundEven = (v) => Math.max(2, Math.round(v / 2) * 2);

  if (!Number.isFinite(srcW) || !Number.isFinite(srcH) || srcW <= 0 || srcH <= 0) {
    return { w: 2, h: 2 };
  }

  if (mode === 'original') {
    return {
      w: roundEven(srcW),
      h: roundEven(srcH)
    };
  }

  let maxLong;

  if (mode === '2160') maxLong = 2160;
  else if (mode === '1920') maxLong = 1920;
  else if (mode === '1280') maxLong = 1280;
  else if (mode === '720') maxLong = 720;
  else {
    const long = Math.max(srcW, srcH);
    maxLong = long > 1920 ? 1920 : long;
  }

  const long = Math.max(srcW, srcH);
  const scale = long > maxLong ? maxLong / long : 1;

  return {
    w: roundEven(srcW * scale),
    h: roundEven(srcH * scale)
  };
}

// 抽出したフレーム（ImageBitmap / キャンバス）のメモリをすぐ返す（GCを待つとiOSで足りなくなる）。
// 同じ画像が何度も入っていてもよい。配列は空にする
export function releaseFrames(frames) {
  if (!frames) return;

  for (const f of new Set(frames)) {
    try {
      if (typeof f?.close === 'function') {
        f.close();
      } else if (f && typeof f.getContext === 'function') {
        f.width = 0;
        f.height = 0;
      }
    } catch (_) {
      // noop
    }
  }

  frames.length = 0;
}

export async function snapshotVideo(video, width, height) {
  const w = state.outputTarget?.w || width;
  const h = state.outputTarget?.h || height;

  const ctx = ensureWorkCanvas(w, h);

  ctx.clearRect(0, 0, w, h);
  ctx.drawImage(video, 0, 0, w, h);

  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(workCanvas);
    } catch (e) {
      log(`createImageBitmap失敗: ${e?.message || e}`);
    }
  }

  const c = makeCanvas(w, h);
  const cctx = get2DContext(c, 'フレーム保存用キャンバス');
  cctx.drawImage(workCanvas, 0, 0);

  return c;
}

// ---------------------------------------------------------------
// Environment detection: iOS
// ---------------------------------------------------------------
export const ua = navigator.userAgent.toLowerCase();
export const isIOS = /iphone|ipad|ipod/.test(ua) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

// iOS の制限（フロー補間・HD slow を隠す、解像度「自動」を720pに、抽出の自動上限を120枚に）。
// 設定の「iOS で隠している項目を表示（試験的）」で外せる（settings.js が setIosUnlocked を呼ぶ）
let iosUnlocked = false;
try {
  iosUnlocked = !!JSON.parse(localStorage.getItem('miditomp4.settings.v1') || '{}').iosUnlock;
} catch (_) {
  // 読めなければ制限あり
}

export function iosLimited() {
  return isIOS && !iosUnlocked;
}

// AI補間（RIFE）が使えるか: iOS 以外、WebGPU 対応の iOS/iPadOS、または試験的解除オン
export function canUseRife() {
  return !iosLimited() || (typeof navigator !== 'undefined' && !!navigator.gpu);
}

export function setIosUnlocked(on) {
  if (iosUnlocked === !!on) return;
  iosUnlocked = !!on;
  document.dispatchEvent(new CustomEvent('ioslimitchange'));
}

log(`起動しました。iOS=${isIOS}, UA=${navigator.userAgent}${isIOS && iosUnlocked ? '（iOS の制限を解除中・試験的）' : ''}`);
