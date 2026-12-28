import { EASE_LABELS, EASE_TYPES, clampHandle, cloneEaseSpec, defaultEaseSpec, describeEaseParams, easeThumbPath, isLinearEase, linearCurve, makeEasing, strokeToCurve } from './easing.js';
import { drawEaseGraph, graphLayout } from './ease-graph.js';

// ---------------------------------------------------------------
// イージングエディタ（AviUtl のカーブエディタ風）。イージングを使う所はすべてこれ1つを使う
// 上から: グラフ（1:1・5×5）→ 種類（Bezier / Elastic / Step / Bounce / Noise / Write）→ Done
// 編集中は下書き（draft）を書き換え、Done で呼び出し元に渡す（×・背景タップは取り消し）
// グラフの下の横のバーで、今の下書きの動きをその場でプレビューする
// ---------------------------------------------------------------
const GRAB_PX = 44;          // ● をつかめる距離（CSS px）
const PREVIEW_RUN = 1.2;     // プレビューで動く時間（秒）
const PREVIEW_HOLD = 0.5;    // 端で止まる時間（秒）

let ui = null;
let draft = null;
let onApply = null;
let fn = null;
let stroke = null;           // Write で描いている最中の指の軌跡
let rawStroke = null;        // Write で最後に描いた元の線（整えた線と見比べる用）
let dragIdx = -1;
let raf = 0;
let t0 = 0;

function build() {
  const backdrop = document.createElement('div');
  backdrop.id = 'easeBackdrop';
  backdrop.hidden = true;

  const panel = document.createElement('div');
  panel.id = 'easeEditor';
  panel.className = 'ease-editor';
  panel.hidden = true;
  panel.setAttribute('role', 'dialog');
  panel.innerHTML = `
    <div class="submenu-head">
      <span class="submenu-title"></span>
      <button type="button" class="submenu-close" aria-label="閉じる"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 4 L16 16 M16 4 L4 16"/></svg></button>
    </div>
    <canvas class="ease-graph" aria-label="イージングのグラフ"></canvas>
    <div class="ease-preview" aria-hidden="true"><span class="ease-preview-dot"></span></div>
    <p class="ease-param"></p>
    <div class="seg ease-types">${EASE_TYPES.map(t => `<button type="button" data-type="${t}">${EASE_LABELS[t]}</button>`).join('')}</div>
    <div class="ease-actions">
      <button type="button" class="ease-linear">直線（一定）</button>
      <button type="button" class="ease-done">Done</button>
    </div>`;

  document.body.append(backdrop, panel);

  ui = {
    backdrop,
    panel,
    title: panel.querySelector('.submenu-title'),
    canvas: panel.querySelector('.ease-graph'),
    dot: panel.querySelector('.ease-preview-dot'),
    param: panel.querySelector('.ease-param'),
    types: panel.querySelector('.ease-types'),
    linear: panel.querySelector('.ease-linear'),
    done: panel.querySelector('.ease-done')
  };

  panel.querySelector('.submenu-close').addEventListener('click', () => close(false));
  backdrop.addEventListener('click', () => close(false));
  ui.done.addEventListener('click', () => close(true));
  ui.linear.addEventListener('click', () => {
    if (!draft) return;
    draft.type = 'bezier';
    draft.handles.bezier = [{ x: 1 / 3, y: 1 / 3 }, { x: 2 / 3, y: 2 / 3 }];
    draft.curve = linearCurve();
    rawStroke = null;
    update();
  });

  ui.types.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-type]');
    if (!btn || !draft) return;
    draft.type = btn.dataset.type;
    rawStroke = null;
    update();
  });

  initGraphInput(ui.canvas);
  window.addEventListener('resize', () => { if (draft) redraw(); });
}

function update() {
  fn = makeEasing(draft);
  for (const b of ui.types.querySelectorAll('button')) b.classList.toggle('active', b.dataset.type === draft.type);
  ui.param.textContent = describeEaseParams(draft);
  ui.canvas.classList.toggle('drawing', draft.type === 'write');
  redraw();
}

function redraw(playhead) {
  drawEaseGraph(ui.canvas, {
    fn,
    handles: draft.type === 'write' ? null : draft.handles[draft.type],
    stroke,
    rawStroke: draft.type === 'write' ? rawStroke : null,
    playhead
  });
}

// その場のプレビュー: 横のバーの点を下書きのイージングで左→右へ動かす（グラフにも今の位置を出す）
function tick(now) {
  if (!draft) return;
  const cycle = PREVIEW_RUN + PREVIEW_HOLD;
  const s = ((now - t0) / 1000) % cycle;
  const t = Math.min(1, s / PREVIEW_RUN);
  const v = Math.min(1.3, Math.max(-0.3, fn(t)));
  ui.dot.style.left = `${v * 100}%`;
  if (!stroke && dragIdx < 0) redraw(t);
  raf = requestAnimationFrame(tick);
}

