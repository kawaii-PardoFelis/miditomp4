import { log } from './util.js';

// ---------------------------------------------------------------
// オプティカルフローによるフレーム補間（iOS以外・WebGL2）
// 1. 前後のフレームを小さな白黒画像にし、動き（フロー）を推定する（CPU）
//    基本は OpenCV.js の Farneback（画素ごとの密なフロー）。OpenCV.js を読み込めないときは自前の推定
//    （ブロックマッチング＋明るさの傾き（Lucas-Kanade）で1px未満まで詰める）に戻す
// 2. WebGL2 で、フローに沿って前後のフレームをずらしながら重ね、中間の絵を作る
//    フローは行き（A→B）と帰り（B→A）の両方を求め、大きく食い違う所（隠れる/現れる所）は
//    半々に混ぜずに信用できる方のフレームを使う（二重に見えるのを防ぐ）
// 作れないとき（WebGL2なし・エラー）は null を返すので、呼び出し側はクロスフェードに戻す
// ---------------------------------------------------------------

const FLOW_W = 640;       // フロー推定用の縮小幅（px）
const GRID = 4;           // フローの格子間隔（縮小画像のpx）
const BLOCK = 16;         // 縮小画像での比べる窓の大きさ（px）。格子より大きくして窓を重ね、ブレを抑える
const LEVELS = 5;         // ピラミッドの段数（640 → 320 → 160 → 80 → 40px）
const COARSE_RANGE = 4;   // いちばん粗い段での探索範囲（px）。縮小画像で ±64px 相当
const MOTION_PENALTY = 0.5; // 粗い段で、動きが大きいほど少し不利にする（平らな所でのブレ防止）
const TEXTURE_CACHE = 4;  // GPUに置いておくフレーム数
const GRAY_CACHE = 8;     // CPU側に残しておく白黒画像の枚数
// OpenCV.js（約10MB）。ESモジュールではないので <script> で読み込む（node のベンチからも import できるよう vendor.js には置かない）
const OPENCV_URL = 'https://cdn.jsdelivr.net/npm/@techstark/opencv-js@4.10.0-release.1/dist/opencv.js';
const OPENCV_TIMEOUT_MS = 90000;
// Farneback の設定: 縮小率0.5・5段（640px→40px）・窓15px・各段3回・多項式の近傍5px（σ1.2）
const FB = { pyrScale: 0.5, levels: 5, winsize: 15, iterations: 3, polyN: 5, polySigma: 1.2, flags: 0 };
const VERT = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() {
  // 画像は上の行から入っているので、上下を合わせる
  vUv = vec2((aPos.x + 1.0) * 0.5, 1.0 - (aPos.y + 1.0) * 0.5);
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

// uFlowF: A→B の動き、uFlowB: B→A の動き（どちらも UV 単位、各フレームの位置で引く）
// uSize: フロー推定用の縮小画像の大きさ（px）。食い違いをpxで測るのに使う
const FRAG = `#version 300 es
precision highp float;
uniform sampler2D uA;
uniform sampler2D uB;
uniform sampler2D uFlowF;
uniform sampler2D uFlowB;
uniform float uT;
uniform vec2 uSize;
// Motion sensitivity から決まる値（createFlowInterpolator の sensitivityParams）
uniform float uGate; // これより小さい動き（px）は無視してクロスフェードにする（Ghost 側）。0なら無視しない
uniform vec2 uErr;   // 往復の食い違いの許容（px）。この範囲で片方のフレームに寄せていく
uniform float uPick; // 食い違う所で片方のフレームに寄せる強さ（小さいほど両方を混ぜる＝Ghost 側）
in vec2 vUv;
out vec4 outColor;

vec2 gateFlow(vec2 v) {
  if (uGate <= 0.0) return v;
  return v * smoothstep(uGate * 0.5, uGate, length(v * uSize));
}

void main() {
  // 中間の位置 x に来る点は、A では pA = x - t*F(pA) にある。F は A の位置で測った動きなので、
  // x の位置の F をそのまま使うと動く物の縁で背景の動きを拾ってしまう。数回の繰り返しで pA を求める
  vec2 vf = texture(uFlowF, vUv).rg;
  for (int i = 0; i < 4; i++) vf = texture(uFlowF, vUv - uT * vf).rg;
  vec2 vb = texture(uFlowB, vUv).rg;
  for (int i = 0; i < 4; i++) vb = texture(uFlowB, vUv - (1.0 - uT) * vb).rg;

  vec2 pA = vUv - uT * vf;
  vec2 pB = vUv - (1.0 - uT) * vb;
  // 小さな動きを無視するときは、ずらす量だけ弱める（食い違いの判定は元の動きで行う）
  vec4 a = texture(uA, vUv - uT * gateFlow(vf));
  vec4 b = texture(uB, vUv - (1.0 - uT) * gateFlow(vb));

  // 行きと帰りの動きが打ち消し合わない所は、隠れる/現れる所か推定の失敗なので、そちらのフレームを使わない
  float eA = length((vf + texture(uFlowB, pA + vf).rg) * uSize);
  float eB = length((vb + texture(uFlowF, pB + vb).rg) * uSize);
  // 細かい食い違い（推定のブレ）では重みを変えない。画素ごとに A/B が入れ替わると、ざらついてチラつくため
  float wA = (1.0 - uT) * (1.0 - uPick * smoothstep(uErr.x, uErr.y, eA)) + 1e-4;
  float wB = uT * (1.0 - uPick * smoothstep(uErr.x, uErr.y, eB)) + 1e-4;
  // 時間に沿ってなめらかに移り変わるよう、色の違いで急に切り替えることはしない
  float p = wB / (wA + wB);

  outColor = mix(a, b, p);
}`;

function compile(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);

  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    throw new Error(gl.getShaderInfoLog(sh) || 'シェーダーのコンパイル失敗');
  }

  return sh;
}

