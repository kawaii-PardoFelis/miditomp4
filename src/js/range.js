import { $, sourceVideo } from './util.js';
import { state } from './state.js';
import { closeMenu } from './modes.js';
import { getActiveTab } from './tabs.js';

// ---------------------------------------------------------------
// 使用範囲（開始〜終了）
// ---------------------------------------------------------------
export const rangePreview = $('rangePreview');
const startSlider = $('clipStartSlider');
const endSlider = $('clipEndSlider');
const rangeFill = $('rangeFill');
const scrubSlider = $('scrubSlider');

const MIN_GAP = 0.05;

let rangeStopAt = null;

// チョップ = 素材から切り出した区間。スライダーと数値入力は「選択中のチョップ」を編集する
// fit: true なら「範囲全体を使う」（ノートごとに速さを変えて、次のノートまでに範囲全体を収める）
// name: 画面に出す名前（insert vid の一覧など）。最初は動画のファイル名で、CHOPタブの「名前」で変えられる
const chops = [{ start: 0, end: 0, fit: false, name: '' }];
let activeChop = 0;
let baseName = 'vid';

// 動画（チョップ）ごとの色。ピアノロールでその動画を入れたノートもこの色になる
export const VID_COLORS = ['#e8705f', '#4fa8e8', '#e8c050', '#62c878', '#b07ae8', '#e8954a', '#45c8b8', '#e870b0'];

export function vidColor(k) {
  return VID_COLORS[((k % VID_COLORS.length) + VID_COLORS.length) % VID_COLORS.length];
}

export function chopName(k) {
  return chops[k]?.name || `vid${k + 1}`;
}

export function getChopNames() {
  return chops.map((_, k) => chopName(k));
}

export function videoFullDuration() {
  const d = sourceVideo.duration;
  if (Number.isFinite(d) && d > 0) return d;
  // video 要素が読めていないときは mp4box で取った長さ
  const m = state.videoMeta?.duration;
  return Number.isFinite(m) && m > 0 ? m : 0;
}

// 範囲を検証して返す。full=trueなら範囲指定なし（全体）
function normalizeRange(start, end) {
  const total = videoFullDuration();

  if (!Number.isFinite(start) || start < 0) start = 0;
  if (!Number.isFinite(end) || end <= 0) end = total;

  if (total > 0) {
    start = Math.min(start, Math.max(0, total - MIN_GAP));
    end = Math.min(end, total);
  }

  if (end - start < MIN_GAP) end = total > 0 ? Math.min(total, start + MIN_GAP) : start + MIN_GAP;

  const full = start < 0.01 && (total <= 0 || end >= total - 0.01);

  return { start, end, duration: end - start, full };
}

// 選択中のチョップ（数値入力の値）
export function getClipRange() {
  return normalizeRange(Number($('clipStart').value), Number($('clipEnd').value));
}

// 生成用: 全チョップを検証して返す
export function getChops() {
  commitActiveChop();
  return chops.map(c => ({ ...normalizeRange(c.start, c.end), fit: !!c.fit }));
}

export function getChopCount() {
  return chops.length;
}

function commitActiveChop() {
  const r = getClipRange();
  chops[activeChop] = { start: r.start, end: r.end, fit: $('chopUse')?.value === 'fit', name: chops[activeChop]?.name || '' };
}

export function updateRangeInfo() {
  commitActiveChop();
  renderChopList();

  const r = getClipRange();
  const total = videoFullDuration();
  const prefix = chops.length > 1 ? `チョップ${activeChop + 1}: ` : '';

  const use = chops[activeChop].fit
    ? '。ノートごとに速さを変えて、次のノートまでに範囲全体を収めます'
    : '';

  $('rangeInfo').textContent = prefix + (r.full
    ? `動画全体（${total.toFixed(2)}s）を使います`
    : `${r.start.toFixed(2)}s 〜 ${r.end.toFixed(2)}s（${r.duration.toFixed(2)}s / 全体${total.toFixed(2)}s）を使います`) + use;
}

