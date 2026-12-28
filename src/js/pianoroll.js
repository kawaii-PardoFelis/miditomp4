import { state } from './state.js';
import { $, isIOS, log } from './util.js';
import { Midi } from './vendor.js';
import { connectOscToGain, midiToFreq, normalizeWave, waveGainScale } from './audio.js';
import { formatNotesDetail, formatTrackDetail, mergeMidiTrackNotes } from './notes.js';
import { getChopNames, vidColor } from './range.js';
import { closeMenu, openPopup, setSwitchStyle } from './modes.js';
import { updateGenerateButton } from './main.js';

// ---------------------------------------------------------------
// Piano roll
// ---------------------------------------------------------------
export const ROLL_MIN_MIDI = 24;   // C1
export const ROLL_MAX_MIDI = 132;  // C10（MIDI規格の上限 G9=127 を超えるが、ロール内だけで使うので問題ない）
// 拡大率1のときの大きさ。実際の大きさは rollBeatW / rollRowH（拡大縮小で変わる）
export const ROLL_ROW_H_BASE = 18;
export const ROLL_BEAT_W_BASE = 80;
export const ROLL_ZOOM_X_MIN = 0.25;
export const ROLL_ZOOM_X_MAX = 8;
export const ROLL_ZOOM_Y_MIN = 0.6;
export const ROLL_ZOOM_Y_MAX = 2.5;
export let rollZoomX = 1;
export let rollZoomY = 1;
export let rollBeatW = ROLL_BEAT_W_BASE;
export let rollRowH = ROLL_ROW_H_BASE;
export const ROLL_KEYS_W = 44;
export const ROLL_HEADER_H = 20;
export const ROLL_STORAGE_KEY = 'miditomp4.pianoroll.v1';
export const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

export const roll = {
  notes: [],          // { start: 拍, len: 拍, midi, flip, chop }。chop は insert vid で入れた動画の番号（入れていなければ null）
  mode: 'place',      // 'place' | 'flip'
  undo: [],
  redo: [],
  playing: null,      // { ctx, t0, endBeat, raf }
  selected: new Set(), // 選択中のノート（roll.notes の要素そのもの）
  clipboard: null,    // copy したノート（最初の音からの相対位置）
  pasteAt: null,      // paste メニューを出している位置（中身の座標 px）
  selRect: null,      // 長押しで引いている範囲（中身の座標 px）{ x0, y0, x1, y1 }
  moving: false,      // ノートを掴んで動かしている間
  resizing: null,     // 長さ調整ハンドルを引いている間の { note, len }（長さの表示用）
  lastLen: 1,         // 次に置くノートの長さ（拍）。最後に置いた・長さを変えたノートに合わせる。最初は1/4音符
  playBeat: -1
};

export const rollCanvas = $('rollCanvas');
export const rollScroll = $('rollScroll');
export const rollSpacer = $('rollSpacer');
export let rollCtx = null;
export let rollDpr = 1;

export const rollBpm = () => {
  const v = Number($('rollBpm').value);
  return Number.isFinite(v) && v >= 20 && v <= 400 ? v : 120;
};

export const rollBars = () => {
  const v = Math.round(Number($('rollBars').value));
  return Number.isFinite(v) && v >= 1 ? Math.min(256, v) : 8;
};

// グリッドは横の拡大率で自動で決まる。一番縮小しているときは1/4、拡大するにつれ1/8→1/16
// 長さ調整のスナップは1/16より先も、さらに拡大すると1/32→1/64→1/128まで細かくなる
const GRID_DIVS = [4, 8, 16];
const LEN_DIVS = [4, 8, 16, 32, 64, 128];
const GRID_MIN_PX = 18;     // 1刻みがこれ以上の幅になる一番細かいグリッド（長さの刻み）を使う
const HANDLE_W = 12;        // 長さ調整ハンドル（ノートの右横の四角）の幅
const HANDLE_GAP = 2;       // ノートとハンドルのすき間
const HANDLE_HIT_MIN = 32;  // 指で掴みやすいよう、当たり判定はこの大きさまで広げる
const GROUP_HANDLE_W = 26;  // 複数選択の枠の右下角に置く長さ調整ハンドル（←→）の大きさ
const GROUP_HANDLE_H = 18;
const GROUP_LEN_MIN_H = 14; // 枠の右横の長さハンドル（四角）の最低の高さ

function finestDiv(divs, minPx) {
  let best = divs[0];
  for (const d of divs) if (rollBeatW / (d / 4) >= minPx) best = d;
  return best;
}

// 今のグリッド（4 / 8 / 16）と長さ調整の刻み（4〜128）
export const rollGridDiv = () => finestDiv(GRID_DIVS, GRID_MIN_PX);
export const rollLenDiv = () => finestDiv(LEN_DIVS, GRID_MIN_PX);

// 1拍あたりのマス数（1/8なら2）
export const rollStepsPerBeat = () => rollGridDiv() / 4;
export const rollRows = () => ROLL_MAX_MIDI - ROLL_MIN_MIDI + 1;
export const isBlackKey = (midi) => [1, 3, 6, 8, 10].includes(((midi % 12) + 12) % 12);

// 保存データの chop。v2 から「入れていない」は null。それより前は 0 が「指定なし」だった
function loadChop(c, v) {
  if (!Number.isInteger(c) || c < 0) return null;
  return v >= 2 || c > 0 ? c : null;
}

function hasVid(n) {
  return Number.isInteger(n.chop) && n.chop >= 0;
}

export function rollSave() {
  try {
    localStorage.setItem(ROLL_STORAGE_KEY, JSON.stringify({
      v: 2,
      bpm: rollBpm(),
      bars: rollBars(),
      lastLen: roll.lastLen,
      zoomX: rollZoomX,
      zoomY: rollZoomY,
      notes: roll.notes
    }));
  } catch (_) {
    // 保存できない環境では何もしない
  }
}

export function rollLoad() {
  try {
    const raw = localStorage.getItem(ROLL_STORAGE_KEY);
    if (!raw) return;

    const d = JSON.parse(raw);

    if (Array.isArray(d.notes)) {
      roll.notes = d.notes.filter(n =>
        Number.isFinite(n.start) && Number.isFinite(n.len) && n.len > 0 && Number.isFinite(n.midi)
      ).map(n => ({ start: n.start, len: n.len, midi: n.midi, flip: !!n.flip, chop: loadChop(n.chop, d.v) }));
    }

    if (d.bpm) setRollBpm(d.bpm, false);
    if (d.bars) $('rollBars').value = d.bars;
    if (Number.isFinite(d.lastLen) && d.lastLen > 0) roll.lastLen = d.lastLen;
    if (Number.isFinite(d.zoomX) || Number.isFinite(d.zoomY)) applyRollZoom(d.zoomX ?? 1, d.zoomY ?? 1);
  } catch (_) {
    // 壊れたデータは無視
  }
}

export function rollPushUndo() {
  roll.undo.push(JSON.stringify(roll.notes));
  if (roll.undo.length > 100) roll.undo.shift();
  roll.redo = [];
}

export function rollChanged() {
  // 消えたノート（元に戻すなどで入れ替わったものも）は選択から外す
  const alive = new Set(roll.notes);
  for (const n of roll.selected) if (!alive.has(n)) roll.selected.delete(n);
  updateHistoryButtons();
  rollSave();
  rollUpdateInfo();
  rollDraw();
  updateGenerateButton();
}

// 元に戻す／やり直すは、履歴ができてから出す
export function updateHistoryButtons() {
  const any = roll.undo.length > 0 || roll.redo.length > 0;
  $('rollUndo').hidden = !any;
  $('rollRedo').hidden = !any;
  $('rollUndo').disabled = roll.undo.length === 0;
  $('rollRedo').disabled = roll.redo.length === 0;
}

export function rollUpdateInfo() {
  $('rollBarsLabel').textContent = `${rollBars()}小節`;
  const bpm = rollBpm();
  const notes = roll.notes;

  if (!notes.length) {
    $('rollInfo').textContent = '空のマスをタップでノートを置く（長さは最後に置いた・長さを変えたノートと同じ）。ノートをタップすると選択（copy / delete / more）、右横の四角を左右に引くと長さを変えられる（拡大するほど細かく、最大1/128）。ノートに触れたまま滑らせると移動（選択中ならまとめて）。グリッドは拡大率で1/4→1/8→1/16に変わる。空いた所を長押しして指を滑らせると範囲選択。copy した後に空いた所を長押しして離すと paste。set mirror モードでタップしたノート（和音ごと）が反転します。MIDIファイルは右の MIDI ボタンで読み込みます。';
    return;
  }

  const starts = new Set(notes.map(n => n.start.toFixed(4)));
  const flipped = new Set(notes.filter(n => n.flip).map(n => n.start.toFixed(4)));
  const endBeat = Math.max(...notes.map(n => n.start + n.len));

  $('rollInfo').textContent =
    `${notes.length}ノート / ${starts.size}イベント（反転${flipped.size}） / 約${(endBeat * 60 / bpm).toFixed(1)}秒`;
}

export function rollContentSize() {
  return {
    w: ROLL_KEYS_W + rollBars() * 4 * rollBeatW,
    h: ROLL_HEADER_H + rollRows() * rollRowH
  };
}