// ---- フロー推定（CPU） ----
function toGray(img, w, h, ctx) {
  ctx.drawImage(img, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;
  const g = new Float32Array(w * h);

  for (let i = 0, p = 0; i < g.length; i++, p += 4) {
    g[i] = d[p] * 0.299 + d[p + 1] * 0.587 + d[p + 2] * 0.114;
  }

  return g;
}

// [1 4 6 4 1]/16 で縦横にぼかす。画像のざらつき（ノイズ・圧縮のブロック）で動きがブレるのを抑える
function blur5(g, w, h) {
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const x1 = Math.max(0, x - 1), x2 = Math.max(0, x - 2);
      const x3 = Math.min(w - 1, x + 1), x4 = Math.min(w - 1, x + 2);
      tmp[row + x] = (g[row + x2] + 4 * g[row + x1] + 6 * g[row + x] + 4 * g[row + x3] + g[row + x4]) * 0.0625;
    }
  }

  for (let y = 0; y < h; y++) {
    const y1 = Math.max(0, y - 1) * w, y2 = Math.max(0, y - 2) * w;
    const y3 = Math.min(h - 1, y + 1) * w, y4 = Math.min(h - 1, y + 2) * w;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      out[row + x] = (tmp[y2 + x] + 4 * tmp[y1 + x] + 6 * tmp[row + x] + 4 * tmp[y3 + x] + tmp[y4 + x]) * 0.0625;
    }
  }

  return out;
}

function halve(g, w, h) {
  const w2 = w >> 1;
  const h2 = h >> 1;
  const out = new Float32Array(w2 * h2);

  for (let y = 0; y < h2; y++) {
    for (let x = 0; x < w2; x++) {
      const i = (y * 2) * w + x * 2;
      out[y * w2 + x] = (g[i] + g[i + 1] + g[i + w] + g[i + w + 1]) * 0.25;
    }
  }

  return out;
}