// ---- 動画（チョップ）の一覧: 上の選択ボタンと、タップで出る縦の一覧 ----
function renderChopList() {
  const list = $('vidList');
  list.textContent = '';

  chops.forEach((c, k) => {
    const r = normalizeRange(c.start, c.end);
    const b = document.createElement('button');
    b.type = 'button';
    b.className = k === activeChop ? 'active' : '';
    b.innerHTML = `<span class="vid-dot" style="background:${vidColor(k)}"></span><b></b><small>${r.start.toFixed(2)}–${r.end.toFixed(2)}s${c.fit ? '・全体' : ''}</small>`;
    b.querySelector('b').textContent = chopName(k);
    b.addEventListener('click', () => {
      selectChop(k);
      closeMenu();
    });
    list.appendChild(b);
  });

  for (const [dot, name] of [['vidSelectDot', 'vidSelectName'], ['videoRangeDot', 'videoRangeName']]) {
    $(dot).style.background = vidColor(activeChop);
    $(name).textContent = chopName(activeChop);
  }
  if (document.activeElement !== $('chopName')) $('chopName').value = chopName(activeChop);

  $('deleteChop').disabled = chops.length <= 1;
  $('chopModeRow').hidden = chops.length <= 1;
}

function selectChop(k) {
  if (k === activeChop && chops.length > 1) {
    previewSeek(getClipRange().start);
    return;
  }

  commitActiveChop();
  activeChop = Math.min(chops.length - 1, Math.max(0, k));

  const c = chops[activeChop];
  $('clipStart').value = c.start.toFixed(2);
  $('clipEnd').value = c.end.toFixed(2);
  $('chopUse').value = c.fit ? 'fit' : 'flow';

  updateRangeInfo();
  syncSliders();

  if (!rangePreview.paused) rangePreview.pause();
  previewSeek(c.start);
}

// removed: 消したチョップの番号（ピアノロールが割り当てを詰める）
function notifyChopsChanged(removed = -1) {
  document.dispatchEvent(new CustomEvent('chopschange', { detail: { count: chops.length, removed } }));
}

function addChop() {
  commitActiveChop();

  const total = videoFullDuration();
  const cur = getClipRange();

  // 今のプレビュー位置から、選択中のチョップと同じ長さで切り出す
  let start = rangePreview.currentTime || 0;
  if (total > 0 && start >= total - MIN_GAP) start = 0;

  const len = cur.full ? Math.min(1, total || 1) : cur.duration;
  const end = total > 0 ? Math.min(total, start + len) : start + len;

  // 使い方は選択中のチョップと同じにする
  chops.push({ start, end, fit: $('chopUse').value === 'fit', name: `${baseName}_${chops.length + 1}` });
  selectChop(chops.length - 1);
  notifyChopsChanged();
}

function deleteChop() {
  if (chops.length <= 1) return;

  const removed = activeChop;
  chops.splice(activeChop, 1);
  activeChop = Math.min(activeChop, chops.length - 1);

  const c = chops[activeChop];
  $('clipStart').value = c.start.toFixed(2);
  $('clipEnd').value = c.end.toFixed(2);
  $('chopUse').value = c.fit ? 'fit' : 'flow';

  updateRangeInfo();
  syncSliders();
  notifyChopsChanged(removed);
}

$('addChop').addEventListener('click', () => {
  addChop();
  closeMenu();
});
$('deleteChop').addEventListener('click', () => deleteChop());

// ---- スライダー表示 ----
// 表示範囲（ズーム）。スクラブ・クロップの両方のバーがこの範囲を端から端に出す
let viewStart = 0;
let viewEnd = 0;
const MIN_VIEW = 0.2;

function fullMax() {
  const total = videoFullDuration();
  // step(0.01)で届く値にしておく
  return total > 0 ? Math.floor(total * 100) / 100 : 1;
}

function clampView() {
  const max = fullMax();
  let len = viewEnd - viewStart;
  if (!(len > 0) || len > max) len = max;
  len = Math.max(Math.min(MIN_VIEW, max), len);
  viewStart = Math.min(Math.max(0, viewStart), max - len);
  viewEnd = viewStart + len;
  viewStart = Math.round(viewStart * 100) / 100;
  viewEnd = Math.min(max, Math.round(viewEnd * 100) / 100);
}

// バー上の位置（0〜100%）
function pct(t) {
  return ((Math.min(viewEnd, Math.max(viewStart, t)) - viewStart) / Math.max(0.01, viewEnd - viewStart)) * 100;
}

function updateFill() {
  const r = getClipRange();
  const a = pct(r.start);
  const b = pct(r.end);

  rangeFill.style.left = `${a}%`;
  rangeFill.style.width = `${Math.max(0, b - a)}%`;

  // 表示範囲の外のつまみは端に薄く出す
  startSlider.classList.toggle('out', r.start < viewStart - 0.005 || r.start > viewEnd + 0.005);
  endSlider.classList.toggle('out', r.end < viewStart - 0.005 || r.end > viewEnd + 0.005);

  // つまみが重なったとき、後半なら開始・前半なら終了を上にして掴めるようにする
  startSlider.style.zIndex = a > 50 ? 3 : 1;
  endSlider.style.zIndex = 2;
}

