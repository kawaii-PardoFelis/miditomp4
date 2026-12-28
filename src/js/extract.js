import { MP4BoxMod } from './vendor.js';
import { state } from './state.js';
import { $, MAX_IOS_FRAMES, ensureWorkCanvas, get2DContext, log, makeCanvas, progressEl, releaseFrames, sleep, snapshotVideo, workCanvas } from './util.js';

// ---------------------------------------------------------------
// Frame extraction
// ---------------------------------------------------------------
function makeAbortError() {
  const err = new Error('生成を中止しました');
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw makeAbortError();
}

export async function resetVideoToStart(video, startTime = 0) {
  video.pause();
  video.muted = true;
  video.preload = 'auto';
  video.playsInline = true;

  try {
    const p = video.play();

    if (p) {
      p.catch(() => {});
      await Promise.race([p, sleep(1000)]);
    }
  } catch (_) {
    // noop
  }

  try {
    video.pause();
  } catch (_) {
    // noop
  }

  if (video.readyState < 2) {
    const ready = await Promise.race([
      new Promise(resolve => {
        const ok = () => {
          cleanup();
          resolve(true);
        };

        const err = () => {
          cleanup();
          resolve(false);
        };

        const cleanup = () => {
          video.removeEventListener('loadeddata', ok);
          video.removeEventListener('canplay', ok);
          video.removeEventListener('error', err);
        };

        video.addEventListener('loadeddata', ok);
        video.addEventListener('canplay', ok);
        video.addEventListener('error', err);
      }),
      sleep(5000).then(() => false)
    ]);

    if (!ready) {
      log('動画準備が完全に完了していませんが、続行します');
    }
  }

  if (Math.abs(video.currentTime - startTime) > 0.01) {
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        cleanup();
        resolve();
      }, 2000);

      const onSeeked = () => {
        cleanup();
        resolve();
      };

      const cleanup = () => {
        clearTimeout(timer);
        video.removeEventListener('seeked', onSeeked);
      };

      video.addEventListener('seeked', onSeeked);
      video.currentTime = startTime;
    });
  }

  await sleep(100);
}

// シーク後のフレーム確定待ち。rVFCが来ればすぐ進み、来なければ30msで進む
export function waitFramePainted(video) {
  if ('requestVideoFrameCallback' in HTMLVideoElement.prototype) {
    return Promise.race([
      new Promise(resolve => video.requestVideoFrameCallback(() => resolve())),
      sleep(30)
    ]);
  }
  return sleep(30);
}

