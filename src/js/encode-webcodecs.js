import { ArrayBufferTarget, Muxer } from './vendor.js';
import { get2DContext, log, makeCanvas, progressEl, sleep } from './util.js';
import { computeFlips, computeReverses, createClipCursor } from './notes.js';
import { renderAudioOffline } from './audio.js';
import { createEffectTimeline, describeEffect, drawSourceFrame } from './effects.js';
import { createFlowInterpolator } from './flow.js';
import { createMixer, describeInterpSettings } from './mix.js';

// ---------------------------------------------------------------
// WebCodecs route（実時間を待たずに高速エンコード）
// ---------------------------------------------------------------
export function hasWebCodecsVideo() {
  return typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined';
}

export async function pickVideoEncoderConfig(width, height, fps) {
  const pixels = width * height;
  const bitrate = Math.round(Math.min(20_000_000, Math.max(2_000_000, pixels * fps * 0.12)));

  // 解像度に合わせてH.264レベルを選ぶ（Baseline 3.1 → High 4.0 → High 5.1）
  // 60fps はレベルを1段上げる（720p60 は 3.2、1080p60 は 4.2、4K60 は 5.2 が必要）
  const high = fps > 30;
  const codecs = pixels <= 1280 * 720
    ? (high ? ['avc1.4d0020', 'avc1.640020', 'avc1.4d0028', 'avc1.640028'] : ['avc1.42001f', 'avc1.4d0028', 'avc1.640028'])
    : pixels <= 1920 * 1088
      ? (high ? ['avc1.64002a', 'avc1.4d002a', 'avc1.640033'] : ['avc1.640028', 'avc1.4d0028', 'avc1.640033'])
      : (high ? ['avc1.640034', 'avc1.640033'] : ['avc1.640033', 'avc1.640034']);

  for (const codec of codecs) {
    const config = {
      codec,
      width,
      height,
      bitrate,
      framerate: fps,
      avc: { format: 'avc' }
    };

    try {
      const r = await VideoEncoder.isConfigSupported(config);
      if (r.supported) return r.config || config;
    } catch (_) {
      // noop
    }
  }

  return null;
}

export async function pickAudioEncoderConfig(sampleRate) {
  if (typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined') return null;

  const config = {
    codec: 'mp4a.40.2',
    sampleRate,
    numberOfChannels: 1,
    bitrate: 128_000
  };

  try {
    const r = await AudioEncoder.isConfigSupported(config);
    if (r.supported) return r.config || config;
  } catch (_) {
    // noop
  }

  return null;
}

// ---- AAC の補助（Safari の AudioEncoder の出力を mp4 に入れられる形に揃える）----
const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

// ADTS ヘッダ（同期語 0xFFF・layer 00）で始まるか
function isAdtsHeader(b) {
  return b.length >= 7 && b[0] === 0xFF && (b[1] & 0xF6) === 0xF0;
}

// AudioSpecificConfig（2バイト）: 種類5bit・周波数番号4bit・チャンネル数4bit・残り0
function ascBytes(objectType, freqIndex, channels) {
  return new Uint8Array([
    (objectType << 3) | (freqIndex >> 1),
    ((freqIndex & 1) << 7) | (channels << 3)
  ]);
}

function makeAacAsc(sampleRate, channels) {
  const idx = AAC_RATES.indexOf(sampleRate);
  return ascBytes(2, idx >= 0 ? idx : 3, channels);
}

function ascFromAdts(b) {
  const objectType = ((b[2] >> 6) & 3) + 1;
  const freqIndex = (b[2] >> 2) & 0xF;
  const channels = ((b[2] & 1) << 2) | ((b[3] >> 6) & 3);
  return ascBytes(objectType, freqIndex, channels || 1);
}

// Safari の description は AudioSpecificConfig（2バイト）ではなく esds の中身（ES_Descriptor、実機で39バイト）で来る。
// そのまま mp4-muxer に渡すと二重に包まれて壊れ、音が鳴らないので、中の AudioSpecificConfig だけ取り出す。取れなければ null
function readDescLen(b, i) {
  let len = 0;
  for (let k = 0; k < 4 && i < b.length; k++) {
    const c = b[i++];
    len = (len << 7) | (c & 0x7F);
    if (!(c & 0x80)) break;
  }
  return { len, i };
}

function ascFromDescription(description) {
  const b = ArrayBuffer.isView(description)
    ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength)
    : new Uint8Array(description);
  if (b.length <= 5) return b.slice();
  try {
    let i = 0;
    if (b[i] === 0x03) {
      i++;
      i = readDescLen(b, i).i;
      i += 2; // ES_ID
      const flags = b[i++];
      if (flags & 0x80) i += 2;
      if (flags & 0x40) i += 1 + b[i];
      if (flags & 0x20) i += 2;
    }
    if (b[i] !== 0x04) return null;
    i++;
    i = readDescLen(b, i).i;
    i += 13; // objectType・streamType・bufferSize・bitrate
    if (b[i] !== 0x05) return null;
    i++;
    const r = readDescLen(b, i);
    if (r.len < 2 || r.i + r.len > b.length) return null;
    return b.slice(r.i, r.i + r.len);
  } catch (_) {
    return null;
  }
}