// 拡大率だけ変える（再描画はしない）
function applyRollZoom(zx, zy) {
  rollZoomX = Math.min(ROLL_ZOOM_X_MAX, Math.max(ROLL_ZOOM_X_MIN, Number(zx) || 1));
  rollZoomY = Math.min(ROLL_ZOOM_Y_MAX, Math.max(ROLL_ZOOM_Y_MIN, Number(zy) || 1));
  rollBeatW = ROLL_BEAT_W_BASE * rollZoomX;
  rollRowH = Math.round(ROLL_ROW_H_BASE * rollZoomY);
}

// 拡大縮小。anchor（画面上の座標）の下にある拍・音がそのまま同じ位置に残るようにスクロールを合わせる
export function setRollZoom(zx, zy, anchor = null) {
  const rect = rollScroll.getBoundingClientRect();
  const ax = anchor ? anchor.x - rect.left : (ROLL_KEYS_W + rollScroll.clientWidth) / 2;
  const ay = anchor ? anchor.y - rect.top : (ROLL_HEADER_H + rollScroll.clientHeight) / 2;

  const beat = (ax - ROLL_KEYS_W + rollScroll.scrollLeft) / rollBeatW;
  const row = (ay - ROLL_HEADER_H + rollScroll.scrollTop) / rollRowH;

  applyRollZoom(zx, zy);
  rollResize();

  rollScroll.scrollLeft = Math.max(0, beat * rollBeatW - (ax - ROLL_KEYS_W));
  rollScroll.scrollTop = Math.max(0, row * rollRowH - (ay - ROLL_HEADER_H));
  rollDraw();
}

let rollZoomSaveTimer = 0;

function rollZoomBy(fx, fy, anchor = null) {
  setRollZoom(rollZoomX * fx, rollZoomY * fy, anchor);

  // 拡大率も保存する（ピンチ中に何度も書かないよう少し待つ）
  clearTimeout(rollZoomSaveTimer);
  rollZoomSaveTimer = setTimeout(() => rollSave(), 300);
}

export function rollResize() {
  const size = rollContentSize();
  rollSpacer.style.width = `${size.w}px`;
  rollSpacer.style.height = `${size.h}px`;

  // キャンバスは表示領域サイズだけ（スクロール分は描画時にずらす）
  const vw = rollScroll.clientWidth;
  const vh = rollScroll.clientHeight;

  rollDpr = Math.min(window.devicePixelRatio || 1, 2);
  rollCanvas.width = Math.max(1, Math.round(vw * rollDpr));
  rollCanvas.height = Math.max(1, Math.round(vh * rollDpr));
  rollCanvas.style.width = `${vw}px`;
  rollCanvas.style.height = `${vh}px`;

  // stickyキャンバス自身の高さぶん、スペーサーの中身がずれないよう負マージンで打ち消す
  rollCanvas.style.marginBottom = `${-vh}px`;

  rollCtx = rollCanvas.getContext('2d');
  rollDraw();
}

export function rollDraw() {
  if (!rollCtx) return;

  const ctx = rollCtx;
  const vw = rollCanvas.width / rollDpr;
  const vh = rollCanvas.height / rollDpr;
  const sx = rollScroll.scrollLeft;
  const sy = rollScroll.scrollTop;
  const spb = rollStepsPerBeat();
  const stepW = rollBeatW / spb;
  const bars = rollBars();
  const gridW = bars * 4 * rollBeatW;

  ctx.setTransform(rollDpr, 0, 0, rollDpr, 0, 0);
  ctx.clearRect(0, 0, vw, vh);

  // 行の背景
  const firstRow = Math.max(0, Math.floor((sy) / rollRowH));
  const lastRow = Math.min(rollRows() - 1, Math.ceil((sy + vh) / rollRowH));

  for (let r = firstRow; r <= lastRow; r++) {
    const midi = ROLL_MAX_MIDI - r;
    const y = ROLL_HEADER_H + r * rollRowH - sy;
    ctx.fillStyle = isBlackKey(midi) ? '#0d0d0d' : '#161616';
    ctx.fillRect(ROLL_KEYS_W, y, vw, rollRowH);

    ctx.fillStyle = (midi % 12 === 0) ? '#3a3a3a' : '#222';
    ctx.fillRect(ROLL_KEYS_W, y + rollRowH - 1, vw, 1);
  }

  // 縦線（マス・拍・小節）
  const firstStep = Math.max(0, Math.floor(sx / stepW));
  const lastStep = Math.min(bars * 4 * spb, Math.ceil((sx + vw) / stepW));

  for (let st = firstStep; st <= lastStep; st++) {
    const x = ROLL_KEYS_W + st * stepW - sx;
    const isBar = st % (4 * spb) === 0;
    const isBeat = st % spb === 0;

    ctx.fillStyle = isBar ? '#555' : isBeat ? '#333' : '#232323';
    ctx.fillRect(Math.round(x), ROLL_HEADER_H, isBar ? 2 : 1, vh);
  }

  // 範囲外を灰色に
  const endX = ROLL_KEYS_W + gridW - sx;
  if (endX < vw) {
    ctx.fillStyle = '#060606';
    ctx.fillRect(endX, ROLL_HEADER_H, vw - endX, vh);
  }

  // ノート（動画を入れたノートはその動画の色）
  for (const n of roll.notes) {
    const x = ROLL_KEYS_W + n.start * rollBeatW - sx;
    const w = Math.max(4, n.len * rollBeatW);
    const y = ROLL_HEADER_H + (ROLL_MAX_MIDI - n.midi) * rollRowH - sy;

    if (x + w < ROLL_KEYS_W || x > vw || y + rollRowH < ROLL_HEADER_H || y > vh) continue;

    ctx.fillStyle = hasVid(n) ? vidColor(n.chop) : n.flip ? '#d6d6d6' : '#7a7a7a';
    ctx.fillRect(x + 1, y + 1, w - 2, rollRowH - 2);

    ctx.fillStyle = 'rgba(255,255,255,.18)';
    ctx.fillRect(x + 1, y + 1, w - 2, 3);

    if (roll.selected.has(n)) {
      ctx.strokeStyle = '#4da3ff';
      ctx.lineWidth = 2;
      ctx.strokeRect(x + 1, y + 1, w - 2, rollRowH - 2);
    }

    if (n.flip && w >= 16 && rollRowH >= 12) {
      ctx.fillStyle = '#0b0b0b';
      ctx.font = 'bold 12px system-ui, sans-serif';
      ctx.textBaseline = 'middle';
      ctx.fillText('⇆', x + 4, y + rollRowH / 2 + 1);
    }
  }

  // 複数選択は全体を枠で囲み、枠の右横に長さだけを変える四角、右下角に ←→（伸び縮み）を出す
  const group = !roll.selRect && useGroupHandle();
  if (group) {
    const b = selBounds();
    const bx = ROLL_KEYS_W + b.x0 - sx;
    const by = ROLL_HEADER_H + b.y0 - sy;
    ctx.fillStyle = 'rgba(77,163,255,.08)';
    ctx.fillRect(bx, by, b.x1 - b.x0, b.y1 - b.y0);
    ctx.strokeStyle = '#4da3ff';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 4]);
    ctx.strokeRect(bx, by, b.x1 - b.x0, b.y1 - b.y0);
    ctx.setLineDash([]);

    if (!roll.moving && roll.mode === 'place') {
      // 右横の四角（長さだけを変える。全部同じだけ伸び縮み）
      const l = groupLenBox();
      const lx = ROLL_KEYS_W + l.x0 - sx;
      const ly = ROLL_HEADER_H + l.y0 - sy;
      const lh = l.y1 - l.y0;
      ctx.fillStyle = roll.resizing && !roll.resizing.stretch ? '#4da3ff' : '#2b5f99';
      ctx.fillRect(lx, ly, HANDLE_W, lh);
      ctx.fillStyle = 'rgba(255,255,255,.7)';
      const lcx = Math.round(lx + HANDLE_W / 2);
      const lgh = Math.max(4, Math.min(lh - 6, 24));
      ctx.fillRect(lcx - 2, ly + (lh - lgh) / 2, 1, lgh);
      ctx.fillRect(lcx + 1, ly + (lh - lgh) / 2, 1, lgh);

      // 右下角の ←→（選択全体を時間方向に伸び縮み）
      const h = groupHandleBox();
      const hx = ROLL_KEYS_W + h.x0 - sx;
      const hy = ROLL_HEADER_H + h.y0 - sy;
      ctx.fillStyle = roll.resizing?.stretch ? '#4da3ff' : '#2b5f99';
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(hx, hy, GROUP_HANDLE_W, GROUP_HANDLE_H, 4);
      else ctx.rect(hx, hy, GROUP_HANDLE_W, GROUP_HANDLE_H); // 古い Safari
      ctx.fill();
      ctx.strokeStyle = '#4da3ff';
      ctx.lineWidth = 1;
      ctx.stroke();
      // ←→
      const cx = hx + GROUP_HANDLE_W / 2;
      const cy = hy + GROUP_HANDLE_H / 2;
      const a = GROUP_HANDLE_W / 2 - 5;
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(cx - a, cy); ctx.lineTo(cx + a, cy);
      ctx.moveTo(cx - a + 4, cy - 4); ctx.lineTo(cx - a, cy); ctx.lineTo(cx - a + 4, cy + 4);
      ctx.moveTo(cx + a - 4, cy - 4); ctx.lineTo(cx + a, cy); ctx.lineTo(cx + a - 4, cy + 4);
      ctx.stroke();
    }
  }

  // 1つだけ選んだノートは右横に長さ調整のハンドル（画面に入っているものだけ）
  if (!group && !roll.selRect && !roll.moving && roll.mode === 'place') {
    for (const n of roll.selected) {
      const h = handleBox(n);
      const hx = ROLL_KEYS_W + h.x0 - sx;
      const hy = ROLL_HEADER_H + h.y0 - sy;
      if (hx + HANDLE_W < ROLL_KEYS_W || hx > vw || hy + rollRowH < ROLL_HEADER_H || hy > vh) continue;
      const active = roll.resizing?.note === n;
      ctx.fillStyle = active ? '#4da3ff' : '#2b5f99';
      ctx.fillRect(hx, hy + 1, HANDLE_W, rollRowH - 2);
      ctx.fillStyle = 'rgba(255,255,255,.7)';
      const cx = Math.round(hx + HANDLE_W / 2);
      const gh = Math.max(4, rollRowH - 8);
      ctx.fillRect(cx - 2, hy + (rollRowH - gh) / 2, 1, gh);
      ctx.fillRect(cx + 1, hy + (rollRowH - gh) / 2, 1, gh);
    }
  }

  // 長さを変えている間は、そのノートの長さ（音符の分数）を出す
  if (roll.resizing) {
    const n = roll.resizing.note;
    let x = ROLL_KEYS_W + (n.start + n.len) * rollBeatW - sx + HANDLE_W + 6;
    let y = ROLL_HEADER_H + (ROLL_MAX_MIDI - n.midi) * rollRowH - sy + rollRowH / 2;
    if (group) {
      // 掴んでいる枠のハンドルの右に出す
      const h = roll.resizing.stretch ? groupHandleBox() : groupLenBox();
      x = ROLL_KEYS_W + Math.max(h.x1, groupHandleBox().x1) - sx + 6;
      y = ROLL_HEADER_H + (h.y0 + h.y1) / 2 - sy;
    }
    // 枠ごと伸び縮みさせているときは、枠の長さと倍率（×2 なら半分の速さ）
    const st = roll.resizing.stretch;
    const text = st
      ? `${formatLen(st.span, rollLenDiv())}  ×${+st.k.toFixed(2)}`
      : formatLen(n.len, rollLenDiv());
    ctx.font = 'bold 11px system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    const tw = ctx.measureText(text).width;
    ctx.fillStyle = 'rgba(0,0,0,.75)';
    ctx.fillRect(x - 3, y - 9, tw + 6, 18);
    ctx.fillStyle = '#fff';
    ctx.fillText(text, x, y + 1);
  }

  // 長押しで引いている範囲
  if (roll.selRect) {
    const r = normRect(roll.selRect);
    const rx = ROLL_KEYS_W + r.x0 - sx;
    const ry = ROLL_HEADER_H + r.y0 - sy;
    ctx.fillStyle = 'rgba(77,163,255,.15)';
    ctx.fillRect(rx, ry, r.x1 - r.x0, r.y1 - r.y0);
    ctx.strokeStyle = '#4da3ff';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 4]);
    ctx.strokeRect(rx, ry, r.x1 - r.x0, r.y1 - r.y0);
    ctx.setLineDash([]);
  }

  // 再生位置
  if (roll.playBeat >= 0) {
    const px = ROLL_KEYS_W + roll.playBeat * rollBeatW - sx;
    ctx.fillStyle = '#f0f0f0';
    ctx.fillRect(Math.round(px), ROLL_HEADER_H, 2, vh);
  }

  // ルーラー（上）
  ctx.fillStyle = '#1c1c1c';
  ctx.fillRect(0, 0, vw, ROLL_HEADER_H);
  ctx.fillStyle = '#8c8c8c';
  ctx.font = '11px system-ui, sans-serif';
  ctx.textBaseline = 'middle';

  for (let b = 0; b < bars; b++) {
    const x = ROLL_KEYS_W + b * 4 * rollBeatW - sx;
    if (x < ROLL_KEYS_W - 4 * rollBeatW || x > vw) continue;
    ctx.fillRect(Math.round(x), 0, 1, ROLL_HEADER_H);
    ctx.fillText(String(b + 1), x + 4, ROLL_HEADER_H / 2);
  }

  // 右上に今のグリッド（長さ調整がもっと細かいときはそれも）
  {
    const gd = rollGridDiv();
    const ld = rollLenDiv();
    const label = ld > gd ? `1/${gd}  長さ1/${ld}` : `1/${gd}`;
    ctx.textAlign = 'right';
    const tw = ctx.measureText(label).width;
    ctx.fillStyle = '#1c1c1c';
    ctx.fillRect(vw - tw - 10, 0, tw + 10, ROLL_HEADER_H);
    ctx.fillStyle = '#8c8c8c';
    ctx.fillText(label, vw - 5, ROLL_HEADER_H / 2);
    ctx.textAlign = 'left';
  }

  // 鍵盤（左）
  for (let r = firstRow; r <= lastRow; r++) {
    const midi = ROLL_MAX_MIDI - r;
    const y = ROLL_HEADER_H + r * rollRowH - sy;

    const black = isBlackKey(midi);
    ctx.fillStyle = black ? '#0b0b0b' : '#ffffff';
    ctx.fillRect(0, y, ROLL_KEYS_W, rollRowH);
    ctx.fillStyle = black ? '#000' : '#c8c8c8';
    ctx.fillRect(0, y + rollRowH - 1, ROLL_KEYS_W, 1);

    if (midi % 12 === 0) {
      ctx.fillStyle = '#555';
      ctx.font = '10px system-ui, sans-serif';
      ctx.fillText(`C${Math.floor(midi / 12) - 1}`, 4, y + rollRowH / 2);
    }
  }

  ctx.fillStyle = '#333';
  ctx.fillRect(ROLL_KEYS_W - 1, ROLL_HEADER_H, 1, vh);

  // 左上の角
  ctx.fillStyle = '#141414';
  ctx.fillRect(0, 0, ROLL_KEYS_W, ROLL_HEADER_H);
  ctx.fillStyle = '#9a9a9a';
  ctx.fillText(`♩${rollBpm()}`, 4, ROLL_HEADER_H / 2);

  placeRollPops();
}

