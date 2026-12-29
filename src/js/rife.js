import { log } from './util.js';

// ---------------------------------------------------------------
// AI フレーム補間（RIFE ONNX / ONNX Runtime Web）
// 1. 初回のみ ONNX Runtime Web（jsDelivr）と RIFE ONNX モデル（Hugging Face）を取得
//    取得したモデルバイト列は Cache API（miditomp4-rife-v1）に保存し、2回目以降はオフライン即読込
// 2. WebGPU を優先し、非対応・初期化失敗時は WASM（単スレッド）へ自動フォールバック
// 3. 画質・速さ設定（速い / 標準 / 高精細 / HD）に応じた幅で推論して出力解像度へ描画
// 4. 省メモリ対策: セッションは1つのみ保持（モデル切替時に release）、モデルバイト列の常駐・複製を避け、
//    毎フレームの推論テンソルを dispose、終了時にキャンバス領域を解放する
// 作れないとき（通信失敗・初期化失敗）は null を返し、呼び出し側でクロスフェードへ戻す
// ---------------------------------------------------------------

const ORT_BASE = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/';
const MODEL_CACHE_NAME = 'miditomp4-rife-v1';

const RIFE_QUALITIES = {
  fast: { label: '速い', maxW: 384 },
  standard: { label: '標準', maxW: 480 },
  fine: { label: '高精細', maxW: 640 },
  ultra: { label: '超高精細', maxW: 960 },
  max: { label: '最高精細', maxW: 1280 },
  hd: { label: 'HD', maxW: 0 }
};

const RIFE_MODELS = {
  'v4.25-lite': {
    label: 'RIFE v4.25 lite',
    url: 'https://huggingface.co/t9749/rife-4.25-lite-onnx/resolve/main/rife_v425lite.onnx',
    align: 64
  },
  'v4.17-lite': {
    label: 'RIFE v4.17 lite',
    url: 'https://huggingface.co/archgod94/tellcue-models/resolve/main/rife-v4.17-lite.onnx',
    align: 32
  }
};

let ortPromise = null;
// 同時に複数モデルをメモリに抱えないよう、アクティブなセッションは 1 つだけ保持する
let activeSession = null;

async function loadOrt() {
  if (!ortPromise) {
    ortPromise = (async () => {
      const mod = await import(`${ORT_BASE}ort.all.min.mjs`);
      const ort = mod.default || mod;
      ort.env.wasm.wasmPaths = ORT_BASE;
      ort.env.wasm.numThreads = 1;
      return ort;
    })().catch((e) => {
      ortPromise = null;
      throw e;
    });
  }
  return ortPromise;
}

async function readCachedModel(url) {
  if (typeof caches === 'undefined') return null;
  try {
    const cache = await caches.open(MODEL_CACHE_NAME);
    const res = await cache.match(url);
    if (!res) return null;
    return new Uint8Array(await res.arrayBuffer());
  } catch (_) {
    return null;
  }
}

async function writeCachedModel(url, bytes) {
  if (typeof caches === 'undefined') return;
  try {
    const cache = await caches.open(MODEL_CACHE_NAME);
    await cache.put(url, new Response(bytes, {
      headers: { 'Content-Type': 'application/octet-stream' }
    }));
  } catch (_) {
    // キャッシュ容量不足や file:// では保存せず続行
  }
}

