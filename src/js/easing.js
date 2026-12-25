// ---------------------------------------------------------------
// イージングの計算（グラフの描画・ハンドル操作とは分けている。描画は ease-graph.js、操作は ease-editor.js）
// どの種類も「時間 t（0〜1）→ 進み具合（0〜1。行き過ぎあり）」の関数になり、t=0 で 0、t=1 で 1 になる。
// 設定（spec）: { type, handles: { 種類: [h1, h2] }, curve }
//   h1 は始点 (0,0) から、h2 は終点 (1,1) から伸びるハンドルの先（●）の位置。
//   Bezier・Noise では3次ベジェの制御点そのもの。Elastic・Step・Bounce では種類ごとの値に読み替える。
//   curve は Write（手書き）の表（CURVE_STEPS + 1 個）
// ---------------------------------------------------------------

export const EASE_TYPES = ['bezier', 'elastic', 'step', 'bounce', 'noise', 'write'];
export const EASE_LABELS = { bezier: 'Bezier', elastic: 'Elastic', step: 'Step', bounce: 'Bounce', noise: 'Noise', write: 'Write' };

// グラフで扱う縦の範囲（0〜1 の外は行き過ぎ）
export const EASE_Y_MIN = -0.35;
export const EASE_Y_MAX = 1.35;

export const CURVE_STEPS = 100;

const DEFAULT_HANDLES = {
  bezier: [{ x: 1 / 3, y: 1 / 3 }, { x: 2 / 3, y: 2 / 3 }],
  elastic: [{ x: 0.25, y: 0.5 }, { x: 0.6, y: 0.7 }],
  step: [{ x: 0.25, y: 0.2 }, { x: 0.4, y: 0.75 }],
  bounce: [{ x: 0.25, y: 0.6 }, { x: 0.7, y: 0.7 }],
  noise: [{ x: 1 / 3, y: 1 / 3 }, { x: 2 / 3, y: 2 / 3 }]
};

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const clamp01 = v => clamp(v, 0, 1);

export function linearCurve() {
  return Array.from({ length: CURVE_STEPS + 1 }, (_, i) => i / CURVE_STEPS);
}

// 種類の既定値。bezier を渡すと Bezier の2つのハンドルをその位置にする
export function defaultEaseSpec(type = 'bezier', bezier = null) {
  const handles = {};
  for (const [k, v] of Object.entries(DEFAULT_HANDLES)) handles[k] = v.map(p => ({ ...p }));
  if (bezier) handles.bezier = bezier.map(p => ({ ...p }));
  return { type: EASE_TYPES.includes(type) ? type : 'bezier', handles, curve: linearCurve() };
}

export function cloneEaseSpec(spec) {
  return JSON.parse(JSON.stringify(spec));
}

// 保存データなどを読み込むとき用。壊れた所は既定値で埋める
export function normalizeEaseSpec(raw, fallback = defaultEaseSpec()) {
  const spec = cloneEaseSpec(fallback);
  if (!raw || typeof raw !== 'object') return spec;

  if (EASE_TYPES.includes(raw.type)) spec.type = raw.type;

  for (const k of Object.keys(DEFAULT_HANDLES)) {
    const h = raw.handles?.[k];
    if (Array.isArray(h) && h.length === 2 && h.every(p => Number.isFinite(p?.x) && Number.isFinite(p?.y))) {
      spec.handles[k] = h.map(p => clampHandle(p));
    }
  }

  if (Array.isArray(raw.curve) && raw.curve.length === CURVE_STEPS + 1 && raw.curve.every(Number.isFinite)) {
    spec.curve = raw.curve.slice();
  }

  return spec;
}

// ハンドルが動ける範囲（横は時間の中、縦は行き過ぎの余白まで）
export function clampHandle(p) {
  return { x: clamp01(p.x), y: clamp(p.y, EASE_Y_MIN, EASE_Y_MAX) };
}

// ---- 各種類の計算 ----

// 3次ベジェ (0,0) - p1 - p2 - (1,1)。x が t になる所の y を返す
function bezierEasing(p1, p2) {
  const ax = 3 * p1.x - 3 * p2.x + 1;
  const bx = 3 * p2.x - 6 * p1.x;
  const cx = 3 * p1.x;
  const ay = 3 * p1.y - 3 * p2.y + 1;
  const by = 3 * p2.y - 6 * p1.y;
  const cy = 3 * p1.y;
  const X = s => ((ax * s + bx) * s + cx) * s;
  const dX = s => (3 * ax * s + 2 * bx) * s + cx;
  const Y = s => ((ay * s + by) * s + cy) * s;

  return t => {
    if (t <= 0) return 0;
    if (t >= 1) return 1;

    // ニュートン法で s を求め、うまくいかなければ二分法
    let s = t;
    for (let i = 0; i < 8; i++) {
      const e = X(s) - t;
      if (Math.abs(e) < 1e-6) return Y(s);
      const d = dX(s);
      if (Math.abs(d) < 1e-6) break;
      s -= e / d;
      if (s < 0 || s > 1) break;
    }

    let lo = 0;
    let hi = 1;
    s = t;
    for (let i = 0; i < 40; i++) {
      s = (lo + hi) / 2;
      const x = X(s);
      if (Math.abs(x - t) < 1e-6) break;
      if (x < t) lo = s;
      else hi = s;
    }
    return Y(s);
  };
}