// ---- 音（試聴・タップ時のプレビュー）----
export let previewCtx = null;

export function getPreviewCtx() {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  if (!previewCtx) previewCtx = new AC();
  if (previewCtx.state === 'suspended') previewCtx.resume().catch(() => {});
  return previewCtx;
}

function rollAudioWave() {
  return normalizeWave($('audioWave')?.value);
}

export function playTone(ctx, midi, when, dur, vol = 0.25) {
  const osc = ctx.createOscillator();
  const g = ctx.createGain();
  const wave = rollAudioWave();
  const peak = vol * waveGainScale(wave);
  const attack = Math.min(0.005, dur * 0.2);
  const release = Math.min(0.02, dur * 0.3);

  osc.type = wave;
  osc.frequency.value = midiToFreq(midi);
  g.gain.setValueAtTime(0, when);
  g.gain.linearRampToValueAtTime(peak, when + attack);
  g.gain.setValueAtTime(peak, when + Math.max(attack, dur - release));
  g.gain.linearRampToValueAtTime(0, when + dur);

  connectOscToGain(ctx, osc, g, wave);
  g.connect(ctx.destination);
  osc.start(when);
  osc.stop(when + dur + 0.02);
}

// dur は鳴らす長さ（秒）。止まっている AudioContext は動き出してから鳴らす（そのまま予約すると鳴らないことがある）
export function previewNote(midi, dur = 0.18) {
  const ctx = getPreviewCtx();
  if (!ctx) return;
  const play = () => playTone(ctx, midi, ctx.currentTime + 0.005, dur);
  if (ctx.state === 'running') play();
  else ctx.resume().then(play).catch(() => {});
}

// 置いたノートの長さで鳴らす（短すぎ・長すぎないように）
function previewNoteLen(midi, lenBeats) {
  previewNote(midi, Math.min(1, Math.max(0.15, lenBeats * 60 / rollBpm())));
}

export function rollStop() {
  if (!roll.playing) return;

  cancelAnimationFrame(roll.playing.raf);
  try { roll.playing.master.disconnect(); } catch (_) { /* noop */ }
  roll.playing = null;
  roll.playBeat = -1;
  $('rollPlay').classList.remove('playing');
  rollDraw();
}