// (cx, cy) を中心にした size×size の窓で、A と B（(dx,dy)ずらした位置）の差の合計
function sad(a, b, w, h, cx, cy, dx, dy, size, limit) {
  const half = size >> 1;
  let sum = 0;

  for (let y = cy - half; y < cy + half; y++) {
    const ya = Math.min(h - 1, Math.max(0, y));
    const yb = Math.min(h - 1, Math.max(0, y + dy));

    for (let x = cx - half; x < cx + half; x++) {
      const xa = Math.min(w - 1, Math.max(0, x));
      const xb = Math.min(w - 1, Math.max(0, x + dx));
      sum += Math.abs(a[ya * w + xa] - b[yb * w + xb]);
    }

    if (sum > limit) return sum; // もう勝てないので打ち切り
  }

  return sum;
}

function bestMatch(a, b, w, h, cx, cy, baseX, baseY, range, size, penaltyWeight) {
  const n = size * size;
  let best = Infinity;
  let bx = baseX;
  let by = baseY;

  for (let dy = baseY - range; dy <= baseY + range; dy++) {
    for (let dx = baseX - range; dx <= baseX + range; dx++) {
      const penalty = n * penaltyWeight * (Math.abs(dx) + Math.abs(dy));
      const cost = sad(a, b, w, h, cx, cy, dx, dy, size, best - penalty) + penalty;

      if (cost < best) {
        best = cost;
        bx = dx;
        by = dy;
      }
    }
  }

  return [bx, by];
}

// 整数の最良位置の前後の差から放物線で、1px未満のずれを求める（-0.5〜0.5）
function subPixel(cm, c0, cp) {
  const den = cm - 2 * c0 + cp;
  if (!(den > 0)) return 0;
  return Math.max(-0.5, Math.min(0.5, (cm - cp) / (2 * den)));
}

// 双一次補間で画素を読む（端は端の画素を伸ばす）
function sample(g, w, h, x, y) {
  x = Math.min(w - 1.001, Math.max(0, x));
  y = Math.min(h - 1.001, Math.max(0, y));
  const x0 = x | 0;
  const y0 = y | 0;
  const fx = x - x0;
  const fy = y - y0;
  const i = y0 * w + x0;
  const top = g[i] + (g[i + 1] - g[i]) * fx;
  const bot = g[i + w] + (g[i + w + 1] - g[i + w]) * fx;
  return top + (bot - top) * fy;
}

// 整数で見つけた動き (dx, dy) を、明るさの傾きから1px未満まで詰める（Lucas-Kanade を数回）
// SADの放物線より偏りが少ない。模様がなく決まらない所は null を返す
let lkBuf = new Float32Array(0); // refineLK の作業用（毎回作り直さない）

function refineLK(a, b, w, h, cx, cy, dx, dy, size) {
  const half = size >> 1;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;

  // A 側の傾きは繰り返しの間変わらないので先に集める
  const pts = lkBuf.length >= size * size * 5 ? lkBuf : (lkBuf = new Float32Array(size * size * 5));
  let len = 0;
  for (let y = Math.max(1, cy - half); y < Math.min(h - 1, cy + half); y++) {
    for (let x = Math.max(1, cx - half); x < Math.min(w - 1, cx + half); x++) {
      const i = y * w + x;
      const gx = (a[i + 1] - a[i - 1]) * 0.5;
      const gy = (a[i + w] - a[i - w]) * 0.5;
      sxx += gx * gx;
      sxy += gx * gy;
      syy += gy * gy;
      pts[len++] = x;
      pts[len++] = y;
      pts[len++] = gx;
      pts[len++] = gy;
      pts[len++] = a[i];
    }
  }

  const det = sxx * syy - sxy * sxy;
  const n = len / 5;
  if (!n || det < 1e-3 * (sxx + syy) * (sxx + syy) || sxx + syy < n * 0.25) return null;

  let ux = dx;
  let uy = dy;
  for (let it = 0; it < 3; it++) {
    let sxt = 0;
    let syt = 0;
    for (let p = 0; p < len; p += 5) {
      const d = sample(b, w, h, pts[p] + ux, pts[p + 1] + uy) - pts[p + 4];
      sxt += pts[p + 2] * d;
      syt += pts[p + 3] * d;
    }
    const ddx = -(syy * sxt - sxy * syt) / det;
    const ddy = -(sxx * syt - sxy * sxt) / det;
    ux += Math.max(-1, Math.min(1, ddx));
    uy += Math.max(-1, Math.min(1, ddy));
    if (Math.abs(ddx) + Math.abs(ddy) < 0.01) break;
  }

  // 整数の答えから1.5px以上離れたら、詰め方が外れたとみなす
  if (Math.abs(ux - dx) > 1.5 || Math.abs(uy - dy) > 1.5) return null;
  return [ux, uy];
}

