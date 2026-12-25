import { $ } from './util.js';
import { CURVE_STEPS, defaultEaseSpec, makeEasing, normalizeEaseSpec } from './easing.js';
import { createEaseButton } from './ease-editor.js';
import { makeScrub } from './scrub.js';

// ---------------------------------------------------------------
// 反転/大島時の動き
// 反転（大島では順⇄逆）が切り替わる瞬間に「開始時のずれ → 元の状態」へイージングで戻す
// イージングは共通のイージングエディタ（ease-editor.js）で決める
// ---------------------------------------------------------------

// 種類ごとの「開始時のずれ」（0 が元の状態。＋−どちらにも動かせる）の既定値・範囲・ラベル
export const EFFECT_TYPES = {
  none: { label: 'ずれ', offset: 0, min: -100, max: 100, unit: '' },
  scale: { label: 'Scale（拡大率のずれ）', offset: 15, min: -90, max: 300, unit: '%' },
  position: { label: 'Position（横）（横幅比。＋で右）', offset: 8, min: -100, max: 100, unit: '%' },
  positionY: { label: 'Position（縦）（高さ比。＋で下）', offset: 8, min: -100, max: 100, unit: '%' },
  rotation: { label: 'Rotate（角度のずれ）', offset: 8, min: -180, max: 180, unit: '°' },
  opacity: { label: '不透明度のずれ（−100 で透明）', offset: -100, min: -100, max: 0, unit: '%' },
  // ぷるぷるは Elastic で揺れながら戻るのが基本なので、選んだら自動で切り替える
  squash: { label: '横伸びのずれ（−で縦に伸びる）', offset: 15, min: -100, max: 200, unit: '%', elastic: true, duration: 0.5 }
};

// ---- イージングとプレビューの設定（この端末に保存） ----
const FX_STORAGE_KEY = 'miditomp4.fxease.v1';
const OLD_CURVE_KEY = 'miditomp4.fxcurve.v1';

// 標準はイーズアウト（以前の「イーズアウト（標準）」と同じ形）
const DEFAULT_FX_EASE = () => defaultEaseSpec('bezier', [{ x: 0.33, y: 1 }, { x: 0.68, y: 1 }]);

const fxStore = { ease: DEFAULT_FX_EASE(), preview: true };

try {
  const saved = JSON.parse(localStorage.getItem(FX_STORAGE_KEY) || 'null');
  if (saved) {
    fxStore.ease = normalizeEaseSpec(saved.ease, DEFAULT_FX_EASE());
    fxStore.preview = saved.preview !== false;
  } else {
    // 以前の手書きイージングがあれば Write に引き継ぐ
    const old = JSON.parse(localStorage.getItem(OLD_CURVE_KEY) || 'null');
    if (Array.isArray(old) && old.length === CURVE_STEPS + 1 && old.every(Number.isFinite)) {
      fxStore.ease.curve = old.slice();
      fxStore.ease.curve[0] = 0;
      fxStore.ease.curve[CURVE_STEPS] = 1;
    }
  }
} catch (_) {
  // 読めなければ初期値
}

function saveFx() {
  try {
    localStorage.setItem(FX_STORAGE_KEY, JSON.stringify(fxStore));
  } catch (_) {
    // 保存できない環境では毎回初期値
  }
}

// 小節単位の長さ（秒）。count 個の 1/div 音符（div=1 なら count 小節）
export function barsToSeconds(count, div, bpm) {
  return count * (4 / div) * 60 / bpm;
}

function currentBpm() {
  const v = Number($('rollBpm')?.value);
  return Number.isFinite(v) && v > 0 ? v : 120;
}