// fromBeat: 途中から鳴らす（再生中に BPM を変えたとき、今の位置から新しい速さで鳴らし直す）
export function rollPlay(fromBeat = 0) {
  if (roll.playing) {
    rollStop();
    return;
  }

  if (!roll.notes.length) return;

  const ctx = getPreviewCtx();
  if (!ctx) return;

  const bpm = rollBpm();
  const spBeat = 60 / bpm;
  const master = ctx.createGain();
  master.connect(ctx.destination);

  const t0 = ctx.currentTime + 0.08 - fromBeat * spBeat;
  const endBeat = Math.max(...roll.notes.map(n => n.start + n.len));
  const wave = rollAudioWave();
  const peak = 0.2 * waveGainScale(wave);

  for (const n of roll.notes) {
    // もう鳴り終わった音は飛ばし、途中の音は残りだけ鳴らす
    const from = Math.max(n.start, fromBeat);
    if (n.start + n.len <= fromBeat + 1e-6) continue;

    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    const when = t0 + from * spBeat;
    const dur = Math.max(0.03, (n.start + n.len - from) * spBeat);

    osc.type = wave;
    osc.frequency.value = midiToFreq(n.midi);
    g.gain.setValueAtTime(0, when);
    g.gain.linearRampToValueAtTime(peak, when + 0.004);
    g.gain.setValueAtTime(peak, when + Math.max(0.004, dur - 0.015));
    g.gain.linearRampToValueAtTime(0, when + dur);

    connectOscToGain(ctx, osc, g, wave);
    g.connect(master);
    osc.start(when);
    osc.stop(when + dur + 0.02);
  }

  roll.playing = { master, t0, endBeat, raf: 0 };
  $('rollPlay').classList.add('playing');

  const tick = () => {
    if (!roll.playing) return;

    const beat = (ctx.currentTime - t0) / spBeat;
    roll.playBeat = Math.max(0, beat);

    // 再生位置が画面外に出たら追いかける
    const px = ROLL_KEYS_W + roll.playBeat * rollBeatW;
    const viewL = rollScroll.scrollLeft + ROLL_KEYS_W;
    const viewR = rollScroll.scrollLeft + rollScroll.clientWidth;

    if (px > viewR - 30 || px < viewL) {
      rollScroll.scrollLeft = Math.max(0, px - ROLL_KEYS_W - 20);
    }

    rollDraw();

    if (beat > endBeat + 0.25) {
      rollStop();
      return;
    }

    roll.playing.raf = requestAnimationFrame(tick);
  };

  roll.playing.raf = requestAnimationFrame(tick);
}

// ---- タップ操作 ----
export function rollHitNote(beat, midi) {
  return roll.notes.find(n => n.midi === midi && beat >= n.start && beat < n.start + n.len);
}

export function rollTap(clientX, clientY) {
  const rect = rollCanvas.getBoundingClientRect();
  const vx = clientX - rect.left;
  const vy = clientY - rect.top;

  if (vy < ROLL_HEADER_H) return;

  const row = Math.floor((vy - ROLL_HEADER_H + rollScroll.scrollTop) / rollRowH);
  const midi = ROLL_MAX_MIDI - row;

  if (midi < ROLL_MIN_MIDI || midi > ROLL_MAX_MIDI) return;

  // 鍵盤は触れた瞬間に鳴らしている（pointerdown）ので、タップでは何もしない
  if (vx < ROLL_KEYS_W) return;

  const beat = (vx - ROLL_KEYS_W + rollScroll.scrollLeft) / rollBeatW;
  if (beat < 0 || beat >= rollBars() * 4) return;

  const hit = rollHitNote(beat, midi);

  if (roll.mode === 'flip') {
    if (!hit) return;

    // 和音（同じ開始位置）はまとめて切り替える
    rollPushUndo();
    const next = !hit.flip;

    for (const n of roll.notes) {
      if (Math.abs(n.start - hit.start) < 1e-6) n.flip = next;
    }

    // 印を付けたら反転スタイルを「指定」に
    if (next) setSwitchStyle('manual');
    rollChanged();
    return;
  }

  // ノートをタップしたら選ぶ（copy / delete / more と長さ調整のハンドルが出る）
  if (hit) {
    setSelection([hit]);
    previewNote(midi);
    rollDraw();
    return;
  }

  rollPushUndo();

  {
    const spb = rollStepsPerBeat();
    const start = Math.floor(beat * spb + 1e-9) / spb;
    const len = roll.lastLen > 0 ? roll.lastLen : 1;

    // 同じ開始位置に反転指定があれば揃える
    const sameStart = roll.notes.find(n => Math.abs(n.start - start) < 1e-6);

    roll.notes.push({ start, len, midi, flip: sameStart ? sameStart.flip : false, chop: sameStart && hasVid(sameStart) ? sameStart.chop : null });
    roll.notes.sort((a, b) => a.start - b.start || b.midi - a.midi);
    previewNoteLen(midi, len);
  }

  rollChanged();
}

// ---- 2本指ピンチで拡大縮小（横に広げると時間方向、縦に広げると音の高さ方向）----
let rollPinch = null;
let rollPinchEndAt = 0;

function pinchInfo(touches) {
  const [a, b] = [touches[0], touches[1]];
  return {
    spanX: Math.abs(a.clientX - b.clientX),
    spanY: Math.abs(a.clientY - b.clientY),
    center: { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 }
  };
}

rollScroll.addEventListener('touchstart', (e) => {
  if (e.touches.length !== 2) return;

  const p = pinchInfo(e.touches);
  rollPinch = { ...p, zx: rollZoomX, zy: rollZoomY, raf: 0, last: p };
}, { passive: true });

rollScroll.addEventListener('touchmove', (e) => {
  if (!rollPinch || e.touches.length !== 2) return;

  // ピンチ中はスクロールさせない
  e.preventDefault();
  rollPinch.last = pinchInfo(e.touches);

  if (rollPinch.raf) return;

  rollPinch.raf = requestAnimationFrame(() => {
    if (!rollPinch) return;
    rollPinch.raf = 0;

    const p = rollPinch.last;
    // 指がほぼ横一列（縦の幅が小さい）なら縦は変えない。逆も同じ
    const zx = rollPinch.spanX > 40 ? rollPinch.zx * (p.spanX / rollPinch.spanX) : rollZoomX;
    const zy = rollPinch.spanY > 40 ? rollPinch.zy * (p.spanY / rollPinch.spanY) : rollZoomY;

    rollZoomBy(zx / rollZoomX, zy / rollZoomY, p.center);
  });
}, { passive: false });

function endPinch(e) {
  if (!rollPinch || e.touches.length >= 2) return;
  cancelAnimationFrame(rollPinch.raf);
  rollPinch = null;
  rollPinchEndAt = performance.now();
}

rollScroll.addEventListener('touchend', endPinch);
rollScroll.addEventListener('touchcancel', endPinch);

// ---- タップ（置く/消す）と長押し（範囲選択・貼り付け）----
// 長押しすると枠が出て、そのまま指を滑らせると四角い範囲になる。離すと枠に少しでも触れたノートを選ぶ
// 滑らせずに離したときは、ノートの上ならそのノートを選び、空いた所で copy 済みなら paste のメニューを出す
const LONG_PRESS_MS = 300;
const MOVE_SLOP = 8;

function normRect(r) {
  return {
    x0: Math.min(r.x0, r.x1), y0: Math.min(r.y0, r.y1),
    x1: Math.max(r.x0, r.x1), y1: Math.max(r.y0, r.y1)
  };
}

// 画面の座標 → ロールの中身の座標（px。鍵盤とルーラーを除いた左上が0）
function toContent(clientX, clientY) {
  const rect = rollCanvas.getBoundingClientRect();
  return {
    x: clientX - rect.left - ROLL_KEYS_W + rollScroll.scrollLeft,
    y: clientY - rect.top - ROLL_HEADER_H + rollScroll.scrollTop
  };
}

function noteBox(n) {
  const x0 = n.start * rollBeatW;
  const y0 = (ROLL_MAX_MIDI - n.midi) * rollRowH;
  return { x0, y0, x1: x0 + Math.max(4, n.len * rollBeatW), y1: y0 + rollRowH };
}

// 長さ調整ハンドルの四角（中身の座標 px）
function handleBox(n) {
  const b = noteBox(n);
  const x0 = b.x1 + HANDLE_GAP;
  return { x0, y0: b.y0, x1: x0 + HANDLE_W, y1: b.y1 };
}

// 選んだノート全体を囲む枠（中身の座標 px）。選んでいなければ null
function selBounds() {
  if (roll.selected.size === 0) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const n of roll.selected) {
    const b = noteBox(n);
    x0 = Math.min(x0, b.x0); y0 = Math.min(y0, b.y0);
    x1 = Math.max(x1, b.x1); y1 = Math.max(y1, b.y1);
  }
  return { x0, y0, x1, y1 };
}

// 複数選択なら、枠の右下角にまたがる1つのハンドル（←→）で長さを変える
function useGroupHandle() {
  return roll.selected.size >= 2;
}

function groupHandleBox() {
  const b = selBounds();
  if (!b) return null;
  return {
    x0: b.x1 - GROUP_HANDLE_W / 2, y0: b.y1 - GROUP_HANDLE_H / 2,
    x1: b.x1 + GROUP_HANDLE_W / 2, y1: b.y1 + GROUP_HANDLE_H / 2
  };
}

// 枠の右横の、長さだけを変える四角（←→ の上まで。枠が低くて入らなければ上にはみ出す）
function groupLenBox() {
  const b = selBounds();
  if (!b) return null;
  const x0 = b.x1 + HANDLE_GAP;
  const y1 = b.y1 - GROUP_HANDLE_H / 2 - 2;
  const y0 = Math.min(b.y0, y1 - GROUP_LEN_MIN_H);
  return { x0, y0, x1: x0 + HANDLE_W, y1 };
}

// 枠のハンドルで長さを変えるときに基準にするノート（一番後ろで終わるもの）
function groupRefNote() {
  let best = null;
  for (const n of roll.selected) {
    if (!best || n.start + n.len > best.start + best.len) best = n;
  }
  return best;
}

