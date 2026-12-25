import { EASE_Y_MAX, EASE_Y_MIN } from './easing.js';

// ---------------------------------------------------------------
// イージングのグラフの描画（計算は easing.js、操作は ease-editor.js）
// 1:1 の正方形。中の 0〜1 の正方形を 5×5 のマスで区切り、上下左右に行き過ぎ用の余白を取る
// 横: 時間（0〜1）、縦: 進み具合（0〜1）。(0,0) から (1,1) へ
// ---------------------------------------------------------------
const MARGIN = EASE_Y_MAX - 1;   // 0〜1 の外側の余白（上下左右とも同じ）
const GRID = 5;

export function graphLayout(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const size = Math.max(1, Math.round(canvas.clientWidth * dpr));

  if (canvas.width !== size) canvas.width = size;
  if (canvas.height !== size) canvas.height = size;

  const unit = size / (1 + MARGIN * 2);
  const ox = MARGIN * unit;
  const clampX = t => Math.min(1 + MARGIN, Math.max(-MARGIN, t));
  const clampY = v => Math.min(EASE_Y_MAX, Math.max(EASE_Y_MIN, v));

  return {
    dpr,
    size,
    toX: t => ox + t * unit,
    toY: v => ox + (1 - v) * unit,
    fromX: px => clampX((px - ox) / unit),
    fromY: py => clampY(1 - (py - ox) / unit)
  };
}

function colors() {
  const css = getComputedStyle(document.documentElement);
  const get = (name, fallback) => css.getPropertyValue(name).trim() || fallback;
  return {
    muted: get('--text-muted', '#8c8c8c'),
    border: get('--border', '#2a2a2a'),
    strong: get('--border-strong', '#444'),
    accent: get('--accent', '#d6d6d6'),
    text: get('--text', '#eee')
  };
}

// opts: { fn（t → 進み具合）, handles（[h1, h2] か null）, stroke（描いている最中の指の軌跡）,
//         rawStroke（読み取り前の元の線。薄い点線で出す）, playhead（0〜1。プレビューの今の位置）}
export function drawEaseGraph(canvas, opts) {
  if (!canvas || !canvas.clientWidth) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const L = graphLayout(canvas);
  const c = colors();
  const px = v => v * L.dpr;

  ctx.clearRect(0, 0, L.size, L.size);

  // 5×5 のマス
  ctx.strokeStyle = c.border;
  ctx.lineWidth = px(1);
  ctx.beginPath();
  for (let i = 1; i < GRID; i++) {
    const v = i / GRID;
    ctx.moveTo(L.toX(v), L.toY(0));
    ctx.lineTo(L.toX(v), L.toY(1));
    ctx.moveTo(L.toX(0), L.toY(v));
    ctx.lineTo(L.toX(1), L.toY(v));
  }
  ctx.stroke();

  ctx.strokeStyle = c.strong;
  ctx.strokeRect(L.toX(0), L.toY(1), L.toX(1) - L.toX(0), L.toY(0) - L.toY(1));

  ctx.fillStyle = c.muted;
  ctx.font = `${px(10)}px system-ui, sans-serif`;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'top';
  ctx.fillText('時間 →', L.toX(1), L.toY(0) + px(3));
  ctx.textAlign = 'left';
  ctx.textBaseline = 'bottom';
  ctx.fillText('進み具合 ↑', L.toX(0), L.toY(1) - px(3));

  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  // 読み取る前の元の線（薄い点線）
  if (opts.rawStroke && opts.rawStroke.length > 1) {
    ctx.strokeStyle = c.muted;
    ctx.lineWidth = px(1.5);
    ctx.setLineDash([px(3), px(4)]);
    ctx.beginPath();
    opts.rawStroke.forEach((p, i) => (i ? ctx.lineTo(L.toX(p.x), L.toY(p.y)) : ctx.moveTo(L.toX(p.x), L.toY(p.y))));
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // カーブ（描いている最中は指の軌跡そのもの）
  ctx.strokeStyle = c.accent;
  ctx.lineWidth = px(2.5);
  ctx.beginPath();
  if (opts.stroke) {
    opts.stroke.forEach((p, i) => (i ? ctx.lineTo(L.toX(p.x), L.toY(p.y)) : ctx.moveTo(L.toX(p.x), L.toY(p.y))));
  } else if (opts.fn) {
    const N = 240;
    for (let i = 0; i <= N; i++) {
      const t = i / N;
      const y = L.toY(Math.min(EASE_Y_MAX, Math.max(EASE_Y_MIN, opts.fn(t))));
      if (i) ctx.lineTo(L.toX(t), y);
      else ctx.moveTo(L.toX(t), y);
    }
  }
  ctx.stroke();

  // ハンドル「■---------●」: 端の ■ から ● へ線を引く
  if (opts.handles) {
    const ends = [{ x: 0, y: 0 }, { x: 1, y: 1 }];
    opts.handles.forEach((h, i) => {
      const a = ends[i];
      ctx.strokeStyle = c.text;
      ctx.lineWidth = px(1.2);
      ctx.setLineDash([px(4), px(3)]);
      ctx.beginPath();
      ctx.moveTo(L.toX(a.x), L.toY(a.y));
      ctx.lineTo(L.toX(h.x), L.toY(h.y));
      ctx.stroke();
      ctx.setLineDash([]);

      const s = px(9);
      ctx.fillStyle = c.text;
      ctx.fillRect(L.toX(a.x) - s / 2, L.toY(a.y) - s / 2, s, s);

      ctx.beginPath();
      ctx.arc(L.toX(h.x), L.toY(h.y), px(7), 0, Math.PI * 2);
      ctx.fillStyle = c.accent;
      ctx.fill();
      ctx.strokeStyle = '#000';
      ctx.lineWidth = px(1.5);
      ctx.stroke();
    });
  }

  // プレビューの今の位置
  if (opts.fn && Number.isFinite(opts.playhead)) {
    const t = opts.playhead;
    const v = Math.min(EASE_Y_MAX, Math.max(EASE_Y_MIN, opts.fn(t)));
    ctx.strokeStyle = c.muted;
    ctx.lineWidth = px(1);
    ctx.beginPath();
    ctx.moveTo(L.toX(t), L.toY(EASE_Y_MIN));
    ctx.lineTo(L.toX(t), L.toY(EASE_Y_MAX));
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(L.toX(t), L.toY(v), px(4.5), 0, Math.PI * 2);
    ctx.fillStyle = c.text;
    ctx.fill();
  }
}