export function readEffectSettings() {
  const type = EFFECT_TYPES[$('fxType')?.value] ? $('fxType').value : 'none';
  const offset = Number($('fxFrom')?.value);
  const mode = ['seconds', 'next', 'bars'].includes($('fxDurationMode')?.value) ? $('fxDurationMode').value : 'seconds';
  const seconds = Number($('fxDuration')?.value);
  const count = Number($('fxBarCount')?.value) || 1;
  const div = Number($('fxBarDiv')?.value) || 4;
  const bpm = currentBpm();

  return {
    type,
    offset: Number.isFinite(offset) ? offset : EFFECT_TYPES[type].offset,
    // seconds: 秒数で指定 / next: 次ノートまで / bars: 小節単位（今の BPM で秒に直す）
    durationMode: mode,
    duration: mode === 'bars'
      ? barsToSeconds(count, div, bpm)
      : Number.isFinite(seconds) && seconds > 0 ? seconds : 0.3,
    bars: { count, div, bpm },
    ease: fxStore.ease
  };
}

export function describeEffect(effect, flips) {
  if (!effect || effect.type === 'none') return '反転/大島時の動き: なし';

  const count = computeEffectTriggers(flips).filter(Boolean).length;
  const until = effect.durationMode === 'next' ? '次ノートまで'
    : effect.durationMode === 'bars'
      ? `${effect.bars.count}×${effect.bars.div === 1 ? '1小節' : `1/${effect.bars.div}`}（BPM ${effect.bars.bpm}・${effect.duration.toFixed(3)}s）`
      : `${effect.duration}s`;

  return `反転/大島時の動き: ${effect.type} ずれ${effect.offset > 0 ? '+' : ''}${effect.offset} / ${until} / ${effect.ease.type}（${count}回）`;
}

// イベントごとに「ここで動きを始めるか」（反転・大島では順⇄逆が切り替わるとき）
export function computeEffectTriggers(flips) {
  return flips.map((f, i) => i > 0 && f !== flips[i - 1]);
}

// amount（1 = 開始時のずれそのまま、0 = 元の状態）から変形を作る。位置と回転は、反転中は向きも鏡写しにする
export function effectTransform(effect, amount, flip) {
  const dir = flip ? -1 : 1;
  const d = (effect.offset / 100) * amount;
  const fx = { sx: 1, sy: 1, dx: 0, dy: 0, rotation: 0, alpha: 1 };

  if (effect.type === 'scale') {
    fx.sx = fx.sy = Math.max(0.01, 1 + d);
  } else if (effect.type === 'squash') {
    // ＋側は横に伸び、行き過ぎて－側に振れたら縦に伸びる。どちらも等倍以上にしかしないので、黒い余白は出ない
    fx.sx = 1 + Math.max(d, 0);
    fx.sy = 1 + Math.max(-d, 0);
  } else if (effect.type === 'position') {
    fx.dx = d * dir;
  } else if (effect.type === 'positionY') {
    // 上下は左右反転と関係ないので鏡写しにしない
    fx.dy = d;
  } else if (effect.type === 'opacity') {
    fx.alpha = Math.min(1, Math.max(0, 1 + d));
  } else if (effect.type === 'rotation') {
    fx.rotation = effect.offset * amount * dir;
  }

  return fx;
}

// エンコーダ共通: startEvent(i) → フレームごとに next(flip) で変形を受け取る（null は元のまま）
export function createEffectTimeline({ effect, flips, fps, noteFrames = [] }) {
  const active = effect && effect.type !== 'none';
  const triggers = active ? computeEffectTriggers(flips) : [];
  const fixedFrames = active ? Math.max(1, Math.round(effect.duration * fps)) : 0;
  const ease = active ? makeEasing(effect.ease, true) : null;

  // 最後に動きを始めてからのフレーム数。短いノートが続いても途中から引き継ぐ
  let elapsed = Infinity;
  let totalFrames = fixedFrames;

  return {
    startEvent(i) {
      if (!active || !triggers[i]) return;

      elapsed = 0;
      // 「次ノートまで」: 動きを始めたノートの長さ（次のノートの頭）で戻りきる
      totalFrames = effect.durationMode === 'next' ? Math.max(1, noteFrames[i] || fixedFrames) : fixedFrames;
    },

    next(flip) {
      if (!active || elapsed >= totalFrames) {
        elapsed++;
        return null;
      }

      // 1 = 開始時のずれそのまま、0 = 元の状態
      const amount = 1 - ease(elapsed / totalFrames);
      elapsed++;
      return effectTransform(effect, amount, flip);
    }
  };
}