// 指の位置（中身の座標）にある、選択中ノートのハンドル
function handleAtContent(p) {
  if (roll.mode !== 'place') return null;
  if (useGroupHandle()) {
    // ←→（伸び縮み）と右横の四角（長さだけ）のうち、指に近いほう
    const h = groupHandleBox();
    const hw = Math.max(GROUP_HANDLE_W, HANDLE_HIT_MIN) / 2;
    const hh = Math.max(GROUP_HANDLE_H, HANDLE_HIT_MIN) / 2;
    const sdx = Math.abs(p.x - (h.x0 + h.x1) / 2);
    const sdy = Math.abs(p.y - (h.y0 + h.y1) / 2);
    const sD = sdx <= hw && sdy <= hh ? sdx + sdy : Infinity;

    const l = groupLenBox();
    const lw = Math.max(HANDLE_W, HANDLE_HIT_MIN) / 2;
    const ldx = Math.abs(p.x - (l.x0 + l.x1) / 2);
    const ldy = Math.max(0, l.y0 - p.y, p.y - l.y1); // 縦は四角の範囲内なら0
    const lD = ldx <= lw && ldy <= HANDLE_HIT_MIN / 4 ? ldx + ldy : Infinity;

    if (sD === Infinity && lD === Infinity) return null;
    return { note: groupRefNote(), stretch: sD <= lD };
  }
  let best = null;
  let bestD = Infinity;
  for (const n of roll.selected) {
    const h = handleBox(n);
    const cx = (h.x0 + h.x1) / 2;
    const cy = (h.y0 + h.y1) / 2;
    const hw = Math.max(HANDLE_W, HANDLE_HIT_MIN) / 2;
    const hh = Math.max(rollRowH, HANDLE_HIT_MIN) / 2;
    const dx = Math.abs(p.x - cx);
    const dy = Math.abs(p.y - cy);
    if (dx > hw || dy > hh) continue;
    const d = dx + dy;
    if (d < bestD) { bestD = d; best = n; }
  }
  return best ? { note: best, stretch: false } : null;
}

// 長さ（拍）を音符の分数で（1拍＝1/4）。刻み div で丸めて約分する
function formatLen(lenBeats, div) {
  let num = Math.max(1, Math.round(lenBeats * div / 4));
  let den = div;
  while (num % 2 === 0 && den % 2 === 0) { num /= 2; den /= 2; }
  return den === 1 ? `${num}` : `${num}/${den}`;
}

function notesInRect(r) {
  const q = normRect(r);
  return roll.notes.filter(n => {
    const b = noteBox(n);
    return b.x0 <= q.x1 && b.x1 >= q.x0 && b.y0 <= q.y1 && b.y1 >= q.y0;
  });
}

function noteAtContent(p) {
  return rollHitNote(p.x / rollBeatW, ROLL_MAX_MIDI - Math.floor(p.y / rollRowH));
}

function setSelection(notes) {
  roll.selected = new Set(notes);
  setMoreOpen(false);
}

// more を開いたら copy / delete は隠す（more をもう一度押すと戻る）
function setMoreOpen(open) {
  $('rollMoreRow').hidden = !open;
  for (const act of ['copy', 'delete']) {
    $('rollSelMenu').querySelector(`button[data-act="${act}"]`).hidden = open;
  }
  $('rollMoreBtn').classList.toggle('active', open);
}

// 選択メニュー（選んだノート全体の枠の真ん中上）と paste メニュー（長押しした所）の位置を決める
function placeRollPops() {
  const selMenu = $('rollSelMenu');
  const pasteMenu = $('rollPasteMenu');
  const onMidi = document.body.classList.contains('tab-midi');
  const display = $('display');
  const d = display.getBoundingClientRect();
  const c = rollCanvas.getBoundingClientRect();
  const offX = c.left - d.left + ROLL_KEYS_W - rollScroll.scrollLeft;
  const offY = c.top - d.top + ROLL_HEADER_H - rollScroll.scrollTop;

  const put = (el, cx, top, bottom) => {
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    let y = top - h - 6;
    if (y < 4) y = bottom + 6; // 上に入らなければ下に
    el.style.left = `${Math.max(4, Math.min(d.width - w - 4, cx - w / 2))}px`;
    el.style.top = `${Math.max(4, Math.min(d.height - h - 4, y))}px`;
  };

  const showSel = onMidi && roll.selected.size > 0 && !roll.selRect && !roll.moving;
  selMenu.hidden = !showSel;
  if (showSel) {
    const b = selBounds();
    // 下に出すときは枠の右下角のハンドルに重ならないよう、その分下げる
    const pad = useGroupHandle() ? GROUP_HANDLE_H / 2 : 0;
    put(selMenu, offX + (b.x0 + b.x1) / 2, offY + b.y0, offY + b.y1 + pad);
  }

  const showPaste = onMidi && !!roll.pasteAt && !!roll.clipboard;
  pasteMenu.hidden = !showPaste;
  if (showPaste) put(pasteMenu, offX + roll.pasteAt.x, offY + roll.pasteAt.y, offY + roll.pasteAt.y);
}