function median9(vals) {
  return vals.sort((p, q) => p - q)[4]; // vals は毎回詰め直す作業用の配列なので、そのまま並べ替えてよい
}

function medianField(v, cols, rows) {
  const out = new Float32Array(v.length);
  const tmp = new Array(9);

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      let n = 0;
      for (let j = -1; j <= 1; j++) {
        const rr = Math.min(rows - 1, Math.max(0, r + j));
        for (let i = -1; i <= 1; i++) {
          const cc = Math.min(cols - 1, Math.max(0, c + i));
          tmp[n++] = v[rr * cols + cc];
        }
      }
      out[r * cols + c] = median9(tmp);
    }
  }

  return out;
}

// A→B のフロー。格子ごとの (vx, vy) を UV 単位で返す（cols × rows × 2）
// 縮小ピラミッドの粗い段から探し始め、1段ずつ倍にして ±1px で詰め、最後に1px未満まで求める
// （素材をスローにすると1コマの動きは数pxしかないので、1px未満が取れないとほぼ全部0になってしまう）
// opts.block: 比べる窓の大きさ、opts.levels: ピラミッドの段数（Smooth・HD slow で変わる）
function estimateFlow(ga, gb, w, h, opts = {}) {
  const block = opts.block || BLOCK;
  const levels = opts.levels || LEVELS;
  const cols = Math.floor(w / GRID);
  const rows = Math.floor(h / GRID);
  const cells = cols * rows;

  // ピラミッド（0 = 元の縮小画像）
  const pyr = [{ a: blur5(ga, w, h), b: blur5(gb, w, h), w, h }];
  for (let l = 1; l < levels; l++) {
    const p = pyr[l - 1];
    if (p.w < 32 || p.h < 32) break;
    pyr.push({ a: halve(p.a, p.w, p.h), b: halve(p.b, p.w, p.h), w: p.w >> 1, h: p.h >> 1 });
  }

  let vx = new Float32Array(cells);
  let vy = new Float32Array(cells);

  for (let l = pyr.length - 1; l >= 0; l--) {
    const { a, b, w: lw, h: lh } = pyr[l];
    const top = l === pyr.length - 1;
    const size = Math.max(6, block >> l); // 粗い段でも窓が小さくなりすぎないように
    // 粗い段では、いくつもの格子点が同じ画素・同じ出発点になるので、結果を使い回す
    const memo = new Map();

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const k = r * cols + c;
        const cx = (c * GRID + (GRID >> 1)) >> l;
        const cy = (r * GRID + (GRID >> 1)) >> l;
        const baseX = top ? 0 : Math.round(vx[k] * 2);
        const baseY = top ? 0 : Math.round(vy[k] * 2);

        const key = ((cy * lw + cx) * 1024 + baseX + 512) * 1024 + baseY + 512;
        let m = memo.get(key);
        if (!m) {
          m = top
            ? bestMatch(a, b, lw, lh, cx, cy, 0, 0, COARSE_RANGE, size, MOTION_PENALTY)
            : bestMatch(a, b, lw, lh, cx, cy, baseX, baseY, 1, size, 0);
          memo.set(key, m);
        }
        const [bx, by] = m;

        vx[k] = bx;
        vy[k] = by;

        if (l === 0) {
          const lk = refineLK(a, b, lw, lh, cx, cy, bx, by, size);
          if (lk) {
            vx[k] = lk[0];
            vy[k] = lk[1];
          } else {
            // 模様が少なく傾きで詰められない所は、SADの放物線で求める
            const c0 = sad(a, b, lw, lh, cx, cy, bx, by, size, Infinity);
            vx[k] += subPixel(sad(a, b, lw, lh, cx, cy, bx - 1, by, size, Infinity), c0, sad(a, b, lw, lh, cx, cy, bx + 1, by, size, Infinity));
            vy[k] += subPixel(sad(a, b, lw, lh, cx, cy, bx, by - 1, size, Infinity), c0, sad(a, b, lw, lh, cx, cy, bx, by + 1, size, Infinity));
          }
        }
      }
    }

    // 外れ値をならしてから次の段へ
    vx = medianField(vx, cols, rows);
    vy = medianField(vy, cols, rows);
  }

  const out = new Float32Array(cells * 2);
  let sum = 0;

  for (let k = 0; k < cells; k++) {
    out[k * 2] = vx[k] / (cols * GRID);
    out[k * 2 + 1] = vy[k] / (rows * GRID);
    sum += Math.hypot(vx[k], vy[k]);
  }

  // mean: 縮小画像での平均の動き（px）。ログ用
  return { data: out, cols, rows, mean: sum / cells };
}