// Content-Length があるときは単一バッファへ直接流し込み、DL時のメモリ2倍化を避ける
async function loadModelBytes(model, onProgress, signal) {
  const cached = await readCachedModel(model.url);
  if (cached) {
    log(`RIFE補間: キャッシュ済みモデルを使用（${model.label}・${(cached.byteLength / 1024 / 1024).toFixed(1)}MB）`);
    return cached;
  }

  log(`RIFE補間: ${model.label} をダウンロード中…`);
  onProgress?.(`${model.label} をダウンロード中…`);

  const res = await fetch(model.url, { signal });
  if (!res.ok) throw new Error(`モデル取得失敗 HTTP ${res.status}`);

  const total = Number(res.headers.get('content-length') || 0);
  let bytes;
  if (!res.body) {
    bytes = new Uint8Array(await res.arrayBuffer());
  } else {
    const reader = res.body.getReader();
    let direct = total > 0 ? new Uint8Array(total) : null;
    const chunks = direct ? null : [];
    let loaded = 0;
    let lastReport = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      if (direct) {
        if (loaded + value.byteLength <= direct.byteLength) {
          direct.set(value, loaded);
        } else {
          // 想定より大きい応答（圧縮展開など）は通常結合へ切替
          const fallback = [direct.subarray(0, loaded), value];
          direct = null;
          bytes = null;
          // 残りを chunks 相当で受けるため変数へ移行
          let chunkBuf = fallback;
          loaded += value.byteLength;
          while (true) {
            const nxt = await reader.read();
            if (nxt.done) break;
            chunkBuf.push(nxt.value);
            loaded += nxt.value.byteLength;
            const now = performance.now();
            if (now - lastReport > 200) {
              lastReport = now;
              onProgress?.(`${model.label} 取得中… ${(loaded / 1024 / 1024).toFixed(1)}MB`);
            }
          }
          bytes = new Uint8Array(loaded);
          let off = 0;
          for (const c of chunkBuf) {
            bytes.set(c, off);
            off += c.byteLength;
          }
          break;
        }
      } else {
        chunks.push(value);
      }

      loaded += value.byteLength;
      const now = performance.now();
      if (now - lastReport > 200) {
        lastReport = now;
        const mb = (loaded / 1024 / 1024).toFixed(1);
        const totalStr = total ? ` / ${(total / 1024 / 1024).toFixed(1)}MB` : '';
        onProgress?.(`${model.label} 取得中… ${mb}${totalStr}`);
      }
    }

    if (!bytes) {
      if (direct) {
        bytes = loaded === direct.byteLength ? direct : direct.subarray(0, loaded);
      } else {
        bytes = new Uint8Array(loaded);
        let offset = 0;
        for (const c of chunks) {
          bytes.set(c, offset);
          offset += c.byteLength;
        }
      }
    }
  }

  // セッション生成とピークメモリが重ならないよう、先に Cache API へ書き終えてから次へ進む
  await writeCachedModel(model.url, bytes);
  log(`RIFE補間: ダウンロード完了（${(bytes.byteLength / 1024 / 1024).toFixed(1)}MB）`);
  return bytes;
}

async function releaseActiveSession() {
  if (!activeSession) return;
  const old = activeSession;
  activeSession = null;
  try {
    await old.session.release?.();
  } catch (_) {
    // noop
  }
}

async function getSession(model, onProgress, signal) {
  if (activeSession?.url === model.url) return activeSession;

  // 別モデルへ切り替えるときは先に前のセッションを解放してメモリを空ける
  if (activeSession) await releaseActiveSession();

  const t0 = performance.now();
  onProgress?.('RIFE補間: ONNX Runtime を読み込み中…');
  const ort = await loadOrt();
  if (signal?.aborted) throw abortError();

  let bytes = await loadModelBytes(model, onProgress, signal);
  if (signal?.aborted) {
    bytes = null;
    throw abortError();
  }

  const hasWebGPU = typeof navigator !== 'undefined' && !!navigator.gpu;
  const attempts = hasWebGPU ? ['webgpu', 'wasm'] : ['wasm'];
  let lastErr = null;

  try {
    for (const ep of attempts) {
      if (signal?.aborted) throw abortError();
      try {
        onProgress?.(`RIFE補間: モデル初期化中（${ep.toUpperCase()}）…`);
        const session = await ort.InferenceSession.create(bytes, {
          executionProviders: [ep],
          graphOptimizationLevel: 'all'
        });
        activeSession = { url: model.url, ort, session, ep };
        log(`RIFE補間: ${model.label} 準備完了（${ep.toUpperCase()}・${Math.round(performance.now() - t0)}ms）`);
        return activeSession;
      } catch (e) {
        lastErr = e;
        log(`RIFE補間: ${ep.toUpperCase()} で初期化できず（${e?.message || e}）`);
      }
    }
    throw lastErr || new Error('ONNX セッションを作成できませんでした');
  } finally {
    // セッション作成後に生バイト列（約10〜22MB）を即座に手放して GC 対象にする
    bytes = null;
  }
}

function abortError() {
  const err = new Error('生成を中止しました');
  err.name = 'AbortError';
  return err;
}

function float32ToFloat16Array(src) {
  const out = new Uint16Array(src.length);
  const f32 = new Float32Array(1);
  const u32 = new Uint32Array(f32.buffer);
  for (let i = 0; i < src.length; i++) {
    f32[0] = src[i];
    const x = u32[0];
    const sign = (x >> 16) & 0x8000;
    const exp = ((x >> 23) & 0xff) - 112;
    const mant = x & 0x007fffff;
    if (exp <= 0) out[i] = sign;
    else if (exp >= 31) out[i] = sign | 0x7c00;
    else out[i] = sign | (exp << 10) | (mant >> 13);
  }
  return out;
}