(() => {
  let g = null; // { id, x, y, t, timer, phase: 'wait' | 'select' | 'resize', closedPop }

  // 長さ調整を終える（変わっていれば履歴・保存。次に置くノートの長さもこれに合わせる）
  const finishResize = (cur) => {
    roll.resizing = null;
    if (!cur.pushed) {
      rollDraw();
      return;
    }
    if (!cur.stretch) roll.lastLen = cur.note.len; // 枠ごと伸び縮みさせたときは次に置く長さは変えない
    const endBeat = Math.max(...[...cur.orig.keys()].map(n => n.start + n.len));
    if (endBeat > rollBars() * 4) {
      $('rollBars').value = Math.min(256, Math.ceil(endBeat / 4));
      rollResize();
    }
    rollChanged();
  };

  // 移動を終える。動かさずに離したらそのノートを選ぶだけ
  const finishMove = (cur) => {
    roll.moving = false;
    if (!cur.pushed) {
      setSelection([cur.note]);
      rollDraw();
      return;
    }
    roll.notes.sort((a, b) => a.start - b.start || b.midi - a.midi);
    const endBeat = Math.max(...[...cur.orig.keys()].map(n => n.start + n.len));
    if (endBeat > rollBars() * 4) {
      $('rollBars').value = Math.min(256, Math.ceil(endBeat / 4));
      rollResize();
    }
    rollChanged();
  };

  const cancel = () => {
    if (!g) return;
    clearTimeout(g.timer);
    if (g.phase === 'resize' || g.phase === 'move') {
      const cur = g;
      g = null;
      if (cur.phase === 'resize') finishResize(cur);
      else finishMove(cur);
      return;
    }
    const wasSelecting = g.phase === 'select';
    g = null;
    if (wasSelecting) {
      roll.selRect = null;
      rollDraw();
    }
  };

  const onLongPress = () => {
    if (!g || rollPinch) return;
    const rect = rollCanvas.getBoundingClientRect();
    // 鍵盤・ルーラーの上では範囲選択しない
    if (g.x - rect.left < ROLL_KEYS_W || g.y - rect.top < ROLL_HEADER_H) return;
    navigator.vibrate?.(15);
    try { rollCanvas.setPointerCapture(g.id); } catch (_) { /* noop */ }
    const p = toContent(g.x, g.y);

    g.phase = 'select';
    roll.selRect = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
    roll.pasteAt = null;
    rollDraw();
  };

  rollCanvas.addEventListener('contextmenu', (e) => e.preventDefault());

  rollCanvas.addEventListener('pointerdown', (e) => {
    if (rollPinch || (e.pointerType === 'mouse' && e.button !== 0)) return;
    cancel();

    // 鍵盤は触れた瞬間に鳴らす（スクロールはそのままできる）
    {
      const rect = rollCanvas.getBoundingClientRect();
      const vx = e.clientX - rect.left;
      const vy = e.clientY - rect.top;
      if (vx < ROLL_KEYS_W && vy >= ROLL_HEADER_H) {
        const midi = ROLL_MAX_MIDI - Math.floor((vy - ROLL_HEADER_H + rollScroll.scrollTop) / rollRowH);
        if (midi >= ROLL_MIN_MIDI && midi <= ROLL_MAX_MIDI) previewNote(midi);
        return;
      }
    }
    // 開いていた paste メニューは触ったら閉じる（このタップではノートを置かない）
    const closedPop = !!roll.pasteAt;
    if (closedPop) {
      roll.pasteAt = null;
      placeRollPops();
    }

    // 選んだノートの右横の四角を掴んだら長さ調整
    const p0 = toContent(e.clientX, e.clientY);
    const handleHit = p0.x >= 0 && p0.y >= 0 ? handleAtContent(p0) : null;
    if (handleHit) {
      const handleNote = handleHit.note;
      g = {
        id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now(), phase: 'resize',
        note: handleNote, startX: p0.x, pushed: false,
        orig: new Map([...roll.selected].map(n => [n, n.len]))
      };
      if (handleHit.stretch) {
        // 枠の ←→ は、枠の左端を軸に選択全体を時間方向に伸び縮みさせる（位置も長さも同じ倍率）
        const sel = [...roll.selected];
        const s0 = Math.min(...sel.map(n => n.start));
        const span = Math.max(...sel.map(n => n.start + n.len)) - s0;
        g.stretch = { s0, span, starts: new Map(sel.map(n => [n, n.start])) };
      }
      roll.resizing = { note: handleNote, stretch: g.stretch ? { span: g.stretch.span, k: 1 } : null };
      try { rollCanvas.setPointerCapture(e.pointerId); } catch (_) { /* noop */ }
      rollDraw();
      return;
    }

    // ノートに触れたらすぐ移動（選択中のノートを掴んだら選択ごと）。動かさずに離したらそのノートを選ぶ
    const hit = roll.mode === 'place' && p0.x >= 0 && p0.y >= 0 ? noteAtContent(p0) : null;
    if (hit) {
      const group = roll.selected.has(hit) ? [...roll.selected] : [hit];
      setSelection(group);
      g = {
        id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now(), closedPop,
        phase: 'move', note: hit, startX: p0.x, startY: p0.y, pushed: false, dBeat: 0, dMidi: 0,
        orig: new Map(group.map(n => [n, { start: n.start, midi: n.midi }])),
        minStart: Math.min(...group.map(n => n.start)),
        maxEnd: Math.max(...group.map(n => n.start + n.len)),
        minMidi: Math.min(...group.map(n => n.midi)),
        maxMidi: Math.max(...group.map(n => n.midi))
      };
      roll.moving = true;
      try { rollCanvas.setPointerCapture(e.pointerId); } catch (_) { /* noop */ }
      previewNote(hit.midi);
      rollDraw();
      return;
    }

    g = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now(), phase: 'wait', closedPop };
    g.timer = setTimeout(onLongPress, LONG_PRESS_MS);
  });

  rollCanvas.addEventListener('pointermove', (e) => {
    if (!g || g.id !== e.pointerId) return;

    if (g.phase === 'move') {
      // 端に寄せたらスクロール
      const r = rollScroll.getBoundingClientRect();
      const E = 28;
      if (e.clientX < r.left + ROLL_KEYS_W + E) rollScroll.scrollLeft -= 12;
      else if (e.clientX > r.right - E) rollScroll.scrollLeft += 12;
      if (e.clientY < r.top + ROLL_HEADER_H + E) rollScroll.scrollTop -= 10;
      else if (e.clientY > r.bottom - E) rollScroll.scrollTop += 10;

      const p = toContent(e.clientX, e.clientY);
      if (!g.pushed && Math.hypot(p.x - g.startX, p.y - g.startY) < MOVE_SLOP) return;

      // 掴んだノートの頭をグリッドに合わせ、ほかのノートも同じだけ動かす。音は1行ずつ
      const spb = rollStepsPerBeat();
      const o = g.orig.get(g.note);
      let dBeat = Math.round((o.start + (p.x - g.startX) / rollBeatW) * spb) / spb - o.start;
      dBeat = Math.min(Math.max(dBeat, -g.minStart), 256 * 4 - g.maxEnd);
      let dMidi = -Math.round((p.y - g.startY) / rollRowH);
      dMidi = Math.min(Math.max(dMidi, ROLL_MIN_MIDI - g.minMidi), ROLL_MAX_MIDI - g.maxMidi);
      if (Math.abs(dBeat - g.dBeat) < 1e-9 && dMidi === g.dMidi) return;

      if (!g.pushed) {
        rollPushUndo();
        g.pushed = true;
      }
      for (const [n, q] of g.orig) {
        n.start = q.start + dBeat;
        n.midi = q.midi + dMidi;
      }
      if (dMidi !== g.dMidi) previewNote(g.note.midi);
      g.dBeat = dBeat;
      g.dMidi = dMidi;
      rollDraw();
      return;
    }

    if (g.phase === 'resize') {
      // 右端に寄せたら横にスクロール
      const r = rollScroll.getBoundingClientRect();
      if (e.clientX > r.right - 28) rollScroll.scrollLeft += 12;
      else if (e.clientX < r.left + ROLL_KEYS_W + 28) rollScroll.scrollLeft -= 12;

      const px = toContent(e.clientX, e.clientY).x - g.startX;
      if (!g.pushed && Math.abs(px) < 3) return;

      const step = 4 / rollLenDiv();

      if (g.stretch) {
        // 枠の長さを刻みに合わせ、その倍率で各ノートの位置（枠の左端から）と長さを伸び縮みさせる
        const st = g.stretch;
        const maxSpan = 256 * 4 - st.s0;
        const span = Math.min(maxSpan, Math.max(step, Math.round((st.span + px / rollBeatW) / step) * step));
        const k = span / st.span;
        if (!g.pushed) {
          if (Math.abs(k - 1) < 1e-9) return;
          rollPushUndo();
          g.pushed = true;
        }
        for (const [n, l] of g.orig) {
          n.start = st.s0 + (st.starts.get(n) - st.s0) * k;
          n.len = l * k;
        }
        roll.resizing.stretch = { span, k };
        rollDraw();
        return;
      }

      // 掴んだノートの長さを刻みに合わせ、ほかの選択中ノートも同じだけ伸び縮みさせる
      const l0 = g.orig.get(g.note);
      const target = Math.max(step, Math.round((l0 + px / rollBeatW) / step) * step);
      const delta = target - l0;
      if (!g.pushed) {
        if (Math.abs(target - g.note.len) < 1e-9) return;
        rollPushUndo();
        g.pushed = true;
      }
      for (const [n, l] of g.orig) n.len = n === g.note ? target : Math.max(step, l + delta);
      rollDraw();
      return;
    }

    if (g.phase === 'wait') {
      // 長押しの前に動いたらスクロール
      if (Math.hypot(e.clientX - g.x, e.clientY - g.y) > MOVE_SLOP) {
        clearTimeout(g.timer);
        g = null;
      }
      return;
    }

    // 端に寄せたらスクロールして範囲を広げる
    const r = rollScroll.getBoundingClientRect();
    const E = 28;
    if (e.clientX < r.left + ROLL_KEYS_W + E) rollScroll.scrollLeft -= 12;
    else if (e.clientX > r.right - E) rollScroll.scrollLeft += 12;
    if (e.clientY < r.top + ROLL_HEADER_H + E) rollScroll.scrollTop -= 10;
    else if (e.clientY > r.bottom - E) rollScroll.scrollTop += 10;

    const p = toContent(e.clientX, e.clientY);
    roll.selRect.x1 = p.x;
    roll.selRect.y1 = p.y;
    rollDraw();
  });

  // 範囲を引いている間は、指を動かしてもスクロールさせない
  rollCanvas.addEventListener('touchmove', (e) => {
    if (g?.phase === 'select' || g?.phase === 'resize' || g?.phase === 'move') e.preventDefault();
  }, { passive: false });

  // 2本目の指が来たら（ピンチ）長押しをやめる
  rollScroll.addEventListener('touchstart', (e) => {
    if (e.touches.length >= 2) cancel();
  }, { passive: true });

  rollCanvas.addEventListener('pointercancel', cancel);

  rollCanvas.addEventListener('pointerup', (e) => {
    if (!g || g.id !== e.pointerId) return;
    clearTimeout(g.timer);
    const cur = g;
    g = null;

    if (cur.phase === 'resize') {
      finishResize(cur);
      return;
    }

    if (cur.phase === 'move') {
      finishMove(cur);
      return;
    }

    if (cur.phase === 'select') {
      const dragged = Math.hypot(e.clientX - cur.x, e.clientY - cur.y) > MOVE_SLOP;
      const rect = roll.selRect;
      roll.selRect = null;

      if (dragged) {
        setSelection(notesInRect(rect));
      } else {
        const p = { x: rect.x0, y: rect.y0 };
        const hit = noteAtContent(p);
        if (hit) {
          setSelection([hit]);
        } else {
          setSelection([]);
          if (roll.clipboard) roll.pasteAt = p;
        }
      }
      rollDraw();
      return;
    }

    if (rollPinch || performance.now() - rollPinchEndAt < 300) return;
    if (performance.now() - cur.t >= 600) return;
    if (cur.closedPop) return;

    // 選択中にタップしたら選択を外すだけ（置くモードでほかのノートをタップしたらそのノートを選ぶ）
    if (roll.selected.size) {
      if (roll.mode === 'place' && noteAtContent(toContent(e.clientX, e.clientY))) {
        rollTap(e.clientX, e.clientY);
        return;
      }
      setSelection([]);
      rollDraw();
      return;
    }

    rollTap(e.clientX, e.clientY);
  });
})();

// ---- 選択メニュー（copy / delete / more）と paste ----
function shiftSelection(d) {
  const sel = [...roll.selected];
  if (!sel.length) return;
  if (sel.some(n => n.midi + d < ROLL_MIN_MIDI || n.midi + d > ROLL_MAX_MIDI)) {
    log('音域（C1〜C10）の外に出るので移動できません');
    return;
  }
  rollPushUndo();
  for (const n of sel) n.midi += d;
  roll.notes.sort((a, b) => a.start - b.start || b.midi - a.midi);
  previewNote(Math.max(...sel.map(n => n.midi)));
  rollChanged();
}