export async function extractWithRVFC(video, timeoutMs = 15000, maxDuration = 0, startTime = 0, signal = null) {
  throwIfAborted(signal);
  if (!('requestVideoFrameCallback' in HTMLVideoElement.prototype)) {
    throw new Error('requestVideoFrameCallback未対応');
  }

  const width = video.videoWidth;
  const height = video.videoHeight;

  if (!width || !height) {
    throw new Error('動画サイズを取得できません');
  }

  const frames = [];
  const times = [];

  await resetVideoToStart(video, startTime);

  video.muted = true;

  const playPromise = video.play();

  if (playPromise) {
    await playPromise.catch(e => {
      throw new Error(`video.play()失敗: ${e.message}`);
    });
  }

  log(`rVFCでフレーム抽出中...${maxDuration > 0 ? `（${startTime.toFixed(2)}sから${maxDuration.toFixed(2)}s制限）` : ''}`);

  const stopAt = maxDuration > 0 ? startTime + maxDuration : 0;

  let lastMediaTime = -1;

  // 途中で失敗したら、それまでに取ったフレームを解放してから投げる
  try {
    await new Promise((resolve, reject) => {
      let cancelled = false;

      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('rVFCタイムアウト'));
      }, timeoutMs);

      const onEnded = () => {
        cleanup();
        resolve();
      };

      const onAbort = () => {
        cleanup();
        reject(makeAbortError());
      };

      const cleanup = () => {
        cancelled = true;
        clearTimeout(timer);
        video.removeEventListener('ended', onEnded);
        signal?.removeEventListener('abort', onAbort);
      };

      video.addEventListener('ended', onEnded);
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const cb = (now, metadata) => {
        if (cancelled) return;

        (async () => {
          if (cancelled) return;

          try {
            if (metadata.mediaTime > lastMediaTime) {
              lastMediaTime = metadata.mediaTime;
              times.push(metadata.mediaTime);

              const frame = await snapshotVideo(video, width, height);

              if (cancelled) {
                releaseFrames([frame]);
                return;
              }

              frames.push(frame);

              if (frames.length % 20 === 0) {
                log(`rVFC: ${frames.length}フレーム取得`);
              }
            }

            if (stopAt > 0 && (metadata.mediaTime >= stopAt || video.currentTime >= stopAt)) {
              cleanup();
              resolve();
              return;
            }

            if (video.ended) {
              cleanup();
              resolve();
            } else {
              video.requestVideoFrameCallback(cb);
            }
          } catch (e) {
            cleanup();
            reject(e);
          }
        })();
      };

      video.requestVideoFrameCallback(cb);
    });
  } catch (e) {
    video.pause();
    releaseFrames(frames);
    throw e;
  }

  video.pause();

  if (frames.length < 2) {
    releaseFrames(frames);
    throw new Error('rVFCで十分なフレームを取得できませんでした');
  }

  let fps = 30;

  if (times.length >= 2) {
    const dt = times[times.length - 1] - times[0];
    if (dt > 0) fps = (times.length - 1) / dt;
  }

  if (!isFinite(fps) || fps <= 0 || fps > 240) fps = 30;

  return {
    frames,
    fps,
    width,
    height,
    method: 'rVFC'
  };
}

export async function extractBySeeking(video, fps = 30, maxDuration = 0, startTime = 0, signal = null) {
  throwIfAborted(signal);
  const width = video.videoWidth;
  const height = video.videoHeight;

  if (!width || !height) {
    throw new Error('動画サイズを取得できません');
  }

  const fullDuration = isFinite(video.duration) && video.duration > 0
    ? Math.max(0.05, video.duration - startTime)
    : (maxDuration > 0 ? maxDuration : 2);

  let duration = maxDuration > 0
    ? Math.min(fullDuration, maxDuration)
    : fullDuration;

  if (!Number.isFinite(duration) || duration <= 0) {
    duration = 2;
  }

  const count = Math.max(1, Math.ceil(duration * fps));
  const frames = [];

  await resetVideoToStart(video, startTime);

  log(`フォールバック: シークで${count}フレーム抽出中...${maxDuration > 0 ? `（${startTime.toFixed(2)}sから${duration.toFixed(2)}s）` : ''}`);

  // 途中で失敗したら、それまでに取ったフレームを解放してから投げる
  try {
    for (let i = 0; i < count; i++) {
      throwIfAborted(signal);
      const t = startTime + Math.max(0, Math.min(duration - 0.001, i / fps));

      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error(`シーク失敗(${i})`));
        }, 5000);

        const onSeeked = () => {
          cleanup();
          resolve();
        };

        const cleanup = () => {
          clearTimeout(timer);
          video.removeEventListener('seeked', onSeeked);
        };

        video.addEventListener('seeked', onSeeked);

        if (Math.abs(video.currentTime - t) < 0.001) {
          cleanup();
          resolve();
        } else {
          video.currentTime = t;
        }
      });

      await waitFramePainted(video);

      frames.push(await snapshotVideo(video, width, height));

      if (i % 10 === 0) {
        log(`シーク抽出: ${i + 1}/${count}`);
        await sleep(0);
      }
    }
  } catch (e) {
    releaseFrames(frames);
    throw e;
  }

  if (!frames.length) {
    throw new Error('シーク抽出でフレームを取得できませんでした');
  }

  return {
    frames,
    fps,
    width,
    height,
    method: 'seek-fallback'
  };
}