function float16ToFloat32(h) {
  const s = (h & 0x8000) >> 15;
  const e = (h & 0x7c00) >> 10;
  const f = h & 0x03ff;
  if (e === 0) return (s ? -1 : 1) * Math.pow(2, -14) * (f / 1024);
  if (e === 31) return f ? NaN : (s ? -Infinity : Infinity);
  return (s ? -1 : 1) * Math.pow(2, e - 15) * (1 + f / 1024);
}

function makeTypedTensor(ort, dataF32, dims, typeStr) {
  if (typeStr === 'float16') {
    return new ort.Tensor('float16', float32ToFloat16Array(dataF32), dims);
  }
  return new ort.Tensor('float32', dataF32, dims);
}

function buildFeeds(ort, session, chw0, chw1, padW, padH, t) {
  const names = session.inputNames;
  const metaList = Array.isArray(session.inputMetadata) ? session.inputMetadata : [];
  const metaByName = {};
  for (let i = 0; i < names.length; i++) {
    metaByName[names[i]] = metaList[i] || session.inputMetadata?.[names[i]] || {};
  }
  const getShape = (name) => metaByName[name]?.shape || metaByName[name]?.dimensions || [];
  const getType = (name) => metaByName[name]?.type || 'float32';

  const feeds = {};
  const plane = padW * padH;

  if (names.length === 1) {
    const n0 = names[0];
    const ch = Number(getShape(n0)[1]) || 6;
    if (ch === 7) {
      const merged = new Float32Array(7 * plane);
      merged.set(chw0, 0);
      merged.set(chw1, 3 * plane);
      merged.fill(t, 6 * plane, 7 * plane);
      feeds[n0] = makeTypedTensor(ort, merged, [1, 7, padH, padW], getType(n0));
      return feeds;
    }
    const merged = new Float32Array(6 * plane);
    merged.set(chw0, 0);
    merged.set(chw1, 3 * plane);
    feeds[n0] = makeTypedTensor(ort, merged, [1, 6, padH, padW], getType(n0));
    return feeds;
  }

  if (names.length === 2) {
    feeds[names[0]] = makeTypedTensor(ort, chw0, [1, 3, padH, padW], getType(names[0]));
    feeds[names[1]] = makeTypedTensor(ort, chw1, [1, 3, padH, padW], getType(names[1]));
    return feeds;
  }

  const isTimeName = (s) => /^(t|ts|time|timestep|alpha|ratio|scale)/i.test(s);
  const timeNames = [];
  const imgNames = [];
  for (const name of names) {
    const shape = getShape(name);
    const cDim = shape.length >= 2 ? Number(shape[1]) : 0;
    if (isTimeName(name) || shape.length <= 2 || cDim === 1) timeNames.push(name);
    else imgNames.push(name);
  }

  const i0 = imgNames[0] || names[0];
  const i1 = imgNames[1] || names[1];
  feeds[i0] = makeTypedTensor(ort, chw0, [1, 3, padH, padW], getType(i0));
  feeds[i1] = makeTypedTensor(ort, chw1, [1, 3, padH, padW], getType(i1));

  for (const tn of timeNames) {
    const shape = getShape(tn);
    const type = getType(tn);
    if (/scale/i.test(tn)) {
      feeds[tn] = makeTypedTensor(ort, new Float32Array([1.0]), [1], type);
      continue;
    }
    if (shape.length === 0) feeds[tn] = makeTypedTensor(ort, new Float32Array([t]), [], type);
    else if (shape.length === 1) feeds[tn] = makeTypedTensor(ort, new Float32Array([t]), [1], type);
    else if (shape.length === 2) feeds[tn] = makeTypedTensor(ort, new Float32Array([t]), [1, 1], type);
    else {
      feeds[tn] = makeTypedTensor(ort, new Float32Array([t]), [1, 1, 1, 1], type);
      if (shape.length === 4 && (shape[2] !== 1 || shape[3] !== 1)) {
        feeds.__altTimeName = tn;
        feeds.__altTimeType = type;
      }
    }
  }
  return feeds;
}