// ---- OpenCV.js ----
// 一度読み込んだら使い回す。失敗したら次の生成でまた試せるようにする
let cvLoading = null;

// { cv } を返す（cv 自体は then を持つことがあり、そのまま resolve すると待ち続けてしまうため包む）
export function loadOpenCV() {
  if (cvLoading) return cvLoading;

  cvLoading = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${OPENCV_TIMEOUT_MS / 1000}秒で読み込めませんでした`)), OPENCV_TIMEOUT_MS);
    const done = (cv) => {
      clearTimeout(timer);
      resolve({ cv });
    };
    const fail = (e) => {
      clearTimeout(timer);
      reject(e);
    };
    const ready = (cv) => {
      if (!cv) return fail(new Error('cv が見つかりません'));
      if (cv.Mat) return done(cv);
      if (cv instanceof Promise) return cv.then(m => (m?.Mat ? done(m) : fail(new Error('初期化に失敗しました'))), fail);
      cv.onRuntimeInitialized = () => done(cv);
    };

    if (globalThis.cv) {
      ready(globalThis.cv);
      return;
    }

    const script = document.createElement('script');
    script.src = OPENCV_URL;
    script.async = true;
    script.onload = () => ready(globalThis.cv);
    script.onerror = () => fail(new Error('スクリプトを読み込めません（ネットワーク接続を確認）'));
    document.head.appendChild(script);
  }).catch((e) => {
    cvLoading = null;
    throw e;
  });

  return cvLoading;
}

// 縮小した白黒画像（cv.Mat、8bit）。使い終わったら delete() すること
function toGrayMat(cv, img, w, h, ctx) {
  ctx.drawImage(img, 0, 0, w, h);
  const rgba = cv.matFromImageData(ctx.getImageData(0, 0, w, h));
  const gray = new cv.Mat();
  cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
  rgba.delete();
  return gray;
}

// Farneback で A→B のフローを求め、自前の推定と同じ形（格子ごとの UV 単位）にする
// 画素ごとのフローを格子の大きさへ面積平均で縮める（全ペアのフローを覚えておくため小さくする）
function estimateFlowCV(cv, ma, mb, w, h, work, fb = FB) {
  const cols = Math.floor(w / GRID);
  const rows = Math.floor(h / GRID);

  cv.calcOpticalFlowFarneback(ma, mb, work.flow, fb.pyrScale, fb.levels, fb.winsize, fb.iterations, fb.polyN, fb.polySigma, fb.flags);
  cv.resize(work.flow, work.small, new cv.Size(cols, rows), 0, 0, cv.INTER_AREA);

  const src = work.small.data32F;
  const out = new Float32Array(cols * rows * 2);
  let sum = 0;

  for (let k = 0; k < cols * rows; k++) {
    const vx = src[k * 2];
    const vy = src[k * 2 + 1];
    out[k * 2] = vx / (cols * GRID);
    out[k * 2 + 1] = vy / (rows * GRID);
    sum += Math.hypot(vx, vy);
  }

  return { data: out, cols, rows, mean: sum / (cols * rows) };
}

// ---- 設定（Motion sensitivity / Smooth / HD slow） ----
// 0〜1 の値から推定・重ね方の値を作る。k: 推定に使う画像の幅 ÷ 640（HD slow で大きくなる）

// sensitivity: 0 = Ghost（小さな動きは無視してクロスフェード・食い違う所も混ぜる）〜 1 = Noisy（何でも動きに沿わせる）
// 0.5 が以前の固定値（無視なし・1.5〜4px・0.95）
function sensitivityParams(s, k) {
  const lo = (0.5 + 2 * s) * k;
  return {
    gate: Math.max(0, 0.5 - s) * 6 * k,
    errLo: lo,
    errHi: lo + 2.5 * k,
    pick: Math.min(0.95, 0.5 + 0.9 * s)
  };
}

// smooth: 0 = Noisy・Fast（小さな窓で速く、細かいがブレる）〜 1 = Ghost・Slow（大きな窓で丁寧に、なめらかだが縁がにじむ）
// 0.3 が以前の固定値（Farneback 窓15・3回・近傍5、自前の窓16px）
function smoothParams(s, k, levels) {
  const odd = (v) => Math.max(5, Math.round(v) | 1);
  const polyN = s > 0.6 ? 7 : 5;
  return {
    fb: {
      ...FB,
      levels,
      winsize: odd((9 + 2 * Math.round(11 * s)) * k),
      iterations: 2 + Math.round(3 * s),
      polyN,
      polySigma: polyN === 7 ? 1.5 : 1.2,
      flags: s > 0.8 ? 256 : 0 // 256 = OPTFLOW_FARNEBACK_GAUSSIAN
    },
    own: { block: Math.round((10 + 20 * s) * k), levels }
  };
}

// ---- 補間器 ----
// OpenCV.js を読み込むまで待つので async。作れないときは null
// engine: 'opencv'（Farneback。読み込めなければ自前）/ 'own'（自前の推定）
// opts: { sensitivity, smooth }（0〜1）、hd（HD slow: 縮小せず出力の解像度で動きを推定する。とても重い）
export async function createFlowInterpolator(width, height, engine = 'opencv', opts = {}) {
  if (typeof document === 'undefined') return null;

  // 動きの推定に OpenCV.js（Farneback）を使う。読み込めなければ自前の推定
  let cv = null;
  if (engine === 'opencv') {
    try {
      const t0 = performance.now();
      log('オプティカルフロー: OpenCV.js を読み込み中…（初回は約10MB）');
      cv = (await loadOpenCV()).cv;
      log(`オプティカルフロー: OpenCV.js 準備完了（${Math.round(performance.now() - t0)}ms）`);
    } catch (e) {
      log(`オプティカルフロー: OpenCV.js を使えません（${e?.message || e}）→ 自前の動き推定を使います`);
    }
  }

  try {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;

    const gl = canvas.getContext('webgl2', { preserveDrawingBuffer: true, premultipliedAlpha: false, antialias: false });
    if (!gl) {
      log('オプティカルフロー: WebGL2が使えないため、クロスフェードで補間します');
      return null;
    }

    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog);

    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(prog) || 'シェーダーのリンク失敗');
    }

    gl.useProgram(prog);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'aPos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    gl.uniform1i(gl.getUniformLocation(prog, 'uA'), 0);
    gl.uniform1i(gl.getUniformLocation(prog, 'uB'), 1);
    gl.uniform1i(gl.getUniformLocation(prog, 'uFlowF'), 2);
    gl.uniform1i(gl.getUniformLocation(prog, 'uFlowB'), 3);
    const uT = gl.getUniformLocation(prog, 'uT');

    gl.viewport(0, 0, width, height);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);

    function makeTexture() {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return tex;
    }

    // フレームのテクスチャ（最近使ったものだけGPUに残す）
    const texCache = new Map();

    function frameTexture(img) {
      let tex = texCache.get(img);

      if (tex) {
        texCache.delete(img);
        texCache.set(img, tex);
        return tex;
      }

      if (texCache.size >= TEXTURE_CACHE) {
        const [oldImg, oldTex] = texCache.entries().next().value;
        texCache.delete(oldImg);
        gl.deleteTexture(oldTex);
      }

      tex = makeTexture();
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
      texCache.set(img, tex);
      return tex;
    }

    // フロー推定用の縮小白黒画像とフロー（ペアごと）はCPU側に覚えておく（小さいので全部）
    // 推定に使う画像の幅。HD slow なら出力の幅のまま（縮小しない）
    const flowW = opts.hd ? Math.max(FLOW_W, Math.round(width / GRID) * GRID) : FLOW_W;
    const flowH = Math.max(GRID * 2, Math.round((flowW * height) / width / GRID) * GRID);
    const k = flowW / FLOW_W;
    // ピラミッドはいちばん粗い段が約40pxになるまで（640px で5段）
    const levels = Math.max(3, Math.min(7, 1 + Math.round(Math.log2(flowW / 40))));
    const sens = sensitivityParams(clamp01(opts.sensitivity ?? 0.5), k);
    const smooth = smoothParams(clamp01(opts.smooth ?? 0.3), k, levels);

    const small = document.createElement('canvas');
    small.width = flowW;
    small.height = flowH;
    const sctx = small.getContext('2d', { willReadFrequently: true });

    gl.uniform2f(gl.getUniformLocation(prog, 'uSize'), flowW, flowH);
    gl.uniform1f(gl.getUniformLocation(prog, 'uGate'), sens.gate);
    gl.uniform2f(gl.getUniformLocation(prog, 'uErr'), sens.errLo, sens.errHi);
    gl.uniform1f(gl.getUniformLocation(prog, 'uPick'), sens.pick);

    const grayCache = new Map();
    const flowCache = new Map();
    // Farneback の作業用（毎回作り直さない）
    const cvWork = cv ? { flow: new cv.Mat(), small: new cv.Mat() } : null;
    const freeGray = (g) => { if (cv) g.delete(); };
    const engineName = (cv ? 'OpenCV Farneback' : '自前') + (opts.hd ? `・HD ${flowW}px` : '');
    // 行き（A→B）と帰り（B→A）のフローのテクスチャ。中身が同じなら上げ直さない
    const flowTexF = { tex: makeTexture(), key: null };
    const flowTexB = { tex: makeTexture(), key: null };

    function bindFlow(unit, slot, f) {
      gl.activeTexture(unit);
      gl.bindTexture(gl.TEXTURE_2D, slot.tex);

      if (slot.key !== f) {
        // 半精度浮動小数のテクスチャは線形補間できるので、格子の間もなめらかにつながる
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG16F, f.cols, f.rows, 0, gl.RG, gl.FLOAT, f.data);
        slot.key = f;
      }
    }

    // 白黒画像は1枚約1MB（640px）あるので、最近使ったものだけ残す。
    // フローは隣り合うフレームの組で求めるので、少し残せば足りる（フロー自体は小さいので全部覚える）
    function grayOf(img) {
      let g = grayCache.get(img);
      if (g) {
        grayCache.delete(img);
      } else {
        g = cv ? toGrayMat(cv, img, flowW, flowH, sctx) : toGray(img, flowW, flowH, sctx);
        if (grayCache.size >= GRAY_CACHE) {
          const oldest = grayCache.keys().next().value;
          freeGray(grayCache.get(oldest));
          grayCache.delete(oldest);
        }
      }
      grayCache.set(img, g);
      return g;
    }

    function flowOf(a, b) {
      let pairs = flowCache.get(a);
      if (!pairs) {
        pairs = new Map();
        flowCache.set(a, pairs);
      }

      let f = pairs.get(b);
      if (!f) {
        const t0 = performance.now();
        f = cv
          ? estimateFlowCV(cv, grayOf(a), grayOf(b), flowW, flowH, cvWork, smooth.fb)
          : estimateFlow(grayOf(a), grayOf(b), flowW, flowH, smooth.own);
        stats.ms += performance.now() - t0;
        stats.motion += f.mean * (width / flowW);
        pairs.set(b, f);
        stats.pairs++;
      }

      return f;
    }

    const stats = { frames: 0, pairs: 0, ms: 0, motion: 0 };

    return {
      canvas,
      stats,
      engine: engineName,

      // a と b の動き（行き・帰り）を事前に推定してキャッシュに載せる（MediaRecorder 録画前のウォームアップ用）
      precompute(a, b) {
        if (!a || !b || a === b) return;
        flowOf(a, b);
        flowOf(b, a);
      },

      // a と b の間、割合 t（0=a、1=b）の絵を作って canvas を返す
      interpolate(a, b, t) {
        const fwd = flowOf(a, b);
        const bwd = flowOf(b, a);

        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, frameTexture(a));
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, frameTexture(b));

        bindFlow(gl.TEXTURE2, flowTexF, fwd);
        bindFlow(gl.TEXTURE3, flowTexB, bwd);

        gl.uniform1f(uT, t);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

        stats.frames++;
        return canvas;
      },

      // 生成後のログ用。補間が1枚も起きなかったときは理由も添える
      summary() {
        if (!stats.frames) {
          return 'オプティカルフロー: 中間フレームは0枚でした（等速で再生される所は補間しません。'
            + '素材不足時の処理「引き伸ばす」や、範囲スタイル「範囲全体を使う」でスローになる所だけ補間されます）';
        }
        const motion = stats.pairs ? (stats.motion / stats.pairs).toFixed(1) : '0';
        return `オプティカルフロー（${engineName}）: 中間フレーム${stats.frames}枚 / 動き推定${stats.pairs}組`
          + `（推定${Math.round(stats.ms)}ms・平均の動き${motion}px/コマ）`;
      },

      dispose() {
        for (const tex of texCache.values()) gl.deleteTexture(tex);
        texCache.clear();
        gl.deleteTexture(flowTexF.tex);
        gl.deleteTexture(flowTexB.tex);
        for (const g of grayCache.values()) freeGray(g);
        grayCache.clear();
        flowCache.clear();
        if (cvWork) {
          cvWork.flow.delete();
          cvWork.small.delete();
        }
        gl.getExtension('WEBGL_lose_context')?.loseContext();
      }
    };
  } catch (e) {
    log(`オプティカルフロー初期化失敗: ${e?.message || e} → クロスフェードで補間します`);
    return null;
  }
}

// テスト用に推定だけ取り出せるようにしておく
const clamp01 = (v) => Math.min(1, Math.max(0, Number(v) || 0));

export const __test = { estimateFlow, estimateFlowCV, FB, FLOW_W, GRID };