// fps: 元のタイムラインの刻み（30fps換算）。targetFps: 実際に拾う間隔（指定がなければ fps と同じ）
export async function extractBySeekingLimited(video, fps = 30, maxFrames = MAX_IOS_FRAMES, maxDuration = 0, startTime = 0, targetFps = fps, signal = null) {
  throwIfAborted(signal);
  const width = video.videoWidth;
  const height = video.videoHeight;

  if (!width || !height) {
    throw new Error('動画サイズを取得できません');
  }

  const fullDuration = isFinite(video.duration) && video.duration > 0
    ? Math.max(0.05, video.duration - startTime)
    : (maxDuration > 0 ? maxDuration : 2);

  let duration = maxDuration > 0
    ? Math.min(fullDuration, maxDuration)
    : fullDuration;

  if (!Number.isFinite(duration) || duration <= 0) {
    duration = 2;
  }

  const originalCount = Math.max(1, Math.ceil(duration * fps));
  const count = Math.min(maxFrames, Math.max(1, Math.ceil(duration * targetFps)));

  const frames = [];

  await resetVideoToStart(video, startTime);

  log(`間引きシーク抽出: ${count}フレーム / 元想定${originalCount}フレーム${maxDuration > 0 ? `（${startTime.toFixed(2)}sから${duration.toFixed(2)}s）` : ''}`);

  // 途中で失敗したら、それまでに取ったフレームを解放してから投げる
  try {
    for (let i = 0; i < count; i++) {
      throwIfAborted(signal);
      const t = startTime + (count <= 1
        ? 0
        : Math.max(0, Math.min(duration - 0.001, (duration * i) / count)));

      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error(`シーク失敗(${i})`));
        }, 5000);

        const onSeeked = () => {
          cleanup();
          resolve();
        };

        const cleanup = () => {
          clearTimeout(timer);
          video.removeEventListener('seeked', onSeeked);
        };

        video.addEventListener('seeked', onSeeked);

        if (Math.abs(video.currentTime - t) < 0.001) {
          cleanup();
          resolve();
        } else {
          video.currentTime = t;
        }
      });

      await waitFramePainted(video);

      frames.push(await snapshotVideo(video, width, height));

      if (i % 10 === 0) {
        log(`間引きシーク抽出: ${i + 1}/${count}`);
        await sleep(0);
      }
    }
  } catch (e) {
    releaseFrames(frames);
    throw e;
  }

  if (!frames.length) {
    throw new Error('間引きシーク抽出でフレームを取得できませんでした');
  }

  return {
    frames,
    fps,
    width,
    height,
    method: 'seek-limited',
    sourceFrameCount: originalCount,
    frameTimeScale: originalCount / frames.length
  };
}

// ---------------------------------------------------------------
// mp4box.js + VideoDecoder による高速フレーム抽出
// ---------------------------------------------------------------
export function getMP4Box() {
  return MP4BoxMod.createFile ? MP4BoxMod : MP4BoxMod.default;
}

// avcC / hvcC などのデコーダ設定バイト列を取り出す
export function getCodecDescription(file, trackId) {
  const MP4Box = getMP4Box();
  const trak = file.getTrackById(trackId);

  for (const entry of trak.mdia.minf.stbl.stsd.entries) {
    const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;

    if (box) {
      const stream = new MP4Box.DataStream(undefined, 0, MP4Box.DataStream.BIG_ENDIAN);
      box.write(stream);
      return new Uint8Array(stream.buffer, 8); // ボックスヘッダ8バイトを除く
    }
  }

  return undefined;
}

// tkhd の回転行列から角度を得る（iPhoneの縦動画は90°が入っている）
export function getRotationDegrees(track) {
  const m = track.matrix;
  if (!m || m.length < 2) return 0;

  const a = m[0] / 65536;
  const b = m[1] / 65536;

  let deg = Math.round(Math.atan2(b, a) * 180 / Math.PI);
  deg = ((deg % 360) + 360) % 360;

  return [0, 90, 180, 270].includes(deg) ? deg : 0;
}