function disposeTensors(map) {
  if (!map) return;
  for (const val of Object.values(map)) {
    try { val?.dispose?.(); } catch (_) { /* noop */ }
  }
}

// opts: { model: 'v4.25-lite' | 'v4.17-lite', quality: 'fast' | 'standard' | 'fine' | 'hd' }
export async function createRifeInterpolator(width, height, opts = {}, { onProgress = null, signal = null } = {}) {
  if (typeof document === 'undefined') return null;

  const modelId = RIFE_MODELS[opts.model] ? opts.model : 'v4.25-lite';
  const model = RIFE_MODELS[modelId];
  const qualityId = RIFE_QUALITIES[opts.quality] ? opts.quality : 'standard';
  const quality = RIFE_QUALITIES[qualityId];

  let entry;
  try {
    entry = await getSession(model, onProgress, signal);
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
    log(`RIFE補間: 初期化に失敗（${e?.message || e}）→ クロスフェードで補間します`);
    return null;
  }

  const { ort, session, ep } = entry;
  const workW = quality.maxW > 0 ? Math.min(width, quality.maxW) : width;
  const workH = Math.max(2, Math.round((workW * height) / width));
  const padW = Math.ceil(workW / model.align) * model.align;
  const padH = Math.ceil(workH / model.align) * model.align;
  // 高解像度（HD等）は 1枚あたりの CHW 配列が大きいので保持枚数を絞る
  const chwLimit = padW * padH > 640 * 480 ? 2 : 4;

  const workCanvas = document.createElement('canvas');
  workCanvas.width = workW;
  workCanvas.height = workH;
  const workCtx = workCanvas.getContext('2d', { willReadFrequently: true });

  const inferCanvas = document.createElement('canvas');
  inferCanvas.width = workW;
  inferCanvas.height = workH;
  const inferCtx = inferCanvas.getContext('2d');
  const inferImgData = inferCtx.createImageData(workW, workH);

  const outCanvas = document.createElement('canvas');
  outCanvas.width = width;
  outCanvas.height = height;
  const outCtx = outCanvas.getContext('2d');
  outCtx.imageSmoothingEnabled = true;

  const chwCache = new Map();
  // MediaRecorder 事前生成用の結果キャッシュ: a -> Map(b -> Map(tKey -> HTMLCanvasElement))
  const precompCache = new Map();
  const stats = { frames: 0, cacheHits: 0, ms: 0 };

  function chwOf(img) {
    let chw = chwCache.get(img);
    if (chw) {
      chwCache.delete(img);
      chwCache.set(img, chw);
      return chw;
    }

    workCtx.drawImage(img, 0, 0, workW, workH);
    const rgba = workCtx.getImageData(0, 0, workW, workH).data;
    const plane = padW * padH;
    chw = new Float32Array(3 * plane);
    const inv255 = 1 / 255;

    for (let y = 0; y < padH; y++) {
      const sy = y < workH ? y : workH - 1;
      const dstRow = y * padW;
      const srcRow = sy * workW;
      for (let x = 0; x < padW; x++) {
        const sx = x < workW ? x : workW - 1;
        const p = (srcRow + sx) * 4;
        const idx = dstRow + x;
        chw[idx] = rgba[p] * inv255;
        chw[plane + idx] = rgba[p + 1] * inv255;
        chw[2 * plane + idx] = rgba[p + 2] * inv255;
      }
    }

    if (chwCache.size >= chwLimit) {
      const oldest = chwCache.keys().next().value;
      chwCache.delete(oldest);
    }
    chwCache.set(img, chw);
    return chw;
  }

  function tKeyOf(t) {
    return Math.round(Math.max(0, Math.min(1, t)) * 1000);
  }

  function getCachedFrame(a, b, t) {
    return precompCache.get(a)?.get(b)?.get(tKeyOf(t)) || null;
  }

  function setCachedFrame(a, b, t, canvas) {
    let byB = precompCache.get(a);
    if (!byB) {
      byB = new Map();
      precompCache.set(a, byB);
    }
    let byT = byB.get(b);
    if (!byT) {
      byT = new Map();
      byB.set(b, byT);
    }
    byT.set(tKeyOf(t), canvas);
  }

  async function inferToOutCanvas(a, b, t) {
    const t0 = performance.now();
    const chw0 = chwOf(a);
    const chw1 = chwOf(b);

    const feeds = buildFeeds(ort, session, chw0, chw1, padW, padH, t);
    const altName = feeds.__altTimeName;
    const altType = feeds.__altTimeType;
    delete feeds.__altTimeName;
    delete feeds.__altTimeType;

    let results = null;
    try {
      try {
        results = await session.run(feeds);
      } catch (err) {
        if (altName) {
          feeds[altName]?.dispose?.();
          const fullT = new Float32Array(padW * padH).fill(t);
          feeds[altName] = makeTypedTensor(ort, fullT, [1, 1, padH, padW], altType);
          results = await session.run(feeds);
        } else {
          throw err;
        }
      }

      const outTensor = results[session.outputNames[0]];
      const dims = outTensor.dims;
      const outH = dims[dims.length - 2] || padH;
      const outW = dims[dims.length - 1] || padW;
      const isF16 = outTensor.type === 'float16';
      const raw = outTensor.data;
      const plane = outW * outH;

      let maxVal = 0;
      const step = Math.max(1, Math.floor(raw.length / 400));
      for (let i = 0; i < raw.length; i += step) {
        const v = isF16 ? float16ToFloat32(raw[i]) : raw[i];
        if (v > maxVal) maxVal = v;
      }
      const scale = maxVal > 2.5 ? 1 : 255;
      const dst = inferImgData.data;

      for (let y = 0; y < workH; y++) {
        const row = y * outW;
        const dstRow = y * workW;
        for (let x = 0; x < workW; x++) {
          const idx = row + x;
          const r = (isF16 ? float16ToFloat32(raw[idx]) : raw[idx]) * scale;
          const g = (isF16 ? float16ToFloat32(raw[plane + idx]) : raw[plane + idx]) * scale;
          const bl = (isF16 ? float16ToFloat32(raw[2 * plane + idx]) : raw[2 * plane + idx]) * scale;
          const p = (dstRow + x) * 4;
          dst[p] = Math.max(0, Math.min(255, Math.round(r)));
          dst[p + 1] = Math.max(0, Math.min(255, Math.round(g)));
          dst[p + 2] = Math.max(0, Math.min(255, Math.round(bl)));
          dst[p + 3] = 255;
        }
      }

      inferCtx.putImageData(inferImgData, 0, 0);
      if (workW === width && workH === height) {
        outCtx.drawImage(inferCanvas, 0, 0);
      } else {
        outCtx.drawImage(inferCanvas, 0, 0, width, height);
      }
    } finally {
      disposeTensors(feeds);
      disposeTensors(results);
    }

    stats.ms += performance.now() - t0;
    stats.frames++;
    return outCanvas;
  }

  const engineName = `${model.label} (${ep.toUpperCase()}・${quality.label} ${workW}px)`;

  return {
    canvas: outCanvas,
    stats,
    engine: engineName,
    kind: 'rife',
    isAsync: true,

    async precomputeFrame(a, b, t) {
      if (!a || !b || a === b) return;
      if (getCachedFrame(a, b, t)) return;
      await inferToOutCanvas(a, b, t);
      const snap = document.createElement('canvas');
      snap.width = width;
      snap.height = height;
      snap.getContext('2d').drawImage(outCanvas, 0, 0);
      setCachedFrame(a, b, t, snap);
    },

    async interpolate(a, b, t) {
      const cached = getCachedFrame(a, b, t);
      if (cached) {
        stats.cacheHits++;
        return cached;
      }
      return inferToOutCanvas(a, b, t);
    },

    summary() {
      if (!stats.frames && !stats.cacheHits) {
        return `RIFE補間（${engineName}）: 中間フレームは0枚でした（等速で再生される所は補間しません）`;
      }
      const avg = stats.frames ? Math.round(stats.ms / stats.frames) : 0;
      const cacheNote = stats.cacheHits ? ` / 事前生成ヒット${stats.cacheHits}枚` : '';
      return `RIFE補間（${engineName}）: 中間フレーム${stats.frames}枚（推論${Math.round(stats.ms)}ms・平均${avg}ms/枚${cacheNote}）`;
    },

    dispose() {
      chwCache.clear();
      for (const byB of precompCache.values()) {
        for (const byT of byB.values()) {
          for (const c of byT.values()) {
            c.width = 0;
            c.height = 0;
          }
        }
      }
      precompCache.clear();
      workCanvas.width = 0; workCanvas.height = 0;
      inferCanvas.width = 0; inferCanvas.height = 0;
      outCanvas.width = 0; outCanvas.height = 0;
    }
  };
}