function pointAt(canvas, e) {
  const rect = canvas.getBoundingClientRect();
  const L = graphLayout(canvas);
  return {
    x: L.fromX((e.clientX - rect.left) * L.dpr),
    y: L.fromY((e.clientY - rect.top) * L.dpr),
    px: e.clientX - rect.left,
    py: e.clientY - rect.top,
    L
  };
}

let lastTapAt = 0;
let lastTapIdx = -1;

function initGraphInput(canvas) {
  canvas.addEventListener('pointerdown', (e) => {
    if (!draft) return;
    e.preventDefault();
    const p = pointAt(canvas, e);

    if (draft.type === 'write') {
      canvas.setPointerCapture?.(e.pointerId);
      stroke = [{ x: p.x, y: p.y }];
      redraw();
      return;
    }

    // 一番近い ● をつかむ
    const handles = draft.handles[draft.type];
    let best = -1;
    let bestD = GRAB_PX;
    handles.forEach((h, i) => {
      const d = Math.hypot(p.L.toX(h.x) / p.L.dpr - p.px, p.L.toY(h.y) / p.L.dpr - p.py);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    if (best < 0) return;

    // 同じ ● をすばやく2回タップしたら、その ● を初期位置へ戻す
    const now = performance.now();
    if (best === lastTapIdx && now - lastTapAt < 350) {
      lastTapAt = 0;
      lastTapIdx = -1;
      handles[best] = { ...defaultEaseSpec().handles[draft.type][best] };
      update();
      return;
    }
    lastTapAt = now;
    lastTapIdx = best;
    dragIdx = best;
    canvas.setPointerCapture?.(e.pointerId);
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!draft) return;
    if (stroke) {
      e.preventDefault();
      const p = pointAt(canvas, e);
      stroke.push({ x: p.x, y: p.y });
      redraw();
      return;
    }
    if (dragIdx < 0) return;
    e.preventDefault();
    const p = pointAt(canvas, e);
    draft.handles[draft.type][dragIdx] = clampHandle(p);
    update();
  });

  const finish = () => {
    if (stroke) {
      const curve = strokeToCurve(stroke);
      // 点を打っただけなら前の形のまま
      if (curve) {
        draft.curve = curve;
        rawStroke = stroke;
      }
      stroke = null;
      update();
    }
    dragIdx = -1;
  };

  canvas.addEventListener('pointerup', finish);
  canvas.addEventListener('pointercancel', finish);
}

function close(apply) {
  if (!ui || !draft) return;
  const result = draft;
  const cb = onApply;
  draft = null;
  onApply = null;
  stroke = null;
  dragIdx = -1;
  cancelAnimationFrame(raf);
  ui.panel.hidden = true;
  ui.backdrop.hidden = true;
  if (apply && cb) cb(result);
}

// spec の写しを編集し、Done で onApply(新しい spec) を呼ぶ
export function openEaseEditor({ title = 'イージング', spec, onApply: cb }) {
  if (!ui) build();
  draft = cloneEaseSpec(spec);
  onApply = cb;
  rawStroke = null;
  ui.title.textContent = title;
  ui.panel.hidden = false;
  ui.backdrop.hidden = false;
  update();
  t0 = performance.now();
  cancelAnimationFrame(raf);
  raf = requestAnimationFrame(tick);
}

// 設定画面に置くボタン（今のカーブの小さい絵と種類名）。タップでエディタを開く
// get(): 今の spec、set(spec): Done で決まった spec を受け取る、label(spec): 名前を変えたいとき
export function createEaseButton(btn, { title, get, set, label }) {
  btn.classList.add('ease-btn');
  btn.innerHTML = '<svg viewBox="0 0 40 40" aria-hidden="true"><rect x="6" y="6" width="28" height="28"/><path/></svg><span class="ease-btn-name"></span><span class="ease-btn-edit">編集</span>';
  const path = btn.querySelector('path');
  const name = btn.querySelector('.ease-btn-name');

  const render = () => {
    const spec = get();
    path.setAttribute('d', easeThumbPath(spec));
    name.textContent = label ? label(spec) : (isLinearEase(spec) ? 'Bezier（直線）' : EASE_LABELS[spec.type]);
  };

  btn.addEventListener('click', () => {
    openEaseEditor({ title, spec: get(), onApply: (s) => { set(s); render(); } });
  });

  render();
  return { render };
}