// video 要素がメタデータを出さないとき（iOS の HTML ビューアなど）の予備: ファイルを mp4box で解析して大きさと長さを得る
// 解析結果（サンプル一覧）は抱えない。回転（縦動画）を反映した表示上の縦横を返す
export async function probeVideoMeta(buffer) {
  const { info, track } = await demuxMp4(buffer);
  const rotation = getRotationDegrees(track);
  let width = track.video?.width || track.track_width;
  let height = track.video?.height || track.track_height;
  if (rotation === 90 || rotation === 270) [width, height] = [height, width];
  const duration = track.duration && track.timescale
    ? track.duration / track.timescale
    : (info.duration && info.timescale ? info.duration / info.timescale : 0);
  return { width, height, duration, rotation, codec: track.codec };
}

// 出力した mp4 の中身（トラックの構成・音声の設定）を文字にする（音が出ない報告の原因調べ用）
export async function describeOutputMp4(blob) {
  const buffer = await blob.arrayBuffer();
  const MP4Box = getMP4Box();
  const file = MP4Box.createFile();
  const info = await new Promise((resolve, reject) => {
    file.onError = (e) => reject(new Error(`mp4box: ${e}`));
    file.onReady = resolve;
    buffer.fileStart = 0;
    file.appendBuffer(buffer);
    file.flush();
    setTimeout(() => reject(new Error('解析できません')), 3000);
  });
  const a = info.audioTracks?.[0];
  const v = info.videoTracks?.[0];
  let text = `映像=${v ? `${v.codec} ${v.nb_samples}コマ` : 'なし'} / 音声=`;
  if (!a) return text + 'トラックなし';
  text += `${a.codec} ${a.audio?.sample_rate}Hz ${a.audio?.channel_count}ch ${a.nb_samples}個 長さ=${(a.duration / a.timescale).toFixed(2)}秒`;
  // esds の設定情報（AudioSpecificConfig）の中身
  try {
    const trak = file.getTrackById(a.id);
    const entry = trak.mdia.minf.stbl.stsd.entries[0];
    const dsi = entry.esds?.esd?.descs?.[0]?.descs?.[0]?.data;
    text += ` / 設定情報=${dsi && dsi.length ? Array.from(dsi).map(x => x.toString(16).padStart(2, '0')).join('') : 'なし（空）'}`;
  } catch (_) {
    text += ' / 設定情報=読めません';
  }
  return text;
}

export function demuxMp4(buffer) {
  return new Promise((resolve, reject) => {
    const MP4Box = getMP4Box();
    const file = MP4Box.createFile();
    let info = null;
    let track = null;
    const samples = [];

    file.onError = (e) => reject(new Error(`mp4box: ${e}`));

    file.onReady = (i) => {
      info = i;
      track = i.videoTracks?.[0];

      if (!track) {
        reject(new Error('映像トラックが見つかりません'));
        return;
      }

      file.setExtractionOptions(track.id, null, { nbSamples: Infinity });
      file.start();
    };

    file.onSamples = (id, user, s) => {
      for (const x of s) samples.push(x);
    };

    buffer.fileStart = 0;
    file.appendBuffer(buffer);
    file.flush();

    // onSamplesは同期的に来るが念のため1tick待つ
    setTimeout(() => {
      if (!track) {
        reject(new Error('MP4として解析できませんでした'));
        return;
      }

      resolve({
        file,
        info,
        track,
        samples,
        description: getCodecDescription(file, track.id)
      });
    }, 0);
  });
}

// 1回の生成中はチョップごとに解析し直さないよう、デマックス結果を使い回す。
// サンプルデータを丸ごと抱えるので、生成が終わったら clearDemuxCache() で必ず捨てる（iOSのメモリ対策）
let demuxCache = null;

export function clearDemuxCache() {
  demuxCache = null;
}

async function demuxCached(fileBuffer) {
  if (demuxCache && demuxCache.buffer === fileBuffer) return demuxCache.result;

  // 複製せずに渡す（mp4box は中身を書き換えず、サンプルは別の配列に写す。動画ファイル1つ分のメモリを節約）
  const result = await demuxMp4(fileBuffer);
  demuxCache = { buffer: fileBuffer, result };
  return result;
}

