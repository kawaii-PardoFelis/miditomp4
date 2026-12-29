import { get2DContext, log, progressEl, sleep } from './util.js';
import { computeFlips, computeReverses, countInterpolatedSamples, createClipCursor } from './notes.js';
import { connectOscToGain, normalizeWave, scheduleAudioTimeline } from './audio.js';
import { createEffectTimeline, describeEffect, drawSourceFrame } from './effects.js';
import { createFlowInterpolator } from './flow.js';
import { createRifeInterpolator } from './rife.js';
import { createMixer, describeInterpSettings } from './mix.js';

// ---------------------------------------------------------------
// MediaRecorder route
// ---------------------------------------------------------------
export async function generateWithMediaRecorder({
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
  audioWave = 'square',
  lastMultiplier,
  forceSimpleStart,
  signal = null
}) {
  if (signal?.aborted) {
    const err = new Error('生成を中止しました');
    err.name = 'AbortError';
    throw err;
  }

  audioTimingMode = audioTimingMode || 'note';
  freezeSeconds = Number(freezeSeconds) || 0;
  forceSimpleStart = Boolean(forceSimpleStart);

  if (typeof MediaRecorder === 'undefined') {
    throw new Error('MediaRecorder未対応です。iOSのSafariで開いてください。');
  }

  log('MediaRecorderモードで生成します');
  progressEl.textContent = 'ステップ3/3: 録画準備中...';

  if (!Number.isFinite(fps) || fps < 1 || fps > 60) {
    fps = 30;
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;

  canvas.style.position = 'fixed';
  canvas.style.right = '0';
  canvas.style.bottom = '0';
  canvas.style.opacity = '0.01';
  canvas.style.zIndex = '-1';

  document.body.appendChild(canvas);

  const ctx = get2DContext(canvas, '録画用キャンバス');

  if (!canvas.captureStream) {
    canvas.remove();
    throw new Error('canvas.captureStream未対応です');
  }

  const flips = computeFlips(noteFrames.length, flipMode, groups);

  const reverses = computeReverses(noteFrames.length, reverseMode, flips, groups);
  if (reverses.some(Boolean)) log(`逆再生: ${reverses.filter(Boolean).length}/${reverses.length}イベント（${reverseMode}）`);
  // 反転エフェクトのきっかけ: 左右反転しないモード（大島）では、順⇄逆の切り替わりで動かす
  const fxSwitches = flipMode === 'none' ? reverses : flips;
  log(describeEffect(effect, fxSwitches));

  const cursorOpts = { clips, eventClips, playMode, shortVideoMode, noteFrames, reverses, interpolate, speedEase, mix, fps };
  const cursor = createClipCursor(cursorOpts);
  { const s = cursor.speedSummary(); if (s) log(s); }
  const firstImage = cursor.firstImage();

  // iOS対策: captureStream前に必ず1回描画しておく
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, width, height);

  if (firstImage) {
    ctx.save();

    if (flips[0]) {
      ctx.scale(-1, 1);
      ctx.drawImage(firstImage, -width, 0, width, height);
    } else {
      ctx.drawImage(firstImage, 0, 0, width, height);
    }

    ctx.restore();
  }

  const captureFps = Math.max(1, Math.min(60, Math.round(fps)));
  const videoStream = canvas.captureStream(captureFps);

  if (!videoStream || videoStream.getVideoTracks().length === 0) {
    canvas.remove();
    throw new Error('映像ストリームを取得できませんでした');
  }

  let audioStream = null;
  let audioCtx = null;
  let osc = null;
  let gain = null;

  if (audioEnabled) {
    const AC = window.AudioContext || window.webkitAudioContext;

    if (AC) {
      try {
        audioCtx = new AC();

        if (audioCtx.state === 'suspended') {
          const resumed = await Promise.race([
            audioCtx.resume().then(() => true).catch(() => false),
            sleep(1500).then(() => false)
          ]);

          if (!resumed) {
            log('AudioContextの再開に時間がかかったため、音声なしで続行する可能性があります');
          }
        }

        if (audioCtx.createMediaStreamDestination) {
          osc = audioCtx.createOscillator();
          gain = audioCtx.createGain();

          osc.type = normalizeWave(audioWave);
          osc.frequency.value = 440;
          gain.gain.value = 0;

          connectOscToGain(audioCtx, osc, gain, audioWave);

          const dest = audioCtx.createMediaStreamDestination();
          gain.connect(dest);

          osc.start();

          audioStream = dest.stream;
        } else {
          log('AudioContextの録画ストリーム出力未対応のため音声なしになります');
        }
      } catch (e) {
        log(`音声初期化失敗: ${e?.message || e}`);
        audioCtx = null;
        osc = null;
        gain = null;
        audioStream = null;
      }
    }
  }

  // AI補間（RIFE）またはオプティカルフロー補間（補間が0枚なら読み込まずスキップ、作れなければ null → クロスフェード）
  // モデル / OpenCV.js の読み込みを待つので、録画を始める前に作る
  const wantHeavyInterp = interpolate && (interpMode === 'rife' || interpMode === 'flow');
  const interpNeeded = wantHeavyInterp ? countInterpolatedSamples(cursorOpts) : 0;
  let flowInterp = null;
  async function cleanupEarly() {
    if (osc) { try { osc.stop(); } catch (_) { /* noop */ } }
    if (audioCtx) { try { await audioCtx.close(); } catch (_) { /* noop */ } }
    canvas.remove();
    flowInterp?.dispose();
  }
  try {
    if (wantHeavyInterp && interpNeeded === 0) {
      log(`フレーム補間: 中間フレームが0枚のため${interpMode === 'rife' ? 'RIFE補間' : 'オプティカルフロー'}の読み込みを省略します（等速など中間位置が発生しない設定のため補間しません）`);
    } else if (interpolate && interpMode === 'rife') {
      flowInterp = await createRifeInterpolator(width, height, mix.rife, {
        onProgress: (text) => { progressEl.textContent = `ステップ3/3: ${text}`; },
        signal
      });
    } else if (interpolate && interpMode === 'flow') {
      flowInterp = await createFlowInterpolator(width, height, flowEngine, mix.flow);
    }
  } catch (e) {
    await cleanupEarly();
    throw e;
  }
  if (signal?.aborted) {
    await cleanupEarly();
    const err = new Error('生成を中止しました');
    err.name = 'AbortError';
    throw err;
  }
  const activeInterpMode = flowInterp ? (flowInterp.kind || 'flow') : interpolate ? 'blend' : 'none';
  if (flowInterp?.kind === 'rife') log(`フレーム補間: AI補間（${flowInterp.engine}）`);
  else if (flowInterp) log(`フレーム補間: オプティカルフロー（WebGL2・動き推定: ${flowInterp.engine}）`);
  else if (interpolate && !(wantHeavyInterp && interpNeeded === 0)) log('フレーム補間: クロスフェード');
  if (interpolate || mix.style === 'motionblur') log(describeInterpSettings(mix, activeInterpMode));

  // MediaRecorder は実時間録画なので、録画開始前に必要な全補間フレーム／動き推定を済ませておく
  // （録画中に重い処理が走ると映像が引き伸ばされてコマ落ち・音ズレするため）
  if (flowInterp?.precomputeFrame) {
    const scanCursor = createClipCursor({ clips, eventClips, playMode, shortVideoMode, noteFrames, reverses, interpolate, speedEase, mix, fps });
    const seen = new Map();
    const tasks = [];
    const addTask = (a, b, t) => {
      if (!a || !b || a === b) return;
      const tk = Math.round(Math.max(0, Math.min(1, t)) * 1000);
      let byB = seen.get(a);
      if (!byB) {
        byB = new Map();
        seen.set(a, byB);
      }
      let set = byB.get(b);
      if (!set) {
        set = new Set();
        byB.set(b, set);
      }
      if (set.has(tk)) return;
      set.add(tk);
      tasks.push([a, b, t]);
    };

    for (let i = 0; i < noteFrames.length; i++) {
      scanCursor.startEvent(i);
      for (let f = 0; f < noteFrames[i]; f++) {
        const src = scanCursor.next();
        const b = scanCursor.blend();
        if (b?.samples) {
          for (const s of b.samples) {
            if (s.b) addTask(s.a, s.b, s.t);
          }
        } else if (b?.image) {
          addTask(src, b.image, b.alpha);
        }
      }
    }

    if (tasks.length > 0) {
      log(`録画前に RIFE AI補間フレームを事前生成します（${tasks.length}枚）`);
      const preT0 = performance.now();
      let preYield = preT0;

      for (let k = 0; k < tasks.length; k++) {
        if (signal?.aborted) {
          await cleanupEarly();
          const err = new Error('生成を中止しました');
          err.name = 'AbortError';
          throw err;
        }
        await flowInterp.precomputeFrame(tasks[k][0], tasks[k][1], tasks[k][2]);
        const now = performance.now();
        if (k + 1 === tasks.length || now - preYield >= 80) {
          const pct = Math.round(((k + 1) / tasks.length) * 100);
          progressEl.textContent = `ステップ3/3: AI補間を事前生成中... ${pct}% (${k + 1}/${tasks.length})`;
          preYield = now;
          await sleep(0);
        }
      }

      log(`事前生成完了: ${tasks.length}枚（${Math.round(performance.now() - preT0)}ms） → 録画を開始します`);
    }
  } else if (flowInterp) {
    const scanCursor = createClipCursor({ clips, eventClips, playMode, shortVideoMode, noteFrames, reverses, interpolate, speedEase, mix, fps });
    const seen = new Map();
    const pairs = [];
    const markSeen = (x, y) => {
      let set = seen.get(x);
      if (!set) {
        set = new Set();
        seen.set(x, set);
      }
      set.add(y);
    };
    const addPair = (a, b) => {
      if (!a || !b || a === b) return;
      if (seen.get(a)?.has(b)) return;
      // precompute(a, b) は往路・復路の両方を推定するため、逆向きも登録済みにする
      markSeen(a, b);
      markSeen(b, a);
      pairs.push([a, b]);
    };

    for (let i = 0; i < noteFrames.length; i++) {
      scanCursor.startEvent(i);
      for (let f = 0; f < noteFrames[i]; f++) {
        const src = scanCursor.next();
        const b = scanCursor.blend();
        if (b?.samples) {
          for (const s of b.samples) {
            if (s.b) addPair(s.a, s.b);
          }
        } else if (b?.image) {
          addPair(src, b.image);
        }
      }
    }

    if (pairs.length > 0) {
      log(`録画前にオプティカルフローを事前推定します（${pairs.length}ペア）`);
      const preT0 = performance.now();
      let preYield = preT0;

      for (let p = 0; p < pairs.length; p++) {
        if (signal?.aborted) {
          await cleanupEarly();
          const err = new Error('生成を中止しました');
          err.name = 'AbortError';
          throw err;
        }
        flowInterp.precompute(pairs[p][0], pairs[p][1]);
        const now = performance.now();
        if (p + 1 === pairs.length || now - preYield >= 80) {
          const pct = Math.round(((p + 1) / pairs.length) * 100);
          progressEl.textContent = `ステップ3/3: 動きを事前推定中... ${pct}% (${p + 1}/${pairs.length})`;
          preYield = now;
          await sleep(0);
        }
      }

      log(`事前推定完了: ${pairs.length}ペア（${Math.round(performance.now() - preT0)}ms） → 録画を開始します`);
    }
  }

  const mixer = createMixer(width, height, {
    mode: activeInterpMode,
    flowInterp,
    denoise: mix.blur?.denoise || 0
  });

  const combinedStream = new MediaStream();

  videoStream.getTracks().forEach(track => combinedStream.addTrack(track));

  if (audioStream) {
    audioStream.getTracks().forEach(track => combinedStream.addTrack(track));
  }

  const mimeCandidates = [
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4',
    'video/quicktime'
  ];

  let mimeType = '';

  for (const mime of mimeCandidates) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) {
        mimeType = mime;
        break;
      }
    } catch (_) {
      // noop
    }
  }

  log(`録画フォーマット: ${mimeType || 'default'}`);

  let recorder;

  try {
    if (mimeType) {
      recorder = new MediaRecorder(combinedStream, {
        mimeType,
        videoBitsPerSecond: 8_000_000
      });
    } else {
      recorder = new MediaRecorder(combinedStream, {
        videoBitsPerSecond: 8_000_000
      });
    }
  } catch (e) {
    await cleanupEarly();
    throw new Error(`MediaRecorderを開始できませんでした: ${e.message}`);
  }

  const chunks = [];

  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) {
      chunks.push(e.data);
    }
  };

  const stopped = new Promise(resolve => {
    recorder.onstop = resolve;
  });

  if (forceSimpleStart) {
    recorder.start();
  } else {
    try {
      recorder.start(1000);
    } catch (_) {
      recorder.start();
    }
  }

  const noteTotalFrames = noteFrames.reduce((a, b) => a + b, 0);
  const freezeFrameCount = Math.max(0, Math.round(freezeSeconds * fps));

  const PRE_ROLL_SECONDS = 0.08;
  const TAIL_PADDING_FRAMES = Math.max(2, Math.round(fps * 0.1));

  const preRollFrameCount = Math.max(0, Math.round(PRE_ROLL_SECONDS * fps));

  const totalFrames = preRollFrameCount + noteTotalFrames + freezeFrameCount + TAIL_PADDING_FRAMES;

  if (!Number.isFinite(totalFrames) || totalFrames <= 0) {
    await cleanupEarly();
    throw new Error('総フレーム数の計算に失敗しました');
  }

  let outputFrame = 0;

  const startTime = performance.now();
  let lastYield = startTime;
  let encodedFrames = 0;
  let aborted = false;
  let drawErr = null;
  const contentTotalFrames = noteTotalFrames + freezeFrameCount;

  async function waitNextFrame() {
    const targetTime = startTime + (outputFrame / fps) * 1000;
    const waitTime = targetTime - performance.now();

    if (waitTime > 0) {
      await sleep(waitTime);
    }

    outputFrame++;

    const now = performance.now();
    if (outputFrame % 30 === 0 || outputFrame === totalFrames || now - lastYield >= 80) {
      const percent = totalFrames > 0
        ? Math.round((outputFrame / totalFrames) * 100)
        : 100;

      progressEl.textContent = `MediaRecorder録画中... ${percent}% (${outputFrame}/${totalFrames})`;
      lastYield = now;
      await sleep(0);
    }
  }

  try {
    // プリロール：最初のフレームを表示して録画立ち上がりの欠けを吸収する
    if (preRollFrameCount > 0) {
      log(`録画立ち上がり補正: 最初のフレームを${PRE_ROLL_SECONDS}s表示します`);

      for (let p = 0; p < preRollFrameCount; p++) {
        if (signal?.aborted) {
          aborted = true;
          break;
        }
        await waitNextFrame();
      }
    }

    if (!aborted && audioCtx && osc && gain) {
      const baseTime = audioCtx.currentTime + 0.003;

      scheduleAudioTimeline({
        audioCtx,
        osc,
        gain,
        groups,
        noteFrames,
        fps,
        audioTimingMode,
        audioWave,
        lastMultiplier,
        baseTime,
        freezeDuration: (freezeFrameCount + TAIL_PADDING_FRAMES) / fps
      });
    }

    const fxTimeline = createEffectTimeline({ effect, flips: fxSwitches, fps, noteFrames });
    let lastSource = null;
    let lastFlip = false;
    let lastFx = null;
    let lastBlend = null;

    async function drawFrame(source, flip, fx, blend) {
      const mixed = await mixer.resolve(source, blend);
      drawSourceFrame(ctx, mixed.image, flip, width, height, fx, mixed.blend);
    }

    try {
      outer: for (let i = 0; !aborted && i < noteFrames.length; i++) {
        cursor.startEvent(i);
        fxTimeline.startEvent(i);

        const flip = flips[i];

        for (let f = 0; f < noteFrames[i]; f++) {
          if (signal?.aborted) {
            aborted = true;
            break outer;
          }
          const source = cursor.next();

          lastFx = fxTimeline.next(flip);
          lastBlend = cursor.blend();
          await drawFrame(source, flip, lastFx, lastBlend);
          lastSource = source;
          lastFlip = flip;
          encodedFrames++;

          await waitNextFrame();
        }
      }

      if (audioCtx && gain) {
        const now = audioCtx.currentTime;
        gain.gain.cancelScheduledValues(now);
        gain.gain.setValueAtTime(0, now);
      }

      // 終了フリーズ中も、動きの続きがあれば描く（高速モードと同じ見た目にする）
      for (let i = 0; !aborted && i < freezeFrameCount; i++) {
        if (signal?.aborted) {
          aborted = true;
          break;
        }
        const fx = fxTimeline.next(lastFlip);
        if (lastSource && (fx || lastFx)) await drawFrame(lastSource, lastFlip, fx, lastBlend);
        lastFx = fx;
        encodedFrames++;
        await waitNextFrame();
      }

      // 録画末尾の欠け防止用テール
      for (let i = 0; !aborted && i < TAIL_PADDING_FRAMES; i++) {
        if (signal?.aborted) {
          aborted = true;
          break;
        }
        await waitNextFrame();
      }
    } catch (e) {
      drawErr = e;
      log(`録画途中でエラー: ${e?.message || e}`);
    }

    progressEl.textContent = aborted || drawErr ? '作成済み録画データを確定中...' : '録画データを確定中...';
    log('録画停止処理中...');

    try {
      if (typeof recorder.requestData === 'function') {
        recorder.requestData();
      }
    } catch (_) {
      // noop
    }

    try {
      if (recorder.state !== 'inactive') recorder.stop();
    } catch (e) {
      log(`recorder.stop失敗: ${e?.message || e}`);
    }

    const expectedSeconds = totalFrames / fps;
    const stopTimeoutMs = Math.max(aborted ? 5000 : 30000, expectedSeconds * 3000);

    const stopResult = await Promise.race([
      stopped.then(() => 'stopped'),
      sleep(stopTimeoutMs).then(() => 'timeout')
    ]);

    if (stopResult === 'timeout') {
      if (chunks.length > 0) {
        log('recorder.onstopが返ってきませんでしたが、取得済みデータで続行します');
      } else if (aborted) {
        const err = new Error('生成を中止しました');
        err.name = 'AbortError';
        throw err;
      } else {
        throw new Error('録画停止に失敗しました');
      }
    }

    if (!chunks.length) {
      if (aborted) {
        const err = new Error('生成を中止しました');
        err.name = 'AbortError';
        throw err;
      }
      throw drawErr || new Error('録画データが取得できませんでした');
    }

    const partial = aborted || !!drawErr;
    return {
      blob: new Blob(chunks, { type: mimeType || 'video/mp4' }),
      partial,
      aborted,
      reason: aborted ? 'ユーザーによる中止' : (drawErr ? (drawErr.message || String(drawErr)) : ''),
      encodedFrames,
      totalFrames: contentTotalFrames,
      encodedSeconds: encodedFrames / fps
    };
  } finally {
    if (osc) {
      try {
        osc.stop();
      } catch (_) {
        // noop
      }
    }

    if (audioCtx) {
      try {
        await audioCtx.close();
      } catch (_) {
        // noop
      }
    }

    canvas.remove();
    if (mixer.summary()) log(mixer.summary());
    if (flowInterp) {
      log(flowInterp.summary());
      flowInterp.dispose();
    }
  }
}