// スクラブバーのつまみ = 今の再生位置（動かしている間は指に任せる）
let scrubbing = false;

function updatePlayhead() {
  if (scrubbing) return;
  const t = rangePreview.currentTime || 0;

  // 再生で表示範囲の外に出たら、範囲ごと送る
  const ahead = t > viewEnd + 0.01 && viewEnd < fullMax() - 0.01;
  const behind = t < viewStart - 0.01;
  if (!rangePreview.paused && (ahead || behind)) {
    const len = viewEnd - viewStart;
    viewStart = t;
    viewEnd = t + len;
    syncSliders();
    return;
  }

  scrubSlider.value = String(Math.min(viewEnd, Math.max(viewStart, t)));
}

// 数値入力 → スライダー
function syncSliders() {
  clampView();

  for (const el of [startSlider, endSlider, scrubSlider]) {
    el.min = String(viewStart);
    el.max = String(viewEnd);
  }

  const r = getClipRange();
  startSlider.value = String(r.start);
  endSlider.value = String(r.end);

  const len = viewEnd - viewStart;
  $('zoomLabel').textContent = `${viewStart.toFixed(2)}–${viewEnd.toFixed(2)}s`;
  $('zoomOut').disabled = len >= fullMax() - 0.01;
  $('zoomIn').disabled = len <= Math.min(MIN_VIEW, fullMax()) + 0.001;

  updateFill();
  updatePlayhead();
}

// ズーム: スクラブ位置（今の再生位置）を中心に表示範囲を半分／倍に
function zoom(factor) {
  const t = rangePreview.currentTime || 0;
  const len = (viewEnd - viewStart) * factor;
  viewStart = t - len / 2;
  viewEnd = t + len / 2;
  // 端に寄ったときは長さを保ったまま内側へ
  if (viewStart < 0) {
    viewEnd -= viewStart;
    viewStart = 0;
  }
  if (viewEnd > fullMax()) {
    viewStart -= viewEnd - fullMax();
    viewEnd = fullMax();
  }
  syncSliders();
}

$('zoomIn').addEventListener('click', () => zoom(0.5));
$('zoomOut').addEventListener('click', () => zoom(2));

// 動画を読み込み直したとき: チョップを全体1つに戻す。name は動画のファイル名（拡張子なし）
export function resetChops(name) {
  baseName = (name || '').trim() || 'vid';
  // ズームも全体に戻す
  viewStart = 0;
  viewEnd = fullMax();
  chops.length = 1;
  chops[0] = { start: 0, end: 0, fit: false, name: baseName };
  activeChop = 0;
  $('chopUse').value = 'flow';
  resetClipRange();
  notifyChopsChanged();
}

export function resetClipRange() {
  const total = videoFullDuration();
  $('clipStart').value = '0';
  $('clipEnd').value = total > 0 ? total.toFixed(2) : '0';
  updateRangeInfo();
  syncSliders();
}

export function setClipValue(id, t) {
  $(id).value = (Math.round(t * 100) / 100).toFixed(2);

  // 開始が終了を越えたら、もう片方を動かす
  const start = Number($('clipStart').value);
  const end = Number($('clipEnd').value);

  if (id === 'clipStart' && end <= start) $('clipEnd').value = videoFullDuration().toFixed(2);
  if (id === 'clipEnd' && start >= end) $('clipStart').value = '0';

  updateRangeInfo();
  syncSliders();
}

// ---- リアルタイムシーク（シーク中に来た要求は最新の1つだけ残す） ----
let pendingSeek = null;

let controlsTimer = 0;

function previewSeek(t) {
  // バーを動かしている間は動画の操作パネルを消す（シークのたびに読み込み表示が出てちらつくため）
  rangePreview.controls = false;
  clearTimeout(controlsTimer);
  controlsTimer = setTimeout(() => {
    rangePreview.controls = true;
  }, 800);

  pendingSeek = t;
  if (!rangePreview.seeking) flushSeek();
}

function flushSeek() {
  if (pendingSeek === null) return;
  const t = pendingSeek;
  pendingSeek = null;
  rangePreview.currentTime = t;
  updatePlayhead();
}

rangePreview.addEventListener('seeked', () => {
  flushSeek();
  updatePlayhead();
});