$('rollSelMenu').addEventListener('click', (e) => {
  const act = e.target.closest('button[data-act]')?.dataset.act;
  if (!act) return;
  const sel = [...roll.selected];

  if (act === 'copy') {
    // 最初の音（一番早い・同時なら一番高い音）からの相対位置で覚える
    const sorted = sel.slice().sort((a, b) => a.start - b.start || b.midi - a.midi);
    const first = sorted[0];
    if (!first) return;
    roll.clipboard = sorted.map(n => ({
      ds: n.start - first.start, dm: n.midi - first.midi, len: n.len, flip: !!n.flip, chop: hasVid(n) ? n.chop : null
    }));
    log(`ノートをコピー: ${sorted.length}個（空いた所を長押しして離すと貼り付け）`);
    setSelection([]);
    rollDraw();
  } else if (act === 'delete') {
    rollPushUndo();
    roll.notes = roll.notes.filter(n => !roll.selected.has(n));
    setSelection([]);
    rollChanged();
  } else if (act === 'more') {
    setMoreOpen($('rollMoreRow').hidden);
    placeRollPops();
  } else if (act === 'octUp') {
    shiftSelection(12);
  } else if (act === 'octDown') {
    shiftSelection(-12);
  } else if (act === 'semiUp') {
    shiftSelection(1);
  } else if (act === 'semiDown') {
    shiftSelection(-1);
  } else if (act === 'selectAll') {
    roll.selected = new Set(roll.notes);
    rollDraw();
  } else if (act === 'insertVid') {
    // ポップアップ（#insertVidPanel）は data-popup で開く。中身の一覧をここで作る
    renderInsertVidList();
  }
});

// ---- insert vid: 選んだノートに動画（チョップ）を入れる ----
function renderInsertVidList() {
  const list = $('insertVidList');
  list.textContent = '';

  const names = getChopNames();
  const sel = [...roll.selected];
  const items = names.map((name, k) => ({ k, name }));
  items.push({ k: null, name: 'なし（外す）' });

  for (const { k, name } of items) {
    const b = document.createElement('button');
    b.type = 'button';
    const on = sel.length > 0 && sel.every(n => (k === null ? !hasVid(n) : n.chop === k));
    b.className = on ? 'active' : '';
    b.innerHTML = `<span class="vid-dot"${k === null ? '' : ` style="background:${vidColor(k)}"`}></span><b></b>`;
    b.querySelector('b').textContent = name;
    b.addEventListener('click', () => insertVid(k));
    list.appendChild(b);
  }
}

function insertVid(k) {
  const sel = [...roll.selected];
  if (!sel.length) {
    closeMenu();
    return;
  }

  rollPushUndo();
  for (const n of sel) n.chop = k;

  // 入れたら割り当てもピアノロールの指定どおりに
  if (k !== null) $('chopMode').value = 'manual';
  const names = getChopNames();
  log(k === null ? `動画を外しました（${sel.length}ノート）` : `${names[k] ?? `vid${k + 1}`} を入れました（${sel.length}ノート）`);
  if (k !== null && names.length < 2) log('動画（チョップ）が1つだけなので、全部のノートでそれが使われます。CHOPタブの動画の選択から＋追加できます');
  closeMenu();
  rollChanged();
}

// コピーしたノートの最初の音を、長押しした所（マスに合わせる）に置く
$('rollPasteMenu').addEventListener('click', (e) => {
  if (!e.target.closest('button[data-act="paste"]') || !roll.clipboard || !roll.pasteAt) return;
  const spb = rollStepsPerBeat();
  const start0 = Math.floor((roll.pasteAt.x / rollBeatW) * spb + 1e-9) / spb;
  const midi0 = ROLL_MAX_MIDI - Math.floor(roll.pasteAt.y / rollRowH);
  roll.pasteAt = null;

  rollPushUndo();
  const added = [];
  for (const c of roll.clipboard) {
    const start = start0 + c.ds;
    const midi = midi0 + c.dm;
    if (start < 0 || midi < ROLL_MIN_MIDI || midi > ROLL_MAX_MIDI) continue;
    if (roll.notes.some(n => n.midi === midi && Math.abs(n.start - start) < 1e-6)) continue;
    const note = { start, len: c.len, midi, flip: c.flip, chop: c.chop };
    roll.notes.push(note);
    added.push(note);
  }
  roll.notes.sort((a, b) => a.start - b.start || b.midi - a.midi);

  // はみ出したら小節を増やす
  if (added.length) {
    const endBeat = Math.max(...added.map(n => n.start + n.len));
    if (endBeat > rollBars() * 4) {
      $('rollBars').value = Math.min(256, Math.ceil(endBeat / 4));
      rollResize();
    }
    previewNote(midi0);
  }
  setSelection(added);
  rollChanged();
});

// スクロールイベントは1コマに何度も来るので、描き直しは次の描画タイミングに1回だけにまとめる
let rollScrollRaf = 0;

rollScroll.addEventListener('scroll', () => {
  if (rollScrollRaf) return;
  rollScrollRaf = requestAnimationFrame(() => {
    rollScrollRaf = 0;
    rollDraw();
  });
}, { passive: true });

// タブが隠れている間は幅0なので、MIDI編集タブを開いたら大きさを測り直して描く
document.addEventListener('tabchange', (e) => {
  if (e.detail?.tab === 'midi') rollResize();
});
window.addEventListener('resize', () => rollResize());

const ROLL_MODE_BUTTONS = { place: 'rollModePlace', flip: 'rollModeFlip' };

function setRollMode(mode) {
  roll.mode = mode;

  for (const [m, id] of Object.entries(ROLL_MODE_BUTTONS)) {
    $(id).classList.toggle('active', m === mode);
  }
}

for (const [m, id] of Object.entries(ROLL_MODE_BUTTONS)) {
  $(id).addEventListener('click', () => {
    if (m === 'flip' && roll.selected.size) {
      toggleFlipOfSelection();
      return;
    }
    setRollMode(m);
  });
}

// 選択中のノートを含む和音（同じ開始位置）の反転指定を切り替える。全部指定済みなら外す
function toggleFlipOfSelection() {
  const starts = [...roll.selected].map(n => n.start);
  const inSel = (n) => starts.some(st => Math.abs(n.start - st) < 1e-6);
  const next = ![...roll.selected].every(n => n.flip);
  rollPushUndo();
  for (const n of roll.notes) if (inSel(n)) n.flip = next;
  if (next) setSwitchStyle('manual');
  rollChanged();
}

// 動画（チョップ）を消したら、それを入れていたノートは「なし」に、後ろの番号は1つ詰める
document.addEventListener('chopschange', (e) => {
  const removed = e.detail?.removed ?? -1;
  if (removed < 0) {
    rollDraw();
    return;
  }
  for (const n of roll.notes) {
    if (!hasVid(n)) continue;
    if (n.chop === removed) n.chop = null;
    else if (n.chop > removed) n.chop -= 1;
  }
  rollChanged();
});

$('rollPlay').addEventListener('click', () => rollPlay());

$('rollUndo').addEventListener('click', () => {
  const prev = roll.undo.pop();
  if (prev == null) return;
  roll.redo.push(JSON.stringify(roll.notes));
  roll.notes = JSON.parse(prev);
  rollChanged();
});

$('rollRedo').addEventListener('click', () => {
  const next = roll.redo.pop();
  if (next == null) return;
  roll.undo.push(JSON.stringify(roll.notes));
  roll.notes = JSON.parse(next);
  rollChanged();
});

// 最初に戻す（再生中なら止める）
$('rollRewind').addEventListener('click', () => {
  rollStop();
  rollScroll.scrollLeft = 0;
  rollDraw();
});

// 小節数（再生バーの − / ＋）。ノートがある所より短くはしない
function changeBars(d) {
  const lastEnd = roll.notes.length ? Math.max(...roll.notes.map(n => n.start + n.len)) : 0;
  const min = Math.max(1, Math.ceil(lastEnd / 4 - 1e-9));
  const next = Math.min(256, Math.max(min, rollBars() + d));
  if (next === rollBars()) {
    if (d < 0) log(`ノートが${min}小節目まであるので、これより短くできません`);
    return;
  }
  $('rollBars').value = next;
  rollResize();
  rollSave();
  rollUpdateInfo();
}

$('rollBarsDown').addEventListener('click', () => changeBars(-1));
$('rollBarsUp').addEventListener('click', () => changeBars(1));