// Elastic（縦の真ん中を軸に上下）: h1 の高さ＝揺れの強さ、h2 の左右＝揺れの回数・上下＝収まる速さ
function elasticParams([h1, h2]) {
  return {
    amp: clamp01(h1.y) * 2,
    freq: 0.5 + (1 - clamp01(h2.x)) * 6,
    decay: clamp01(1 - h2.y) * 12
  };
}

function elasticEasing(handles) {
  const { amp, freq, decay } = elasticParams(handles);

  // 縦の真ん中（0.5）を軸に上下しながら減衰し、最後は 0.5 に落ち着く。
  // amp=1 で 0 から始まり、amp>1 ならさらに大きく振れる（0 や 1 をはみ出す）
  return t => {
    if (t >= 1) return 0.5;
    const u = Math.max(t, 0);
    const wave = Math.cos(2 * Math.PI * freq * u);
    return 0.5 - 0.5 * amp * (1 - u) * Math.exp(-decay * u) * wave;
  };
}

// Step: h1 の高さ＝段数、h2 の左右＝段の形（左＝なめらか〜右＝カクッと）・上下＝段の偏り
function stepParams([h1, h2]) {
  return {
    steps: 1 + Math.round(clamp01(h1.y) * 15),
    soft: 1 - clamp01(h2.x),
    bias: Math.pow(2, (clamp01(h2.y) - 0.75) * 4)
  };
}

function stepEasing(handles) {
  const { steps, soft, bias } = stepParams(handles);
  const smooth = u => u * u * (3 - 2 * u);

  return t => {
    if (t <= 0) return 0;
    if (t >= 1) return 1;

    const s = Math.pow(t, bias) * steps;
    const i = Math.floor(s);
    if (i >= steps) return 1;

    const f = s - i;
    // 段の真ん中で上がる。soft の幅で、なめらか（全幅＝ゆっくり→速く→ゆっくり）〜一瞬（カクッと）
    let r;
    if (soft < 1e-3) r = f >= 0.5 ? 1 : 0;
    else r = smooth(clamp01((f - (1 - soft) / 2) / soft));
    return (i + r) / steps;
  };
}

// Bounce: 落ちて床（=1）で跳ね返る。h1 の高さ＝跳ね返りの強さ、h2 の左右＝跳ねる回数
function bounceParams([h1, h2]) {
  return {
    restitution: clamp01(h1.y) * 0.85,
    bounces: 1 + Math.round((1 - clamp01(h2.x)) * 7)
  };
}

function bounceEasing(handles) {
  const { restitution: r, bounces } = bounceParams(handles);
  // 高さ1から落ちるのに時間1、跳ね返った k 回目は速さ 2r^k で上がり、時間 2r^k で戻る
  const arcs = [];
  let total = 1;
  for (let k = 1; k <= bounces && r > 0; k++) {
    const v = 2 * Math.pow(r, k);
    arcs.push(v);
    total += v;
  }

  return t => {
    if (t <= 0) return 0;
    if (t >= 1) return 1;

    let tau = t * total;
    if (tau < 1) return tau * tau;
    tau -= 1;

    for (const v of arcs) {
      if (tau < v) return 1 - (v * tau - tau * tau);
      tau -= v;
    }
    return 1;
  };
}

// Noise: Bezier の動きにブザーのような細かい揺れを足す。ハンドルが長いほど強く揺れる
function noiseParams([h1, h2]) {
  const len = Math.hypot(h1.x, h1.y) + Math.hypot(1 - h2.x, 1 - h2.y);
  return { strength: Math.min(2, len) * 0.12 };
}

function hash(i) {
  const s = Math.sin(i * 127.1 + 311.7) * 43758.5453;
  return (s - Math.floor(s)) * 2 - 1;
}