function onSliderInput(which) {
  // 動かした方だけスライダーから読む（もう片方はズームで端に寄せて表示しているだけのことがある）
  let start = which === 'start' ? Number(startSlider.value) : getClipRange().start;
  let end = which === 'end' ? Number(endSlider.value) : getClipRange().end;

  // つまみ同士が交差しないようにする
  if (which === 'start' && start > end - MIN_GAP) {
    start = Math.max(0, end - MIN_GAP);
    startSlider.value = String(start);
  }

  if (which === 'end' && end < start + MIN_GAP) {
    end = Math.min(fullMax(), start + MIN_GAP);
    endSlider.value = String(end);
  }

  $('clipStart').value = start.toFixed(2);
  $('clipEnd').value = end.toFixed(2);

  if (!rangePreview.paused) rangePreview.pause();

  updateFill();
  updateRangeInfo();
  previewSeek(which === 'start' ? start : end);
}

startSlider.addEventListener('input', () => onSliderInput('start'));

// スクラブバー: 動かした位置を表示する（範囲は変えない）
scrubSlider.addEventListener('input', () => {
  scrubbing = true;
  if (!rangePreview.paused) rangePreview.pause();
  previewSeek(Number(scrubSlider.value));
});
scrubSlider.addEventListener('change', () => {
  scrubbing = false;
});
for (const ev of ['pointerup', 'pointercancel', 'touchend']) {
  scrubSlider.addEventListener(ev, () => {
    scrubbing = false;
  });
}

// 名前（insert vid の一覧などに出る）
$('chopName').addEventListener('input', () => {
  chops[activeChop].name = $('chopName').value.trim();
  renderChopList();
});
$('chopName').addEventListener('change', () => {
  if (!chops[activeChop].name) $('chopName').value = chopName(activeChop);
  notifyChopsChanged();
});
endSlider.addEventListener('input', () => onSliderInput('end'));

// ---- ボタン・数値入力 ----
$('setClipStart').addEventListener('click', () => setClipValue('clipStart', rangePreview.currentTime));
$('setClipEnd').addEventListener('click', () => setClipValue('clipEnd', rangePreview.currentTime));
$('resetClipRange').addEventListener('click', () => resetClipRange());
$('chopUse').addEventListener('change', () => updateRangeInfo());

['clipStart', 'clipEnd'].forEach(id => {
  $(id).addEventListener('change', () => {
    updateRangeInfo();
    syncSliders();
    const r = getClipRange();
    rangePreview.pause();
    previewSeek(id === 'clipStart' ? r.start : r.end);
  });
});

$('playClipRange').addEventListener('click', () => {
  const r = getClipRange();
  rangeStopAt = r.end;
  pendingSeek = null;
  rangePreview.currentTime = r.start;
  const p = rangePreview.play();
  if (p) p.catch(() => {});
});

// ---- 再生中は再生位置の線を滑らかに動かし、範囲の終わりで止める ----
let playheadRaf = 0;

function playheadLoop() {
  updatePlayhead();

  if (rangeStopAt !== null && rangePreview.currentTime >= rangeStopAt) {
    rangePreview.pause();
  }

  if (!rangePreview.paused) playheadRaf = requestAnimationFrame(playheadLoop);
}

rangePreview.addEventListener('play', () => {
  cancelAnimationFrame(playheadRaf);
  playheadRaf = requestAnimationFrame(playheadLoop);
});

// 途中で止めたら範囲再生の自動停止は解除
rangePreview.addEventListener('pause', () => {
  rangeStopAt = null;
  cancelAnimationFrame(playheadRaf);
  updatePlayhead();
});

rangePreview.addEventListener('timeupdate', () => {
  if (rangePreview.paused) updatePlayhead();
});

// ---- スクラブバー・クロップバーは CHOP / VIDEO の今のタブに置く（同じものを1つだけ使う） ----
function placeRangeEditor(tab) {
  const slot = tab === 'video' ? $('videoEditorSlot') : $('chopEditorSlot');
  if ($('rangeEditor').parentElement !== slot) slot.appendChild($('rangeEditor'));
}

document.addEventListener('tabchange', (e) => {
  // メニューの開閉（tab: 'menu'）でも来るので、タブの切り替えだけ見る
  if (e.detail?.tab === 'chop' || e.detail?.tab === 'video') placeRangeEditor(e.detail.tab);
});
placeRangeEditor(getActiveTab());

// VIDEOタブでは見出しのタップで表示／非表示
$('videoRangeToggle').addEventListener('click', () => {
  const open = $('videoEditorSlot').hidden;
  $('videoEditorSlot').hidden = !open;
  $('videoRangeToggle').setAttribute('aria-expanded', open ? 'true' : 'false');
});

renderChopList();