// targetFps: 拾う間隔。タイムライン（sourceFrameCount）は常に30fps換算で、frameTimeScale で対応付ける（30より大きければ1未満）
export async function extractWithDecoder(fileBuffer, maxDuration = 0, maxFrames = MAX_IOS_FRAMES, startTime = 0, targetFps = 30, signal = null) {
  throwIfAborted(signal);
  if (typeof VideoDecoder === 'undefined' || typeof EncodedVideoChunk === 'undefined') {
    throw new Error('VideoDecoder未対応');
  }

  if (!fileBuffer) throw new Error('動画ファイルのデータがありません');

  const t0 = performance.now();
  const { track, samples, description } = await demuxCached(fileBuffer);

  if (!samples.length) throw new Error('サンプルがありません');

  const config = {
    codec: track.codec,
    codedWidth: track.video?.width || track.track_width,
    codedHeight: track.video?.height || track.track_height,
    description,
    optimizeForLatency: false
  };

  const support = await VideoDecoder.isConfigSupported(config);
  if (!support.supported) throw new Error(`デコード未対応のコーデック: ${track.codec}`);

  const rotation = getRotationDegrees(track);

  // Bフレームのある動画は、最初に表示されるフレームの時刻（cts）が0でなく数コマ分ずれている
  // （編集リストでずらして0秒に見せている）。そのままだと先頭に同じフレームが数枚並び、
  // ノートの頭でチョップを再生し直すたびに一瞬止まって見えるので、最初の表示時刻を0秒とする
  let ctsOffset = Infinity;
  for (const s of samples) ctsOffset = Math.min(ctsOffset, s.cts / s.timescale);
  if (!Number.isFinite(ctsOffset) || ctsOffset < 0 || ctsOffset > 1) ctsOffset = 0;
  const trackDuration = track.duration / track.timescale;
  const available = Math.max(0.05, trackDuration - startTime);

  let duration = maxDuration > 0 ? Math.min(available, maxDuration) : available;
  if (!Number.isFinite(duration) || duration <= 0) duration = available || 2;

  // 従来の間引き抽出と同じ意味のグリッド（30fps換算）
  const fps = 30;
  const originalCount = Math.max(1, Math.ceil(duration * fps));
  const count = Math.min(maxFrames, Math.max(1, Math.ceil(duration * targetFps)));
  // 各コマの少し内側（1/4）の時刻で拾う（境目だと丸め誤差や29.97fpsで、同じフレームが2枚続いて1コマ止まって見える）
  const targets = Array.from({ length: count }, (_, k) => startTime + (count <= 1 ? 0 : (duration * (k + 0.25)) / count));

  const outW = state.outputTarget.w;
  const outH = state.outputTarget.h;
  const ctx = ensureWorkCanvas(outW, outH);

  log(`VideoDecoder抽出: ${track.codec} / 回転${rotation}° / ${count}フレーム（${startTime.toFixed(2)}sから${duration.toFixed(2)}s）`);

  const frames = [];
  let k = 0;
  let headRepeat = 0;
  let uniqueFrames = 0;
  let pending = 0;
  let chain = Promise.resolve();
  let decodeError = null;

  function drawRotated(frame) {
    ctx.save();
    ctx.clearRect(0, 0, outW, outH);

    if (rotation === 90) {
      ctx.translate(outW, 0);
      ctx.rotate(Math.PI / 2);
      ctx.drawImage(frame, 0, 0, outH, outW);
    } else if (rotation === 180) {
      ctx.translate(outW, outH);
      ctx.rotate(Math.PI);
      ctx.drawImage(frame, 0, 0, outW, outH);
    } else if (rotation === 270) {
      ctx.translate(0, outH);
      ctx.rotate(-Math.PI / 2);
      ctx.drawImage(frame, 0, 0, outH, outW);
    } else {
      ctx.drawImage(frame, 0, 0, outW, outH);
    }

    ctx.restore();
  }

  async function handleFrame(frame) {
    try {
      const ts = frame.timestamp / 1e6 - ctsOffset;
      const end = ts + (frame.duration ? frame.duration / 1e6 : 1 / fps);

      if (k < count && targets[k] < end) {
        drawRotated(frame);
        const k0 = k;

        // 同じデコード結果を何コマかで使うとき（24fps素材など）は、同じ画像を使い回す。
        // メモリが減り、エンコード時も「同じ絵」と分かるので描き直しと読み戻しが省ける
        const bmp = typeof createImageBitmap === 'function'
          ? await createImageBitmap(workCanvas)
          : (() => {
            const c = makeCanvas(outW, outH);
            get2DContext(c, 'フレーム保存用キャンバス').drawImage(workCanvas, 0, 0);
            return c;
          })();

        uniqueFrames++;

        while (k < count && targets[k] < end) {
          frames.push(bmp);
          k++;
        }

        // 先頭で同じフレームが何枚も並んだら記録（ノートの頭で止まって見える原因）
        if (k0 === 0) headRepeat = k;
      }
    } finally {
      frame.close();
      pending--;
    }
  }

  const decoder = new VideoDecoder({
    output: (frame) => {
      pending++;
      // 1枚の失敗で後続が止まる（frame.close() されず pending が減らない）のを防ぐ
      chain = chain.then(() => handleFrame(frame)).catch((e) => { decodeError = decodeError || e; });
    },
    error: (e) => { decodeError = e; }
  });

  // 途中で失敗したら、デコーダを閉じ、それまでに取ったフレームを解放してから投げる
  try {
    decoder.configure(config);

    const stopTime = startTime + duration + 0.5;

    // 開始位置の直前のキーフレームからデコードする
    let firstSample = 0;
    for (let i = 0; i < samples.length; i++) {
      if (samples[i].is_sync && samples[i].cts / samples[i].timescale - ctsOffset <= startTime + 0.001) firstSample = i;
    }

    for (let i = firstSample; i < samples.length; i++) {
      throwIfAborted(signal);
      const s = samples[i];
      const cts = s.cts / s.timescale - ctsOffset;

      // 必要区間を過ぎたら、キーフレームでない限り打ち切り（B/Pフレームの参照ずれ防止で少し余裕）
      if (cts > stopTime && k >= count) break;
      if (cts > stopTime + 1) break;

      decoder.decode(new EncodedVideoChunk({
        type: s.is_sync ? 'key' : 'delta',
        timestamp: Math.round((s.cts * 1e6) / s.timescale),
        duration: Math.round((s.duration * 1e6) / s.timescale),
        data: s.data
      }));

      if (decodeError) throw decodeError;

      // iOSはVideoFrameを溜めすぎるとデコーダが止まるので詰まり防止
      while (decoder.decodeQueueSize > 8 || pending > 3) {
        throwIfAborted(signal);
        await sleep(1);
        if (decodeError) throw decodeError;
      }

      if (i % 30 === 0) {
        progressEl.textContent = `ステップ1/3: デコード中... ${k}/${count}`;
      }
    }

    await decoder.flush();
    await chain;
    decoder.close();

    if (decodeError) throw decodeError;
  } catch (e) {
    try {
      if (decoder.state !== 'closed') decoder.close();
    } catch (_) {
      // noop
    }
    await chain;
    releaseFrames(frames);
    throw e;
  }

  // 末尾が足りないときは最後のフレームで埋める
  while (frames.length && frames.length < count) {
    frames.push(frames[frames.length - 1]);
  }

  if (!frames.length) throw new Error('デコードでフレームを取得できませんでした');

  log(`VideoDecoder抽出完了: ${frames.length}枚（画像${uniqueFrames}枚）/ ${((performance.now() - t0) / 1000).toFixed(2)}s`
    + (ctsOffset > 0 ? ` / 表示開始のずれ${(ctsOffset * 1000).toFixed(0)}msを補正` : '')
    + (headRepeat > 1 ? ` / 先頭の同じフレーム${headRepeat}枚` : ''));

  return {
    frames,
    fps,
    width: outW,
    height: outH,
    method: 'mp4box+VideoDecoder',
    sourceFrameCount: originalCount,
    frameTimeScale: originalCount / frames.length
  };
}