// 読み込んだMIDIの指定トラック（複数可）をピアノロールに取り込む。取り込んだら true
function importMidiToRoll(indices = null) {
  const targetIndices = (Array.isArray(indices) && indices.length)
    ? indices
    : (state.selectedTracks.length ? state.selectedTracks : [Number($('trackSelect').value || 0)]);
  const tracks = targetIndices
    .map(i => state.currentMidi?.tracks?.[i])
    .filter(t => t?.notes?.length);
  const ppq = state.currentMidi?.header?.ppq || 480;

  if (!tracks.length) {
    alert('選択中のトラックにノートがありません');
    return false;
  }

  if (roll.notes.length && !confirm('今のピアノロールを置き換えますか？（元に戻すで戻せます）')) return false;

  rollPushUndo();
  roll.selected.clear();
  // MIDIのノートには反転の指定がないので、反転スタイルは「全ノート」に戻す
  setSwitchStyle('alternate');

  const bpm = state.currentMidi.header?.tempos?.[0]?.bpm;
  if (Number.isFinite(bpm)) setRollBpm(Math.round(bpm * 100) / 100, false);

  const mergedNotes = mergeMidiTrackNotes(tracks);
  roll.notes = mergedNotes
    .filter(n => n.midi >= ROLL_MIN_MIDI && n.midi <= ROLL_MAX_MIDI)
    .map(n => ({
      start: n.ticks / ppq,
      len: Math.max(1 / 16, n.durationTicks / ppq),
      midi: n.midi,
      flip: false,
      chop: null
    }))
    .sort((a, b) => a.start - b.start || b.midi - a.midi);

  const endBeat = Math.max(...roll.notes.map(n => n.start + n.len), 4);
  $('rollBars').value = Math.min(256, Math.ceil(endBeat / 4));

  if (tracks.length === 1) {
    const idx = targetIndices[0];
    const nameLabel = tracks[0].name ? `（${tracks[0].name}）` : '';
    log(`ピアノロールに読み込み: トラック${idx}${nameLabel} / ${roll.notes.length}ノート（範囲外の音は除外）`);
  } else {
    log(`ピアノロールに読み込み: ${tracks.length}トラック統合（トラック${targetIndices.join(', ')}） / ${roll.notes.length}ノート（範囲外の音は除外）`);
  }
  rollResize();
  rollChanged();
  return true;
}

// 入力元をピアノロールに切り替え、一番低い音のあたりが見えるようにする
function showRoll() {
  if (roll.notes.length) {
    const top = Math.max(...roll.notes.map(n => n.midi));
    rollScroll.scrollTop = Math.max(0, (ROLL_MAX_MIDI - top) * rollRowH - 40);
    rollScroll.scrollLeft = 0;
    rollDraw();
  }

  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// TRACK パネル内で選択中（読み込み確定前）のトラック番号
let pendingTracks = new Set();

function syncPendingFromState() {
  const valid = (state.selectedTracks || []).filter(i => state.currentMidi?.tracks?.[i]?.notes?.length);
  pendingTracks = new Set(valid);
  markTrack();
}

function scrollTrackListToActive() {
  requestAnimationFrame(() => {
    $('trackList').querySelector('button.active')?.scrollIntoView({ block: 'nearest' });
  });
}

// MIDIを読み込んだら、ノートがあるトラックが1本だけならそのままロールに取り込み、
// 複数本あるときは TRACK パネルを自動で開いて（複数統合も含めて）選ばせる
document.addEventListener('midiloaded', () => {
  buildTrackList();
  const noteTracks = (state.currentMidi?.tracks || []).filter(t => t.notes?.length);
  if (noteTracks.length <= 1) {
    if (importMidiToRoll(state.selectedTracks)) showRoll();
  } else {
    syncPendingFromState();
    openPopup('trackPanel');
    scrollTrackListToActive();
  }
});

function buildTrackList() {
  const list = $('trackList');
  list.innerHTML = '';
  const ppq = state.currentMidi?.header?.ppq || 480;
  state.currentMidi?.tracks?.forEach((track, i) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.track = String(i);
    const check = document.createElement('span');
    check.className = 'track-check';
    check.setAttribute('aria-hidden', 'true');
    check.innerHTML = '<svg viewBox="0 0 16 16"><path d="M3 8.5l3.5 3.5L13 4.5"/></svg>';
    const title = document.createElement('b');
    title.textContent = `${i}: ${track.name || '名前なし'}`;
    const detail = document.createElement('small');
    detail.textContent = formatTrackDetail(track, ppq);
    btn.append(check, title, detail);
    btn.disabled = !track.notes?.length;
    list.appendChild(btn);
  });
  syncPendingFromState();
}

// トラック一覧を開いたとき、現在選んでいるトラックを反映して見える位置へスクロールする
$('trackBtn').addEventListener('click', () => {
  syncPendingFromState();
  scrollTrackListToActive();
});

function markTrack() {
  for (const btn of $('trackList').querySelectorAll('button')) {
    const on = pendingTracks.has(Number(btn.dataset.track));
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }

  const applyBtn = $('trackApplyBtn');
  const indices = [...pendingTracks].sort((a, b) => a - b);
  const tracks = indices.map(i => state.currentMidi?.tracks?.[i]).filter(t => t?.notes?.length);
  if (!tracks.length) {
    applyBtn.disabled = true;
    applyBtn.textContent = 'トラックを選んでください';
    return;
  }

  const ppq = state.currentMidi?.header?.ppq || 480;
  const detail = formatNotesDetail(mergeMidiTrackNotes(tracks), ppq);
  applyBtn.disabled = false;
  applyBtn.textContent = `読み込む（${tracks.length}トラック / ${detail}）`;
}

// トラックをタップして選択・解除を切り替え（複数選択して統合読み込みできる）
$('trackList').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-track]');
  if (!btn || btn.disabled) return;
  const idx = Number(btn.dataset.track);
  if (pendingTracks.has(idx)) pendingTracks.delete(idx);
  else pendingTracks.add(idx);
  markTrack();
});

$('trackSelectAll').addEventListener('click', () => {
  pendingTracks.clear();
  state.currentMidi?.tracks?.forEach((track, i) => {
    if (track.notes?.length) pendingTracks.add(i);
  });
  markTrack();
});

$('trackClearAll').addEventListener('click', () => {
  pendingTracks.clear();
  markTrack();
});

// 選んだトラック（複数なら統合）をロールに取り込む（元に戻すで戻せる）
$('trackApplyBtn').addEventListener('click', () => {
  const indices = [...pendingTracks].sort((a, b) => a - b);
  if (!indices.length) return;
  if (importMidiToRoll(indices)) {
    state.selectedTracks = indices;
    $('trackSelect').value = String(indices[0]);
    $('trackSelect').dispatchEvent(new Event('change'));
    closeMenu();
    showRoll();
  }
});

// ---- SAVE: ロールを MIDI ファイル（.mid）として書き出す ----
function rollToMidiBlob() {
  const midi = new Midi();
  const ppq = midi.header.ppq;
  midi.header.setTempo(rollBpm());
  midi.header.update?.();
  const track = midi.addTrack();
  track.name = 'piano roll';
  for (const n of roll.notes) {
    if (n.midi < 0 || n.midi > 127) continue; // MIDI規格の範囲外（G9より上）は書けない
    track.addNote({
      midi: n.midi,
      ticks: Math.round(n.start * ppq),
      durationTicks: Math.max(1, Math.round(n.len * ppq)),
      velocity: 0.8
    });
  }
  return new Blob([midi.toArray()], { type: 'audio/midi' });
}

$('midiSaveBtn').addEventListener('click', async () => {
  if (!roll.notes.length) {
    alert('ピアノロールにノートがありません');
    return;
  }
  const blob = rollToMidiBlob();
  const name = `pianoroll_${rollBpm()}bpm.mid`;

  // iOS は共有シートで保存（普通のダウンロードが不安定）
  if (isIOS && typeof File !== 'undefined' && navigator.canShare) {
    const file = new File([blob], name, { type: 'audio/midi' });
    if (navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: name });
        return;
      } catch (err) {
        if (err?.name === 'AbortError') return;
      }
    }
  }

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  log(`MIDIを書き出し: ${name}（${roll.notes.length}ノート）`);
});

// BPM を変えて表示（バーの枠なし表示とポップアップの数字）をそろえる。notify なら描き直して保存
// （読み込み中のモジュール評価からも呼ぶので function 宣言にしておく）
function setRollBpm(v, notify = true) {
  const bpm = Math.min(400, Math.max(20, Math.round(Number(v) * 100) / 100 || 120));
  $('rollBpm').value = bpm;
  $('rollBpmLabel').textContent = bpm;
  $('bpmPanelValue').textContent = bpm;
  // 小節単位の復帰時間など、BPM に合わせて計算し直す所へ知らせる
  document.dispatchEvent(new CustomEvent('bpmchange', { detail: { bpm } }));
  if (!notify) return;
  rollResize();
  rollChanged();

  // 再生中なら今の位置から新しい BPM で鳴らし直す
  if (roll.playing) {
    const beat = Math.max(0, roll.playBeat);
    rollStop();
    rollPlay(beat);
  }
}

// ポップアップの −10 / −1 / +1 / +10（閉じずに続けて押せる）
for (const btn of document.querySelectorAll('[data-bpm-step]')) {
  btn.addEventListener('click', () => setRollBpm(rollBpm() + Number(btn.dataset.bpmStep)));
}
setRollBpm(rollBpm(), false);

// ピアノロール → 生成用ノート（秒）
export function rollToNotes() {
  const spBeat = 60 / rollBpm();

  return roll.notes
    .map(n => ({
      time: n.start * spBeat,
      duration: n.len * spBeat,
      midi: n.midi,
      flip: !!n.flip,
      chop: hasVid(n) ? n.chop : null
    }))
    .sort((a, b) => a.time - b.time);
}

export function getNoteSource() {
  return $('noteSource').value;
}

export function getActiveNotes() {
  return getNoteSource() === 'roll' ? rollToNotes() : state.midiNotes;
}

rollLoad();
rollUpdateInfo();
updateHistoryButtons();

// 初回は中央付近（C4〜C5）を表示
requestAnimationFrame(() => {
  rollResize();
  if (rollScroll.scrollTop === 0) rollScroll.scrollTop = (ROLL_MAX_MIDI - 72) * rollRowH - 40;
});