export async function generateWithWebCodecs({
  clips,
  eventClips,
  fps,
  width,
  height,
  groups,
  noteFrames,
  flipMode,
  reverseMode,
  speedEase,
  interpolate,
  interpMode,
  flowEngine = 'opencv',
  mix = {},
  effect,
  playMode,
  shortVideoMode,
  freezeSeconds,
  audioEnabled,
  audioTimingMode,
  lastMultiplier,
  allowSilentFallback = false,
  signal = null
}) {
  if (signal?.aborted) {
    const err = new Error('生成を中止しました');
    err.name = 'AbortError';
    throw err;
  }

  if (!hasWebCodecsVideo()) {
    throw new Error('VideoEncoder未対応');
  }

  audioTimingMode = audioTimingMode || 'note';
  freezeSeconds = Number(freezeSeconds) || 0;

  if (!Number.isFinite(fps) || fps < 1 || fps > 60) fps = 30;

  const videoConfig = await pickVideoEncoderConfig(width, height, fps);
  if (!videoConfig) throw new Error(`H.264 ${width}x${height} のエンコードに未対応`);

  const SAMPLE_RATE = 48000;
  let audioConfig = null;

  if (audioEnabled) {
    audioConfig = await pickAudioEncoderConfig(SAMPLE_RATE);

    if (!audioConfig) {
      if (allowSilentFallback) {
        log('AudioEncoder(AAC)未対応のため音声なしで WebCodecs 高速モードを実行します');
      } else {
        // 音声ありを維持するため、従来方式に任せる
        throw new Error('AudioEncoder(AAC)未対応のため音声付き高速モード不可');
      }
    }
  }

  log(`WebCodecs高速モードで生成します（${videoConfig.codec}${audioConfig ? ' + AAC' : '（音声なし）'}）`);

  const noteTotalFrames = noteFrames.reduce((a, b) => a + b, 0);
  const freezeFrameCount = Math.max(0, Math.round(freezeSeconds * fps));
  const totalFrames = noteTotalFrames + freezeFrameCount;

  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: 'avc', width, height, frameRate: Math.round(fps) },
    audio: audioConfig ? { codec: 'aac', numberOfChannels: 1, sampleRate: SAMPLE_RATE } : undefined,
    fastStart: 'in-memory',
    firstTimestampBehavior: 'offset'
  });

  let encodeError = null;
  let videoChunks = 0;

  // ---- 映像（先に処理する。途中で中止・失敗しても、書けたフレーム分の秒数で音声を付けて MP4 を救出できる）----
  const canvas = makeCanvas(width, height);
  const ctx = get2DContext(canvas, 'エンコード用キャンバス');

  const flips = computeFlips(noteFrames.length, flipMode, groups);

  const reverses = computeReverses(noteFrames.length, reverseMode, flips, groups);
  if (reverses.some(Boolean)) log(`逆再生: ${reverses.filter(Boolean).length}/${reverses.length}イベント（${reverseMode}）`);
  // 反転エフェクトのきっかけ: 左右反転しないモード（大島）では、順⇄逆の切り替わりで動かす
  const fxSwitches = flipMode === 'none' ? reverses : flips;
  log(describeEffect(effect, fxSwitches));
  const keyInterval = Math.max(1, Math.round(fps * 2));
  const frameDurUs = Math.round(1e6 / fps);

  const cursor = createClipCursor({ clips, eventClips, playMode, shortVideoMode, noteFrames, reverses, interpolate, speedEase, mix, fps });
  { const s = cursor.speedSummary(); if (s) log(s); }

  let outIdx = 0;
  let lastDrawn = null;
  let lastFlip = null;
  let lastFx = null;
  let lastBlend = null;

  // オプティカルフロー補間（作れなければ null → クロスフェード）
  const flowInterp = interpolate && interpMode === 'flow' ? await createFlowInterpolator(width, height, flowEngine, mix.flow) : null;
  if (signal?.aborted) {
    flowInterp?.dispose();
    const err = new Error('生成を中止しました');
    err.name = 'AbortError';
    throw err;
  }
  if (flowInterp) log(`フレーム補間: オプティカルフロー（WebGL2・動き推定: ${flowInterp.engine}）`);
  else if (interpolate) log('フレーム補間: クロスフェード');
  if (interpolate || mix.style === 'motionblur') log(describeInterpSettings(mix, flowInterp ? 'flow' : 'blend'));
  const mixer = createMixer(width, height, {
    mode: flowInterp ? 'flow' : interpolate ? 'blend' : 'none',
    flowInterp,
    denoise: mix.blur?.denoise || 0
  });
  const fxTimeline = createEffectTimeline({ effect, flips: fxSwitches, fps, noteFrames });

  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => {
      muxer.addVideoChunk(chunk, meta);
      videoChunks++;
    },
    error: (e) => { encodeError = e; }
  });

  videoEncoder.configure(videoConfig);
  const t0 = performance.now();
  let lastYield = t0;

  // 今の絵のVideoFrame。同じ絵が続く間はこれを包み直すだけにして、キャンバスの読み戻しを省く
  let baseFrame = null;
  let reuseFrames = true;
  let canvasReads = 0;

  // VideoFrame の元にするキャンバス。フロー補間・Motion blur の絵を反転・エフェクトなしで出すときは、
  // そのキャンバスから直接作って 2D キャンバスへの写しを省く
  let frameCanvas = canvas;
  let flowDirect = true;
  let flowDirectFrames = 0;

  // エンコーダ待ち行列の上限。深いほど速いが、待機中のフレームがメモリを使う（iOS対策で控えめ）
  const MAX_ENCODE_QUEUE = 10;
  const hasDequeueEvent = 'ondequeue' in videoEncoder;

  function waitDequeue() {
    if (!hasDequeueEvent) return sleep(1);

    // イベントを取り逃しても止まらないよう、短いタイムアウトと競争させる
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        videoEncoder.removeEventListener('dequeue', done);
        resolve();
      };
      const timer = setTimeout(done, 20);
      videoEncoder.addEventListener('dequeue', done);
    });
  }

  function makeFrame(timestamp) {
    if (reuseFrames && baseFrame) {
      try {
        return new VideoFrame(baseFrame, { timestamp, duration: frameDurUs });
      } catch (e) {
        log(`VideoFrameの使い回しに失敗: ${e?.message || e} → 毎回キャンバスから作ります`);
        reuseFrames = false;
      }
    }

    canvasReads++;
    return new VideoFrame(frameCanvas, { timestamp, duration: frameDurUs });
  }

  async function emitFrame(source, flip, blend = null) {
    const fx = fxTimeline.next(flip);

    // 同じ絵が続くときは描き直さない（動きの途中と、動きが終わった直後は描き直す）
    // 補間で重ねているときも描き直す（重ねる割合がフレームごとに変わる）
    if (source && (source !== lastDrawn || flip !== lastFlip || fx || lastFx || blend || lastBlend)) {
      const mixed = mixer.resolve(source, blend);

      if (mixed.composed && flowDirect && !flip && !fx) {
        frameCanvas = mixed.image;
        flowDirectFrames++;
      } else {
        drawSourceFrame(ctx, mixed.image, flip, width, height, fx, mixed.blend);
        frameCanvas = canvas;
      }

      lastDrawn = source;
      lastFlip = flip;
      lastFx = fx;
      lastBlend = blend;

      if (baseFrame) {
        baseFrame.close();
        baseFrame = null;
      }
    }

    const timestamp = Math.round((outIdx * 1e6) / fps);

    if (reuseFrames && !baseFrame) {
      try {
        baseFrame = new VideoFrame(frameCanvas, { timestamp, duration: frameDurUs });
      } catch (e) {
        if (frameCanvas === canvas) throw e;

        // WebGL のキャンバスから作れない環境では、従来どおり 2D キャンバスに写してから作る
        log(`補間画像からVideoFrameを直接作れません: ${e?.message || e} → 2Dキャンバス経由に戻します`);
        flowDirect = false;
        drawSourceFrame(ctx, frameCanvas, flip, width, height, null, null);
        frameCanvas = canvas;
        baseFrame = new VideoFrame(frameCanvas, { timestamp, duration: frameDurUs });
      }
      canvasReads++;
    }

    const vf = makeFrame(timestamp);

    videoEncoder.encode(vf, { keyFrame: outIdx % keyInterval === 0 });
    vf.close();
    outIdx++;

    if (encodeError) throw encodeError;

    // エンコーダの詰まり防止（バックプレッシャー）
    while (videoEncoder.encodeQueueSize > MAX_ENCODE_QUEUE) {
      if (signal?.aborted) break;
      await waitDequeue();
      if (encodeError) throw encodeError;
    }

    // 重い補間中でも中止ボタンが反応し進捗が更新されるよう、一定時間ごとに UI へ制御を返す
    const now = performance.now();
    if (outIdx % 30 === 0 || outIdx === totalFrames || now - lastYield >= 80) {
      const percent = Math.round((outIdx / Math.max(1, totalFrames)) * 100);
      progressEl.textContent = `高速エンコード中... ${percent}% (${outIdx}/${totalFrames})`;
      lastYield = now;
      await sleep(0);
    }
  }

  let aborted = false;
  let videoErr = null;

  try {
    outer: for (let i = 0; i < noteFrames.length; i++) {
      cursor.startEvent(i);
      fxTimeline.startEvent(i);

      const flip = flips[i];

      for (let f = 0; f < noteFrames[i]; f++) {
        if (signal?.aborted) {
          aborted = true;
          break outer;
        }
        const source = cursor.next();
        await emitFrame(source, flip, cursor.blend());
      }
    }

    // 終了フリーズ（最後の絵のまま）
    if (!aborted) {
      for (let i = 0; i < freezeFrameCount; i++) {
        if (signal?.aborted) {
          aborted = true;
          break;
        }
        await emitFrame(lastDrawn, lastFlip, lastBlend);
      }
    }
  } catch (e) {
    videoErr = e;
    log(`映像エンコード途中でエラー: ${e?.message || e}`);
  } finally {
    if (baseFrame) {
      baseFrame.close();
      baseFrame = null;
    }

    if (mixer.summary()) log(mixer.summary());
    if (flowInterp) {
      log(flowInterp.summary());
      flowInterp.dispose();
    }
  }

  progressEl.textContent = aborted || videoErr ? '作成済みデータを確定中...' : 'エンコードを確定中...';

  try {
    if (videoEncoder.state === 'configured') {
      await videoEncoder.flush();
    }
  } catch (e) {
    if (!videoErr) videoErr = e;
    log(`VideoEncoder.flush失敗: ${e?.message || e}`);
  } finally {
    try {
      if (videoEncoder.state !== 'closed') videoEncoder.close();
    } catch (_) {
      // noop
    }
  }

  if (encodeError && !videoErr) videoErr = encodeError;

  const partial = aborted || !!videoErr;

  // 1チャンクも書けていなければ救出できないので通常のエラー/中止として返す
  if (videoChunks === 0) {
    if (aborted) {
      const err = new Error('生成を中止しました');
      err.name = 'AbortError';
      throw err;
    }
    throw videoErr || new Error('映像データが生成できませんでした');
  }

  const encodedFrames = outIdx;
  const encodedSeconds = encodedFrames / fps;

  log(`キャンバス読み戻し: ${canvasReads}回 / ${encodedFrames}フレーム（待ち行列上限${MAX_ENCODE_QUEUE}、dequeueイベント${hasDequeueEvent ? 'あり' : 'なし'}）`
    + (flowDirectFrames ? ` / 補間画像を直接エンコード${flowDirectFrames}枚` : ''));

  // ---- 音声（映像で実際に書けた秒数分だけレンダリングして入れる）----
  if (audioConfig) {
    progressEl.textContent = partial ? '作成済みデータの音声をレンダリング中...' : 'ステップ3/3: 音声をレンダリング中...';

    let audioErr = null;
    let audioEncoder = null;

    try {
      const buffer = await renderAudioOffline({
        groups, noteFrames, fps, audioTimingMode, lastMultiplier,
        freezeSeconds: partial ? 0 : freezeSeconds,
        totalSeconds: encodedSeconds,
        sampleRate: SAMPLE_RATE
      });

      // Safari（iPadOS など）の AAC は、設定情報（description）が無い・ADTS ヘッダ付き・長さ（duration）が無い、
      // のどれかで出てくることがあり、そのまま mp4 に入れると音が鳴らない。ここで生の AAC と設定情報に揃えてから入れる
      const aacStats = { chunks: 0, bytes: 0, adts: false, desc: '', durationMissing: false };
      const frameUs = Math.round((1024 / SAMPLE_RATE) * 1e6);

      audioEncoder = new AudioEncoder({
        output: (chunk, meta) => {
          try {
            let bytes = new Uint8Array(chunk.byteLength);
            chunk.copyTo(bytes);

            const adtsHead = isAdtsHeader(bytes);
            if (aacStats.chunks === 0) {
              aacStats.adts = adtsHead;
              const d = meta?.decoderConfig?.description;
              aacStats.desc = d ? `${d.byteLength}バイト` : 'なし';
            }
            let asc = null;
            if (adtsHead) {
              asc = ascFromAdts(bytes);
              bytes = bytes.subarray((bytes[1] & 1) ? 7 : 9);
            }

            let outMeta;
            if (meta?.decoderConfig || aacStats.chunks === 0) {
              const dc = meta?.decoderConfig || {};
              const fromDesc = (!adtsHead && dc.description && dc.description.byteLength > 0)
                ? ascFromDescription(dc.description)
                : null;
              const desc = fromDesc || asc || makeAacAsc(SAMPLE_RATE, 1);
              if (aacStats.chunks === 0) {
                aacStats.asc = Array.from(desc).map(x => x.toString(16).padStart(2, '0')).join('');
              }
              outMeta = {
                decoderConfig: {
                  codec: dc.codec || 'mp4a.40.2',
                  sampleRate: dc.sampleRate || SAMPLE_RATE,
                  numberOfChannels: dc.numberOfChannels || 1,
                  description: desc
                }
              };
            }

            let duration = chunk.duration;
            if (!duration) {
              duration = frameUs;
              aacStats.durationMissing = true;
            }

            muxer.addAudioChunkRaw(bytes, chunk.type, chunk.timestamp, duration, outMeta);
            aacStats.chunks++;
            aacStats.bytes += bytes.length;
          } catch (e) {
            audioErr = e;
          }
        },
        error: (e) => { audioErr = e; }
      });

      audioEncoder.configure(audioConfig);

      const pcm = buffer.getChannelData(0);
      // 途中打ち切り時は末尾 10ms をフェードアウトしてクリック音を防ぐ
      if (partial && pcm.length > 0) {
        const fade = Math.min(Math.round(SAMPLE_RATE * 0.01), pcm.length);
        for (let i = 0; i < fade; i++) {
          pcm[pcm.length - 1 - i] *= i / fade;
        }
      }

      let peak = 0;
      for (let i = 0; i < pcm.length; i++) {
        const v = Math.abs(pcm[i]);
        if (v > peak) peak = v;
      }
      const CHUNK = 1024;

      for (let off = 0; off < pcm.length; off += CHUNK) {
        const n = Math.min(CHUNK, pcm.length - off);
        const data = new AudioData({
          format: 'f32-planar',
          sampleRate: SAMPLE_RATE,
          numberOfFrames: n,
          numberOfChannels: 1,
          timestamp: Math.round((off / SAMPLE_RATE) * 1e6),
          data: pcm.slice(off, off + n)
        });

        audioEncoder.encode(data);
        data.close();

        if (audioErr) throw audioErr;
      }

      await audioEncoder.flush();
      if (audioErr) throw audioErr;

      log(`音声エンコード完了（${aacStats.chunks}個 / ${(aacStats.bytes / 1024).toFixed(1)}KB / 形式=${aacStats.adts ? 'ADTS→生AAC に変換' : '生AAC'}`
        + ` / 設定情報=${aacStats.desc}→ASC=${aacStats.asc || '-'}${aacStats.durationMissing ? ' / 長さなし→補完' : ''} / 音量の最大=${peak.toFixed(3)}）`);
      if (aacStats.chunks === 0) log('注意: AAC のデータが1つも出てこなかったため、音声なしになります');
      if (peak === 0) log('注意: レンダリングした音声が無音です（サイン波がオフか、ノートがありません）');
    } catch (e) {
      log(`音声エンコード失敗: ${e?.message || e}${partial ? '（映像のみで確定を試みます）' : ''}`);
      if (!partial) throw e;
    } finally {
      try {
        if (audioEncoder && audioEncoder.state !== 'closed') audioEncoder.close();
      } catch (_) {
        // noop
      }
    }
  }

  muxer.finalize();

  const elapsed = (performance.now() - t0) / 1000;
  log(`映像エンコード${partial ? '途中確定' : '完了'}: ${encodedFrames}/${totalFrames}フレーム / ${encodedSeconds.toFixed(1)}s分を${elapsed.toFixed(1)}sで処理（${(encodedSeconds / Math.max(0.001, elapsed)).toFixed(1)}倍速）`);

  return {
    blob: new Blob([muxer.target.buffer], { type: 'video/mp4' }),
    partial,
    aborted,
    reason: aborted ? 'ユーザーによる中止' : (videoErr ? (videoErr.message || String(videoErr)) : ''),
    encodedFrames,
    totalFrames,
    encodedSeconds
  };
}