function noiseEasing(handles) {
  const base = bezierEasing(handles[0], handles[1]);
  const { strength } = noiseParams(handles);
  const CELLS = 48;

  return t => {
    if (t <= 0) return 0;
    if (t >= 1) return 1;

    const x = t * CELLS;
    const i = Math.floor(x);
    const f = x - i;
    const w = (1 - Math.cos(Math.PI * f)) / 2;
    const n = hash(i) * (1 - w) + hash(i + 1) * w;
    // 両端は揺らさない（始まりと終わりの値はそのまま）
    return base(t) + strength * 4 * t * (1 - t) * n;
  };
}

export function curveEasing(curve) {
  const n = curve.length - 1;

  return t => {
    if (t <= 0) return curve[0];
    if (t >= 1) return curve[n];

    const x = t * n;
    const i = Math.floor(x);
    const f = x - i;
    return curve[i] * (1 - f) + curve[i + 1] * f;
  };
}

// 設定 → 関数（t → 進み具合）
// forProgress: 実際の動きに使うとき true。Elastic はグラフ上では 0.5 を軸に揺れるが、
// 動きでは終点（1）に落ち着く進み具合にしたいので、2倍して返す
export function makeEasing(spec, forProgress = false) {
  const s = spec || defaultEaseSpec();
  const h = s.handles?.[s.type];

  switch (s.type) {
    case 'elastic': {
      const f = elasticEasing(h);
      return forProgress ? t => f(t) * 2 : f;
    }
    case 'step': return stepEasing(h);
    case 'bounce': return bounceEasing(h);
    case 'noise': return noiseEasing(h);
    case 'write': return curveEasing(s.curve || linearCurve());
    default: return bezierEasing(h[0], h[1]);
  }
}

// Bezier で2つのハンドルが対角線上にある（＝一定の速さ）か
export function isLinearEase(spec) {
  if (!spec || spec.type !== 'bezier') return false;
  return spec.handles.bezier.every(p => Math.abs(p.x - p.y) < 0.01);
}

// 今のハンドルが何を表しているか（エディタの下に出す）
export function describeEaseParams(spec) {
  const h = spec.handles?.[spec.type];
  const f2 = v => v.toFixed(2);

  switch (spec.type) {
    case 'elastic': {
      const p = elasticParams(h);
      return `■→● 揺れの強さ ${f2(p.amp)} ／ ●←■ 揺れの回数 ${p.freq.toFixed(1)}・収まる速さ ${p.decay.toFixed(1)}`;
    }
    case 'step': {
      const p = stepParams(h);
      return `■→● 段数 ${p.steps} ／ ●←■ 形 ${p.soft > 0.5 ? 'なめらか' : 'カクッと'}（${Math.round(p.soft * 100)}%）・偏り ${f2(p.bias)}`;
    }
    case 'bounce': {
      const p = bounceParams(h);
      return `■→● 跳ね返り ${f2(p.restitution)} ／ ●←■ 跳ねる回数 ${p.bounces}`;
    }
    case 'noise':
      return `ベジェ (${f2(h[0].x)}, ${f2(h[0].y)}) (${f2(h[1].x)}, ${f2(h[1].y)}) ／ 揺れの強さ ${f2(noiseParams(h).strength)}`;
    case 'write':
      return 'グラフの中に指で描くと、形を読み取ってなめらかな線に整えます（何度でも描き直せます）';
    default:
      return `(${f2(h[0].x)}, ${f2(h[0].y)}) (${f2(h[1].x)}, ${f2(h[1].y)})`;
  }
}

// 小さいアイコン用の SVG パス（viewBox 0 0 40 40。0〜1 の正方形を 6〜34 に置く）
export function easeThumbPath(spec) {
  const fn = makeEasing(spec);
  const N = 48;
  let d = '';
  for (let i = 0; i <= N; i++) {
    const t = i / N;
    const y = clamp(fn(t), -0.2, 1.2);
    d += `${i ? 'L' : 'M'}${(6 + t * 28).toFixed(1)} ${(34 - y * 28).toFixed(1)}`;
  }
  return d;
}

// ---------------------------------------------------------------
// 手書き（Write）: なぞった点列を整えた表にする
// ---------------------------------------------------------------

// 点列を、だいたいの形を保ったまま少ない点にする（Ramer–Douglas–Peucker）。大事な曲がり角は残る
function simplifyPoints(pts, eps) {
  if (pts.length < 3) return pts.slice();

  const a = pts[0];
  const b = pts[pts.length - 1];
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy) || 1e-6;

  let maxD = -1;
  let idx = 0;

  for (let i = 1; i < pts.length - 1; i++) {
    const d = Math.abs(dy * pts[i].x - dx * pts[i].y + b.x * a.y - b.y * a.x) / len;
    if (d > maxD) {
      maxD = d;
      idx = i;
    }
  }

  if (maxD <= eps) return [a, b];

  const left = simplifyPoints(pts.slice(0, idx + 1), eps);
  const right = simplifyPoints(pts.slice(idx), eps);
  return left.slice(0, -1).concat(right);
}