// 1フレーム描画（反転＋動き）。fx が null なら従来どおりの描き方
// blend（{ image, alpha }）があれば、同じ変形のまま次のフレームを alpha で重ねる（フレーム補間）
export function drawSourceFrame(ctx, source, flip, width, height, fx, blend = null) {
  ctx.save();

  if (fx) {
    // 縮小・回転・半透明ではみ出た部分は黒にする
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, width, height);

    const cx = width / 2;
    const cy = height / 2;

    ctx.translate(cx + fx.dx * width, cy + fx.dy * height);
    if (fx.rotation) ctx.rotate((fx.rotation * Math.PI) / 180);
    if (fx.sx !== 1 || fx.sy !== 1) ctx.scale(fx.sx, fx.sy);
    ctx.translate(-cx, -cy);
    ctx.globalAlpha = fx.alpha;
  } else {
    ctx.clearRect(0, 0, width, height);
  }

  if (flip) {
    ctx.translate(width, 0);
    ctx.scale(-1, 1);
  }

  ctx.drawImage(source, 0, 0, width, height);

  if (blend) {
    ctx.globalAlpha = (fx ? fx.alpha : 1) * blend.alpha;
    ctx.drawImage(blend.image, 0, 0, width, height);
  }

  ctx.restore();
}


// ---------------------------------------------------------------
// 設定画面: 種類・開始時のずれ（0中心の数値）・復帰時間（秒数 / 次ノートまで / 小節単位）・イージング・プレビュー
// ---------------------------------------------------------------
export function initEffectUI() {
  const typeEl = $('fxType');
  const fromEl = $('fxFrom');
  const labelEl = $('fxFromLabel');
  if (!typeEl || !fromEl) return;

  const modeEl = $('fxDurationMode');
  const durationEl = $('fxDuration');
  const barDivEl = $('fxBarDiv');
  const barCountEl = $('fxBarCount');

  for (const el of [fromEl, durationEl, barCountEl]) makeScrub(el);

  const easeBtn = createEaseButton($('fxEaseBtn'), {
    title: '反転/大島時の動き - イージング',
    get: () => fxStore.ease,
    set: (spec) => {
      fxStore.ease = spec;
      saveFx();
    }
  });

  function syncBars() {
    const info = $('fxBarInfo');
    if (!info) return;
    const sec = barsToSeconds(Number(barCountEl.value) || 1, Number(barDivEl.value) || 4, currentBpm());
    info.textContent = `＝ ${sec.toFixed(3)}秒（BPM ${currentBpm()}）`;
  }

  function sync(resetValue) {
    const def = EFFECT_TYPES[typeEl.value] || EFFECT_TYPES.none;
    if (labelEl) labelEl.textContent = def.label;
    fromEl.min = def.min;
    fromEl.max = def.max;
    fromEl.dataset.unit = def.unit;
    if (resetValue) fromEl.value = def.offset;

    if (resetValue && def.elastic) {
      fxStore.ease = { ...fxStore.ease, type: 'elastic' };
      saveFx();
      easeBtn.render();
    }

    // 揺れが見えるだけの長さを確保する（短いと揺れがコマ落ちして見える）
    if (resetValue && def.duration && Number(durationEl.value) < def.duration) durationEl.value = def.duration.toFixed(2);

    const off = typeEl.value === 'none';
    for (const id of ['fxFrom', 'fxDurationMode', 'fxDuration', 'fxBarDiv', 'fxBarCount', 'fxEaseBtn']) {
      const el = $(id);
      if (el) el.disabled = off;
    }
    $('fxFromRow').hidden = off;

    $('fxSecondsRow').hidden = modeEl.value !== 'seconds';
    $('fxBarsRow').hidden = modeEl.value !== 'bars';
    syncBars();
  }

  typeEl.addEventListener('change', () => sync(true));
  modeEl.addEventListener('change', () => sync(false));
  barDivEl.addEventListener('change', syncBars);
  barCountEl.addEventListener('input', syncBars);
  // BPM を変えたら小節単位の秒数を計算し直す（pianoroll.js が出す）
  document.addEventListener('bpmchange', syncBars);
  sync(false);

  initEffectPreview();
}