// targetFps: 抽出fpsの指定（null なら自動＝30fps換算で maxFrames まで間引く）
export async function extractFrames(video, limitIOS = false, maxDuration = 0, startTime = 0, maxFrames = MAX_IOS_FRAMES, targetFps = null, signal = null) {
  throwIfAborted(signal);
  const pickFps = targetFps || 30;

  // 抽出用の動画が読めていない（大きさが出ない）のにプレビュー側は読めているときは、プレビュー側から抽出する
  // （iOS のビューアなどで、同時に2つ目の video が読み込めないことがある）
  if (!(video.videoWidth > 0)) {
    const alt = $('rangePreview');
    if (alt && alt !== video && alt.videoWidth > 0) {
      log('抽出用の動画が読めていないため、プレビューの動画から抽出します');
      video = alt;
    }
  }

  const fullDuration = isFinite(video.duration) && video.duration > 0 ? Math.max(0, video.duration - startTime) : 0;

  const effectiveDuration = maxDuration > 0
    ? (fullDuration > 0 ? Math.min(fullDuration, maxDuration) : maxDuration)
    : fullDuration;

  const estimatedFrames = Math.max(1, Math.ceil(effectiveDuration * 30));

  // 最優先: mp4box.js + VideoDecoder（シーク不要で速い）
  if (state.sourceFileBuffer) {
    // 画像メモリが足りず ImageBitmap が作れなくなったときは、枚数を半分にして取り直す（最大2回）。
    // 時間の対応は frameTimeScale が持つので、枚数が減っても映像のタイミングは変わらない（動きが粗くなるだけ）
    let tryFrames = maxFrames;
    for (let attempt = 0; ; attempt++) {
      throwIfAborted(signal);
      try {
        return await extractWithDecoder(state.sourceFileBuffer, maxDuration, tryFrames, startTime, pickFps, signal);
      } catch (e) {
        if (e?.name === 'AbortError' || signal?.aborted) throw e;
        const msg = String(e?.message || e);
        const memoryLike = /ImageBitmap|can't be rendered|memory|allocate|Out of/i.test(msg);
        if (memoryLike && attempt < 2 && tryFrames > 8) {
          tryFrames = Math.max(8, Math.floor(tryFrames / 2));
          log(`VideoDecoder抽出失敗: ${msg} → 画像メモリ不足とみなし、${tryFrames}枚に減らして取り直します`);
          await sleep(300);
          continue;
        }
        log(`VideoDecoder抽出失敗: ${msg} → 従来の抽出に切り替えます`
          + (memoryLike ? '（画像メモリ不足の可能性。出力解像度か抽出fpsを下げてください）' : ''));
        break;
      }
    }
  }

  // ループトリミング中・抽出fps指定時は、必要な区間を決まった間隔でシーク抽出する
  if (maxDuration > 0 || targetFps) {
    try {
      return await extractBySeekingLimited(video, 30, maxFrames, maxDuration, startTime, pickFps, signal);
    } catch (e) {
      if (e?.name === 'AbortError' || signal?.aborted) throw e;
      log(`トリミング間引き抽出失敗: ${e.message}`);
    }
  }

  if (limitIOS && estimatedFrames > maxFrames) {
    try {
      log(`iOS長時間動画対策: シーク間引き抽出を使用します（目標${maxFrames}フレーム）`);
      return await extractBySeekingLimited(video, 30, maxFrames, maxDuration, startTime, pickFps, signal);
    } catch (e) {
      if (e?.name === 'AbortError' || signal?.aborted) throw e;
      log(`間引き抽出失敗: ${e.message}`);
    }
  }

  try {
    const r = await extractWithRVFC(video, 15000, maxDuration, startTime, signal);

    if (r.frames.length >= 2) {
      return {
        ...r,
        sourceFrameCount: r.frames.length,
        frameTimeScale: 1
      };
    }

    throw new Error('rVFCのフレーム数が不足');
  } catch (e) {
    if (e?.name === 'AbortError' || signal?.aborted) throw e;
    log(`rVFC抽出失敗: ${e.message}`);

    const r = await extractBySeeking(video, 30, maxDuration, startTime, signal);

    return {
      ...r,
      sourceFrameCount: r.frames.length,
      frameTimeScale: 1
    };
  }
}