// なぞった点列（x, y。グラフの座標）を、きれいに整えた表にする
// 1. 左へ戻った点を捨てる  2. 描いた横幅を 0〜1 いっぱいに引き伸ばす  3. 手ぶれをならす
// 4. 始点を (0,0)、終点を (1,1) に合わせる（ずれた分は線全体にゆるく振り分けるので形は崩れない）
// 5. 細かいブレを省いて大事な点だけ残す  6. 残った点をなめらかな曲線（Catmull-Rom）でつなぐ
// 行き過ぎや急な曲がりはそのまま残す（ベジェ1本に無理やり当てはめない）
export function strokeToCurve(points) {
  const mono = [];

  for (const p of points) {
    if (!mono.length || p.x > mono[mono.length - 1].x) mono.push({ x: p.x, y: p.y });
  }

  if (mono.length < 2) return null;

  const x0 = mono[0].x;
  const x1 = mono[mono.length - 1].x;
  if (x1 - x0 < 0.05) return null; // ほぼ縦線だけなら形として使えない

  for (const p of mono) p.x = (p.x - x0) / (x1 - x0);

  // 手ぶれ補正: 指の速さで点の間隔が変わるので、まず横方向に等間隔（0.005刻み）で取り直し、
  // 前後 ±0.02 の範囲を平均してならす（両端はそのまま）
  const STEP = 0.005;
  const RADIUS = 4;
  const even = [];
  let m = 0;

  for (let i = 0; i <= Math.round(1 / STEP); i++) {
    const x = i * STEP;
    while (m < mono.length - 2 && mono[m + 1].x < x) m++;

    const a = mono[m];
    const b = mono[m + 1];
    const f = clamp01((x - a.x) / Math.max(1e-6, b.x - a.x));
    even.push({ x, y: a.y + (b.y - a.y) * f });
  }

  const smooth = even.map((p, i) => {
    if (i === 0 || i === even.length - 1) return { x: p.x, y: p.y };

    const r = Math.min(RADIUS, i, even.length - 1 - i);
    let sum = 0;

    for (let j = i - r; j <= i + r; j++) sum += even[j].y;

    return { x: p.x, y: sum / (r * 2 + 1) };
  });

  // 始点を 0、終点を 1 に合わせる。端の点だけ動かすと段差になるので、ずれた分を線全体にゆるく振り分ける
  const d0 = 0 - smooth[0].y;
  const d1 = 1 - smooth[smooth.length - 1].y;
  for (const p of smooth) p.y += d0 * (1 - p.x) + d1 * p.x;

  const ctrl = simplifyPoints(smooth, 0.02);

  // Catmull-Rom で細かく補間（端は同じ点を延長として使う）
  const dense = [];
  const SUB = 16;

  for (let i = 0; i < ctrl.length - 1; i++) {
    const p0 = ctrl[Math.max(0, i - 1)];
    const p1 = ctrl[i];
    const p2 = ctrl[i + 1];
    const p3 = ctrl[Math.min(ctrl.length - 1, i + 2)];

    for (let k = 0; k < SUB; k++) {
      const t = k / SUB;
      const t2 = t * t;
      const t3 = t2 * t;
      const cr = (a, b, c, d) => 0.5 * ((2 * b) + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
      const x = cr(p0.x, p1.x, p2.x, p3.x);

      // 補間で左へ戻る点ができたら捨てる
      if (!dense.length || x > dense[dense.length - 1].x) {
        dense.push({ x, y: cr(p0.y, p1.y, p2.y, p3.y) });
      }
    }
  }

  const last = ctrl[ctrl.length - 1];
  if (last.x > dense[dense.length - 1].x) dense.push(last);

  // 時間方向に等間隔で取り直す
  const curve = [];
  let k = 0;

  for (let i = 0; i <= CURVE_STEPS; i++) {
    const t = i / CURVE_STEPS;

    if (t <= dense[0].x) {
      curve.push(dense[0].y);
      continue;
    }

    if (t >= dense[dense.length - 1].x) {
      curve.push(dense[dense.length - 1].y);
      continue;
    }

    while (k < dense.length - 2 && dense[k + 1].x < t) k++;

    const a = dense[k];
    const b = dense[k + 1];
    const f = (t - a.x) / Math.max(1e-6, b.x - a.x);
    curve.push(clamp(a.y + (b.y - a.y) * f, EASE_Y_MIN, EASE_Y_MAX));
  }

  curve[0] = 0;
  curve[CURVE_STEPS] = 1;
  return curve;
}