// ---------------------------------------------------------------
// 動きのプレビュー（軽い）: 今の設定で、素材の絵（なければ向きの分かる図形）を動かして見せる。
// サブメニューが開いていてプレビューが On の間だけ動かす。反転モードでは1回ごとに左右反転する
// ---------------------------------------------------------------
const PREVIEW_HOLD = 0.6;   // 戻りきってから次に動き出すまで（秒）

function makePlaceholder() {
  const c = document.createElement('canvas');
  c.width = 160;
  c.height = 90;
  const g = c.getContext('2d');
  g.fillStyle = '#2a2a2a';
  g.fillRect(0, 0, 160, 90);
  g.strokeStyle = '#555';
  g.lineWidth = 2;
  g.strokeRect(8, 8, 144, 74);
  // 向きが分かるように右向きの矢印と、左上の丸
  g.fillStyle = '#d6d6d6';
  g.beginPath();
  g.moveTo(52, 38);
  g.lineTo(92, 38);
  g.lineTo(92, 26);
  g.lineTo(116, 45);
  g.lineTo(92, 64);
  g.lineTo(92, 52);
  g.lineTo(52, 52);
  g.closePath();
  g.fill();
  g.beginPath();
  g.arc(26, 26, 7, 0, Math.PI * 2);
  g.fill();
  return c;
}

function initEffectPreview() {
  const canvas = $('fxPreview');
  const onEl = $('fxPreviewOn');
  if (!canvas || !onEl) return;

  let placeholder = null;   // 初めて描くときに作る
  let raf = 0;
  let t0 = 0;

  onEl.checked = fxStore.preview;
  canvas.hidden = !onEl.checked;
  onEl.addEventListener('change', () => {
    fxStore.preview = onEl.checked;
    saveFx();
    canvas.hidden = !onEl.checked;
    start();
  });

  function source() {
    const v = $('rangePreview');
    if (v && v.readyState >= 2 && v.videoWidth) return v;
    if (!placeholder) placeholder = makePlaceholder();
    return placeholder;
  }

  function frame(now) {
    raf = 0;
    if (!onEl.checked || !canvas.clientWidth) return; // 閉じたら止める（開いたら start で再開）

    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(canvas.clientWidth * dpr);
    const h = Math.round(canvas.clientHeight * dpr);
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;

    const effect = readEffectSettings();
    const ctx = canvas.getContext('2d');
    // 次ノートまでは長さがノートで変わるので、プレビューは1拍分で見せる
    const D = Math.max(0.05, effect.durationMode === 'next' ? 60 / currentBpm() : effect.duration);
    const cycle = D + PREVIEW_HOLD;
    const elapsed = (now - t0) / 1000;
    const n = Math.floor(elapsed / cycle);
    const e = elapsed - n * cycle;
    const oshima = $('flipMode')?.value === 'none';
    const flip = !oshima && n % 2 === 1;

    let fx = null;
    if (effect.type !== 'none' && e < D) {
      const amount = 1 - makeEasing(effect.ease, true)(e / D);
      fx = effectTransform(effect, amount, flip);
    }

    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, w, h);
    drawSourceFrame(ctx, source(), flip, w, h, fx);
    if (oshima) {
      ctx.fillStyle = 'rgba(0,0,0,.6)';
      ctx.fillRect(4 * dpr, h - 20 * dpr, 30 * dpr, 16 * dpr);
      ctx.fillStyle = '#eee';
      ctx.font = `${11 * dpr}px system-ui, sans-serif`;
      ctx.textBaseline = 'middle';
      ctx.fillText(n % 2 ? '逆' : '順', 8 * dpr, h - 12 * dpr);
    }

    raf = requestAnimationFrame(frame);
  }

  function start() {
    if (raf || !onEl.checked) return;
    t0 = performance.now();
    raf = requestAnimationFrame(frame);
  }

  // メニューを開いたとき（modes.js が tabchange を出す）に動かし始める
  document.addEventListener('tabchange', start);
}
