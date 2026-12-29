import { Midi } from './vendor.js';
import { state } from './state.js';
import { $, AUTO_FRAME_MEMORY_MB, IOS_FRAME_MEMORY_MB, LOOP_TRIM_MARGIN_SECONDS, MAX_FIXED_FPS_FRAMES, MAX_IOS_FRAMES, canUseRife, computeTargetSize, iosLimited, isIOS, log, progressEl, releaseFrames, sourceVideo } from './util.js';
import { applyMidiTrackNames, buildNoteFramesFromGroups, computeEventClips, computeMaxLoopSeconds, formatTrackDetail, groupNotes, mergeMidiTrackNotes } from './notes.js';
import { getChops, rangePreview, resetChops, videoFullDuration } from './range.js';
import { getActiveNotes, getNoteSource, roll, rollBpm, rollStop } from './pianoroll.js';
import { clearDemuxCache, describeOutputMp4, extractFrames, probeVideoMeta } from './extract.js';
import { generateWithWebCodecs, hasWebCodecsVideo } from './encode-webcodecs.js';
import { generateWithMediaRecorder } from './encode-recorder.js';
import { describeEffect, initEffectUI, readEffectSettings } from './effects.js';
import { initInterpUI, readInterpSettings } from './mix.js';
import './tabs.js';
import { getEncoderMode } from './settings.js';
import { initPWA } from './pwa.js';
import { closeMenu, getSpeedEase } from './modes.js';

export function showError(err) {
  const msg = err?.message || String(err);
  progressEl.textContent = `エラー: ${msg}`;
  log(`ERROR: ${msg}`);
  updateGenerateButton();
}

export let currentBlob = null;
export let currentUrl = null;
let activeAbort = null;

function setGenerating(on) {
  document.body.classList.toggle('is-generating', on);
  const cancelBtn = $('cancelBtn');
  if (cancelBtn) {
    cancelBtn.hidden = !on;
    cancelBtn.disabled = false;
    cancelBtn.textContent = '中止';
  }
  const outBtn = $('outMenuBtn');
  if (outBtn) outBtn.disabled = on;
}

export function updateGenerateButton() {
  if (activeAbort) {
    $('generateBtn').disabled = true;
    return;
  }

  let rollCount = 0;
  try {
    rollCount = roll.notes.length; // 初期化前に呼ばれても落ちないように
  } catch (_) {
    rollCount = 0;
  }

  const notesReady = $('noteSource')?.value === 'roll' ? rollCount > 0 : state.midiReady;

  $('generateBtn').disabled = !(notesReady && state.videoReady);
}

// ---------------------------------------------------------------
// MIDI
// ---------------------------------------------------------------
$('midiFile').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;

  try {
    log('MIDI読み込み開始');

    const buf = await file.arrayBuffer();
    state.currentMidi = new Midi(buf);
    const { mergedCount } = applyMidiTrackNames(state.currentMidi, buf);
    if (mergedCount > 0) {
      log(`チャンネル分割されたトラックを統合しました（${mergedCount}件）`);
    }

    const sel = $('trackSelect');
    sel.innerHTML = '';

    if (!state.currentMidi.tracks.length) {
      throw new Error('MIDIにトラックがありません');
    }

    const ppq = state.currentMidi.header?.ppq || 480;
    state.currentMidi.tracks.forEach((track, i) => {
      const opt = document.createElement('option');
      opt.value = i;
      opt.textContent = `${i}: ${track.name || '名前なし'}（${formatTrackDetail(track, ppq)}）`;
      sel.appendChild(opt);
    });

    // 最初はノートのある一番前のトラックを既定選択にする
    const firstWithNotes = state.currentMidi.tracks.findIndex(t => t.notes?.length);
    const initialIdx = Math.max(0, firstWithNotes);
    state.selectedTracks = firstWithNotes >= 0 ? [firstWithNotes] : [];
    sel.value = String(initialIdx);
    sel.disabled = false;
    sel.onchange = updateNotes;
    updateNotes();

    // ピアノロール側に「読み込めた」ことを知らせる（トラック選択パネル更新・取り込み）
    $('trackBtn').disabled = false;
    document.dispatchEvent(new CustomEvent('midiloaded'));

    log('MIDI解析完了');
  } catch (err) {
    showError(err);
  } finally {
    // 同じファイルを選び直しても読み込めるように
    e.target.value = '';
  }
});

export function updateNotes() {
  if (!state.currentMidi) return;

  const indices = state.selectedTracks.length
    ? state.selectedTracks
    : [Number($('trackSelect').value || 0)];
  const tracks = indices
    .map(i => state.currentMidi.tracks[i])
    .filter(Boolean);

  if (!tracks.length) {
    state.midiNotes = [];
    state.midiReady = false;
    updateGenerateButton();
    return;
  }

  const merged = tracks.length === 1 ? (tracks[0].notes || []) : mergeMidiTrackNotes(tracks);
  state.midiNotes = merged
    .map(n => ({
      time: n.time,
      duration: n.duration,
      midi: n.midi
    }))
    .sort((a, b) => a.time - b.time);

  state.midiReady = state.midiNotes.length > 0;
  if (tracks.length === 1) {
    const idx = indices[0];
    const nameLabel = tracks[0].name ? `（${tracks[0].name}）` : '';
    log(`トラック${idx}${nameLabel}を選択: ${state.midiNotes.length}ノート`);
  } else {
    log(`${tracks.length}トラック（${indices.join(', ')}）を選択: ${state.midiNotes.length}ノート`);
  }

  if (state.midiNotes.length > 0) {
    const preview = state.midiNotes
      .slice(0, 5)
      .map(n => `[${n.time.toFixed(3)}s MIDI:${n.midi} dur:${n.duration.toFixed(3)}]`)
      .join(', ');

    log(`MIDIノート先頭: ${preview}...`);
  }

  updateGenerateButton();
}

// ---------------------------------------------------------------
// Video
// ---------------------------------------------------------------
// video のどれかが大きさを出すまで待つ。iOS では loadedmetadata が来ない・遅れることがあるので、
// イベントに加えて readyState も見回る。全部がエラーになったらすぐ失敗
function waitVideoMeta(videos, timeoutMs) {
  return new Promise((resolve, reject) => {
    let done = false;
    let errors = 0;
    const offs = [];

    const finish = (v, err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(poll);
      offs.forEach(f => f());
      if (err) reject(err);
      else resolve(v);
    };

    const check = () => {
      for (const v of videos) {
        if (v.readyState >= 1 && v.videoWidth > 0 && v.videoHeight > 0) {
          finish(v);
          return;
        }
      }
    };

    for (const v of videos) {
      const onErr = () => {
        errors++;
        if (errors >= videos.length) {
          const code = v.error?.code ? `（エラーコード${v.error.code}）` : '';
          finish(null, new Error(`動画を読み込めませんでした${code}`));
        }
      };
      for (const ev of ['loadedmetadata', 'loadeddata', 'durationchange', 'canplay']) {
        v.addEventListener(ev, check);
        offs.push(() => v.removeEventListener(ev, check));
      }
      v.addEventListener('error', onErr);
      offs.push(() => v.removeEventListener('error', onErr));
    }

    const timer = setTimeout(() => finish(null, new Error('タイムアウト')), timeoutMs);
    const poll = setInterval(check, 250);
    check();
  });
}

// 動画の選び口は2つ（VIDEOタブのファイル欄・ディスプレイをタップ）
async function onVideoFileChange(e) {
  const file = e.target.files?.[0];
  if (!file) return;

  try {
    log(`動画読み込み開始: ${file.name}（${(file.size / 1024 / 1024).toFixed(1)}MB / ${file.type || '種類不明'}）`);

    state.sourceFileBuffer = null;
    state.videoMeta = null;
    clearDemuxCache();

    // 先に video を開く（ファイル全体の読み込みを待ってからだと、iOS がタップ直後とみなさず読み込みを始めないことがある）
    // ファイル全体の読み込み（高速な抽出用）は並行して進める
    const url = URL.createObjectURL(file);
    const bufferPromise = file.arrayBuffer().catch((e) => {
      log(`動画データの読み込みに失敗（従来方式で抽出します）: ${e?.message || e}`);
      return null;
    });

    let meta = null;
    for (let attempt = 1; attempt <= 2 && !meta; attempt++) {
      for (const v of [sourceVideo, rangePreview]) {
        v.muted = true;
        v.preload = 'auto';
        v.src = url;
        v.load();
      }
      try {
        const v = await waitVideoMeta([sourceVideo, rangePreview], 8000);
        meta = { width: v.videoWidth, height: v.videoHeight, duration: v.duration, from: v === sourceVideo ? 'video' : 'プレビュー' };
      } catch (e) {
        log(`動画メタデータ待ち ${attempt}回目: ${e.message}`);
      }
    }

    state.sourceFileBuffer = await bufferPromise;

    // それでも出ないときは、ファイルを直接解析して大きさと長さを取る（生成は VideoDecoder 経路で進められる）
    if (!meta && state.sourceFileBuffer) {
      try {
        const p = await probeVideoMeta(state.sourceFileBuffer);
        if (p.width > 0 && p.height > 0) {
          meta = { width: p.width, height: p.height, duration: p.duration, from: `ファイル解析（${p.codec} / 回転${p.rotation}°）` };
          log('注意: 動画の表示（プレビュー）が読み込めていません。生成はできますが、範囲の再生などは動かないことがあります');
        }
      } catch (e) {
        log(`ファイル解析でもメタデータを取得できませんでした: ${e?.message || e}`);
      }
    }

    if (!meta) throw new Error('動画メタデータ取得タイムアウト');
    state.videoMeta = meta;

    log(`動画メタデータ: ${meta.width}x${meta.height}, duration=${meta.duration}（取得元: ${meta.from}）`);

    resetChops(file.name.replace(/\.[^.]+$/, ''));
    $('rangeSection').hidden = false;
    $('chopEmptyHint').hidden = true;
    $('videoRangeFold').hidden = false;
    $('vidSelectBtn').disabled = false;
    $('displayEmpty').hidden = true;
    showDisplay('source');

    state.videoReady = true;
    updateGenerateButton();
  } catch (err) {
    showError(err);
  }
}

$('videoFile').addEventListener('change', onVideoFileChange);
$('videoFilePick').addEventListener('change', onVideoFileChange);

// ---------------------------------------------------------------
// ディスプレイ（素材のプレビューと出力結果を切り替えて1つの画面に出す）・右の操作ボタン
// ---------------------------------------------------------------
function showDisplay(view) {
  const hasOutput = !!$('outputVideo').getAttribute('src');
  const output = view === 'output' && hasOutput;

  if (output && !rangePreview.paused) rangePreview.pause();
  if (!output && !$('outputVideo').paused) $('outputVideo').pause();

  rangePreview.hidden = output;
  $('outputVideo').hidden = !output;
  $('displaySwitch').hidden = !hasOutput;

  for (const btn of $('displaySwitch').querySelectorAll('button')) {
    btn.classList.toggle('active', btn.dataset.view === (output ? 'output' : 'source'));
  }
}

function setResultReady(ready) {
  $('shareBtn').disabled = !ready;
  $('downloadLink').classList.toggle('disabled', !ready);
  $('downloadLink').setAttribute('aria-disabled', ready ? 'false' : 'true');
  if (ready && currentUrl) $('downloadLink').href = currentUrl;
  else $('downloadLink').removeAttribute('href');
  $('resultExtra').hidden = !ready;
}

// 範囲の再生・シーク（スライダー操作など）をしたら素材の表示に戻す
rangePreview.addEventListener('play', () => showDisplay('source'));
rangePreview.addEventListener('seeking', () => {
  if (rangePreview.hidden) showDisplay('source');
});

// CHOPタブでは素材を出す（切り出す範囲を見ながら編集する）
document.addEventListener('tabchange', (e) => {
  if (e.detail?.tab === 'chop') showDisplay('source');
});

$('displaySwitch').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-view]');
  if (btn) showDisplay(btn.dataset.view);
});

$('logBtn').addEventListener('click', () => {
  const show = $('log').hidden;
  $('log').hidden = !show;
  $('logTools').hidden = !show;
  $('logBtn').setAttribute('aria-pressed', show ? 'true' : 'false');
  if (show) $('log').scrollTop = $('log').scrollHeight;
});

// ログのコピー・共有・拡大（テスターが報告しやすいように）
function copyTextFallback(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.cssText = 'position:fixed;left:0;top:0;opacity:0;';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  ta.setSelectionRange(0, text.length);
  let ok = false;
  try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
  ta.remove();
  return ok;
}

$('logCopyBtn').addEventListener('click', async () => {
  const text = $('log').textContent;
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch (e) {
    ok = copyTextFallback(text);
  }
  const btn = $('logCopyBtn');
  btn.textContent = ok ? 'コピーしました' : 'コピーできません（共有を使う）';
  setTimeout(() => { btn.textContent = 'ログをコピー'; }, 2000);
});

$('logShareBtn').addEventListener('click', async () => {
  const text = $('log').textContent;
  if (!navigator.share) {
    $('logShareBtn').textContent = '共有できません';
    setTimeout(() => { $('logShareBtn').textContent = 'ログを共有'; }, 2000);
    return;
  }
  try {
    const file = new File([text], 'miditomp4-log.txt', { type: 'text/plain' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file] });
    } else {
      await navigator.share({ text });
    }
  } catch (e) {
    // キャンセルは無視
  }
});

$('logSizeBtn').addEventListener('click', () => {
  const big = $('log').classList.toggle('big');
  $('logSizeBtn').textContent = big ? '小さく表示' : '大きく表示';
  $('log').scrollTop = $('log').scrollHeight;
});


// ---------------------------------------------------------------
// Share / download helpers
// ---------------------------------------------------------------
export function filenameForBlob(blob) {
  if (!blob) return 'output.mp4';

  if (blob.type && blob.type.includes('mp4')) {
    return 'output.mp4';
  }

  if (blob.type && blob.type.includes('quicktime')) {
    return 'output.mov';
  }

  if (blob.type && blob.type.includes('webm')) {
    return 'output.webm';
  }

  return 'output.mp4';
}

export function ensureCurrentUrl() {
  if (!currentBlob) return null;

  if (!currentUrl) {
    currentUrl = URL.createObjectURL(currentBlob);
  }

  return currentUrl;
}

export async function shareCurrentBlob() {
  if (!currentBlob) {
    alert('まだ動画が生成されていません');
    return;
  }

  const filename = filenameForBlob(currentBlob);

  try {
    if (typeof File === 'undefined') {
      throw new Error('File API未対応');
    }

    const file = new File([currentBlob], filename, {
      type: currentBlob.type || 'video/mp4'
    });

    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({
        files: [file],
        title: 'MIDI同期動画',
        text: 'MIDI同期動画ジェネレーターで生成した動画です'
      });

      return true;
    }

    throw new Error('この環境はファイル共有に対応していません');
  } catch (err) {
    if (err?.name === 'AbortError') {
      return false;
    }

    log(`共有失敗: ${err?.message || err}`);

    const url = ensureCurrentUrl();

    if (url) {
      const win = window.open(url, '_blank');

      if (!win) {
        window.location.href = url;
      }
    }

    return false;
  }
}

export function openCurrentBlobInNewTab() {
  if (!currentBlob) {
    alert('まだ動画が生成されていません');
    return;
  }

  const url = ensureCurrentUrl();

  if (!url) return;

  const win = window.open(url, '_blank');

  if (!win) {
    window.location.href = url;
  }
}

$('shareBtn').addEventListener('click', async () => {
  await shareCurrentBlob();
});

$('openBtn').addEventListener('click', () => {
  openCurrentBlobInNewTab();
});

// ---------------------------------------------------------------
// Generate
// ---------------------------------------------------------------
$('cancelBtn')?.addEventListener('click', () => {
  if (!activeAbort || activeAbort.signal.aborted) return;
  $('cancelBtn').disabled = true;
  $('cancelBtn').textContent = '中止中...';
  progressEl.textContent = '中止処理中...（作成済みデータがあれば保存します）';
  log('ユーザーにより生成を中止しました');
  activeAbort.abort();
});

$('generateBtn').addEventListener('click', async () => {
  if (activeAbort) return;

  // 抽出したフレーム。生成が終わったら（失敗しても）すぐ解放する
  const clips = [];
  const controller = new AbortController();
  const { signal } = controller;

  try {
    if (getNoteSource() === 'roll') {
      if (!roll.notes.length) throw new Error('ピアノロールにノートを置いてください。');
      rollStop();
    } else if (!state.midiReady) {
      throw new Error('MIDIを読み込んでください。');
    }
    if (!state.videoReady) throw new Error('動画を読み込んでください。');

    activeAbort = controller;
    closeMenu();
    setGenerating(true);
    $('generateBtn').disabled = true;
    setResultReady(false);
    showDisplay('source');

    // 生成中に UI を触られても設定が揺れないよう、開始時点で全設定を確定する
    const encoderMode = getEncoderMode();
    const resolutionMode = $('outputResolution')?.value || 'auto';
    const outputFpsSetting = Number($('outputFps')?.value);
    const lastMultiplier = Number($('lastMultiplier').value || 1.5);
    const playMode = $('playMode').value;
    const flipMode = $('flipMode').value;
    const reverseMode = $('reverseMode')?.value || 'none';
    const speedEase = getSpeedEase();
    const frameInterpValue = $('frameInterp')?.value || 'none';
    const mixSettings = readInterpSettings();
    const effectSettings = readEffectSettings();
    const shortVideoMode = $('shortVideoMode')?.value || 'freeze';
    const audioEnabled = $('audioEnabled')?.checked ?? false;
    const audioTimingMode = $('audioTimingMode')?.value || 'note';
    const audioWave = $('audioWave')?.value || 'square';
    const chopMode = $('chopMode')?.value || 'sequence';
    const extractFpsRaw = Number($('extractFps')?.value);
    const extractFps = Number.isFinite(extractFpsRaw) && extractFpsRaw > 0 ? extractFpsRaw : null;
    const freezeSecondsRaw = $('freezeSeconds')?.value;
    let freezeSecondsDefault = freezeSecondsRaw === '' ? 1.0 : Number(freezeSecondsRaw);
    if (!Number.isFinite(freezeSecondsDefault)) {
      freezeSecondsDefault = 1.0;
    }

    log(`生成開始（エンコード方式: ${encoderMode}）`);

    progressEl.textContent = 'ステップ1/3: 元動画のフレームを抽出中...';

    // iOSでは自動を長辺720にしてメモリ負荷を下げる（設定で制限を解除していれば元のまま）
    const effectiveResolutionMode = (iosLimited() && resolutionMode === 'auto') ? '720' : resolutionMode;
    if (isIOS && !iosLimited()) log('iOS の制限を解除して生成します（試験的。落ちたら設定でオフに）');

    state.outputTarget = computeTargetSize(
      sourceVideo.videoWidth || state.videoMeta?.width || 0,
      sourceVideo.videoHeight || state.videoMeta?.height || 0,
      effectiveResolutionMode
    );

    log(`出力解像度モード: ${effectiveResolutionMode}`);
    log(`出力解像度: ${state.outputTarget.w}x${state.outputTarget.h}`);

    const activeNotes = getActiveNotes();
    const groups = groupNotes(activeNotes);

    log(`ノート入力元: ${getNoteSource() === 'roll' ? `ピアノロール（BPM ${rollBpm()}）` : 'MIDIファイル'}`);
    log(`和音まとめ処理: ${activeNotes.length}ノート → ${groups.length}イベント`);

    // チョップ（素材の区間）ごとにフレームを抽出する。1つだけなら従来の「使用範囲」と同じ
    const chops = getChops();
    const chopCount = chops.length;
    const eventClips = computeEventClips(groups, chopMode, chopCount);
    const maxLoopSeconds = playMode === 'loop' ? computeMaxLoopSeconds(groups, lastMultiplier) : 0;
    const usedChops = new Set(eventClips);
    const usedSeconds = chops.reduce((sum, c, k) => sum + (usedChops.has(k) ? c.duration : 0), 0);

    if (chopCount > 1) {
      log(`チョップ: ${chopCount}個 / 割り当て=${chopMode} / 使われるチョップ=${[...usedChops].sort((x, y) => x - y).map(k => k + 1).join(',')}`);
    }

    let fps = NaN;

    // 抽出fps: 'auto' なら従来どおり（30fps換算で上限枚数まで間引く）。数値ならその間隔で拾う
    if (extractFps) log(`抽出fps: ${extractFps}fps（指定）`);

    // 自動のときの上限枚数。iOSは従来どおり120枚、それ以外は画像メモリの目安から決める
    const frameBytes = state.outputTarget.w * state.outputTarget.h * 4;
    const autoFrameLimit = iosLimited()
      ? MAX_IOS_FRAMES
      : Math.max(MAX_IOS_FRAMES, Math.min(MAX_FIXED_FPS_FRAMES, Math.floor((AUTO_FRAME_MEMORY_MB * 1024 * 1024) / frameBytes)));
    // iOS は画像メモリの目安で枚数を頭打ちにする（上限解除中や「元の解像度」で大きい画像を大量に持たないように）
    const iosMemFrames = isIOS ? Math.max(15, Math.floor((IOS_FRAME_MEMORY_MB * 1024 * 1024) / frameBytes)) : Infinity;
    if (!extractFps) log(`抽出fps: 自動（30fps換算、合計${Math.min(autoFrameLimit, iosMemFrames)}枚まで）`);

    for (let k = 0; k < chopCount; k++) {
      if (signal.aborted) {
        const err = new Error('生成を中止しました');
        err.name = 'AbortError';
        throw err;
      }

      const clip = chops[k];
      const label = chopCount > 1 ? `チョップ${k + 1}` : '使用範囲';

      if (!usedChops.has(k)) {
        clips.push({ frames: [], sourceFrameCount: 0, frameTimeScale: 1, fit: clip.fit });
        continue;
      }

      // 範囲指定なしなら0のまま＝全体
      let maxRequiredSeconds = clip.full ? 0 : clip.duration;

      log(clip.full
        ? `${label}: 動画全体`
        : `${label}: ${clip.start.toFixed(2)}s〜${clip.end.toFixed(2)}s（${clip.duration.toFixed(2)}s）`);

      // ループモードだけ、必要な最大秒数+1秒で素材をトリミングする
      // 「範囲全体を使う」チョップは毎回範囲全体を使うので、ループ用の切り詰めはしない
      if (clip.fit) log(`${label}: 範囲全体を使う（次のノートまでに収める）`);

      if (maxLoopSeconds > 0 && !clip.fit) {
        maxRequiredSeconds = maxLoopSeconds + LOOP_TRIM_MARGIN_SECONDS;
        if (!clip.full) maxRequiredSeconds = Math.min(clip.duration, maxRequiredSeconds);

        if (videoFullDuration() > 0) {
          maxRequiredSeconds = Math.min(videoFullDuration() - clip.start, maxRequiredSeconds);
        }

        log(`ループモード: 素材を${clip.start.toFixed(2)}sから約${maxRequiredSeconds.toFixed(2)}sだけ使用します`);
      }

      // メモリ対策: フレーム上限は使われるチョップの長さで配分する
      let maxFrames = usedChops.size > 1
        ? Math.max(15, Math.round(autoFrameLimit * clip.duration / Math.max(0.001, usedSeconds)))
        : autoFrameLimit;
      if (maxFrames > iosMemFrames) maxFrames = Math.min(maxFrames, usedChops.size > 1
        ? Math.max(15, Math.round(iosMemFrames * clip.duration / Math.max(0.001, usedSeconds)))
        : iosMemFrames);

      // 抽出fps指定時は、使う秒数 × fps 枚を拾う（上限は安全弁の MAX_FIXED_FPS_FRAMES だけ）
      if (extractFps) {
        const videoLeft = videoFullDuration() > 0 ? videoFullDuration() - clip.start : clip.duration;
        const seconds = maxRequiredSeconds > 0 ? Math.min(maxRequiredSeconds, videoLeft) : videoLeft;
        const wanted = Math.max(1, Math.ceil(seconds * extractFps));
        maxFrames = Math.min(MAX_FIXED_FPS_FRAMES, wanted);
        // iOS は画像メモリの目安で頭打ち（超えた分は間引く。タイムラインは変わらず動きが粗くなる）
        const memCapped = maxFrames > iosMemFrames;
        if (memCapped) maxFrames = Math.max(1, Math.round(iosMemFrames * (usedChops.size > 1 ? clip.duration / Math.max(0.001, usedSeconds) : 1)));
        const mb = (maxFrames * state.outputTarget.w * state.outputTarget.h * 4) / (1024 * 1024);
        log(`${label}: ${extractFps}fpsで最大${maxFrames}枚を抽出（画像メモリ最大約${Math.round(mb)}MB）`
          + (memCapped ? ` / iOSの画像メモリ目安（約${IOS_FRAME_MEMORY_MB}MB）に合わせて${maxFrames}枚に減らしました` : '')
          + (!memCapped && wanted > maxFrames ? ` / 上限${MAX_FIXED_FPS_FRAMES}枚で打ち切り（${(maxFrames / extractFps).toFixed(1)}s分ごとに間引き）` : ''));
        if (isIOS && mb > 500) log('注意: iOSでは画像メモリが多いと落ちることがあります。抽出fpsか解像度を下げてください');
      }

      if (chopCount > 1) progressEl.textContent = `ステップ1/3: ${label}のフレームを抽出中...`;

      const extracted = await extractFrames(sourceVideo, isIOS, maxRequiredSeconds, clip.start, maxFrames, extractFps, signal);

      if (!extracted.frames.length) {
        throw new Error(`${label}の元動画フレームを取得できませんでした`);
      }

      if (!Number.isFinite(fps)) fps = extracted.fps;

      const sourceFrameCount = Number.isFinite(extracted.sourceFrameCount)
        ? extracted.sourceFrameCount
        : extracted.frames.length;

      const frameTimeScale = Number.isFinite(extracted.frameTimeScale)
        ? extracted.frameTimeScale
        : 1;

      log(`${label} フレーム抽出完了: ${extracted.frames.length}枚 / ${extracted.fps.toFixed(2)}fps / 方式=${extracted.method}`);
      log(`元フレーム換算: ${sourceFrameCount} / タイムスケール: ${frameTimeScale.toFixed(3)}`);

      clips.push({ frames: extracted.frames, sourceFrameCount, frameTimeScale, fit: clip.fit });
    }

    // 抽出が終わったらデマックス結果を捨ててメモリを空ける
    clearDemuxCache();

    // 出力キャンバスは出力解像度に合わせる（元解像度で描くと無駄に重い）
    const width = state.outputTarget.w;
    const height = state.outputTarget.h;

    if (!Number.isFinite(fps) || fps < 1 || fps > 60) {
      fps = 30;
    }

    // 出力fps: 30 か 60。素材のタイムラインは30fps換算のままで、カーソルが1出力コマで進む量を合わせる
    if (outputFpsSetting === 30 || outputFpsSetting === 60) fps = outputFpsSetting;
    log(`出力fps: ${fps}fps`);

    progressEl.textContent = 'ステップ2/3: ノート長をフレーム数に変換中...';

    const firstEvents = groups.slice(0, 8).map((g, i) => {
      const dur = g.endTime - g.startTime;
      return `#${i} start=${g.startTime.toFixed(3)}s dur=${dur.toFixed(3)}s notes=${g.notes.length}`;
    }).join('\n');

    log('先頭イベント:\n' + firstEvents);

    const noteFrames = buildNoteFramesFromGroups(groups, fps, lastMultiplier);

    progressEl.textContent = 'ステップ3/3: 録画準備中...';
    log('録画処理を開始します');

    const params = {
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
      interpolate: frameInterpValue !== 'none',
      // RIFE は WebGPU 対応の iOS/iPadOS でも利用可。オプティカルフローは iOS 制限中はクロスフェード扱い
      interpMode: frameInterpValue === 'rife' && canUseRife()
        ? 'rife'
        : ['flow', 'flowown'].includes(frameInterpValue) && !iosLimited()
          ? 'flow'
          : 'blend',
      // 動きの推定: opencv（OpenCV.js の Farneback。読み込めなければ自前）/ own（自前）
      flowEngine: frameInterpValue === 'flowown' ? 'own' : 'opencv',
      // 補間の方式（Frame mix / Motion blur）と各スライダー
      mix: mixSettings,
      effect: effectSettings,
      playMode,
      shortVideoMode,
      freezeSeconds: freezeSecondsDefault,
      audioEnabled,
      audioTimingMode,
      audioWave,
      lastMultiplier,
      signal
    };
    log(`イージング（ノート内の速さ）: ${params.speedEase ? params.speedEase.name : '一定'}`);

    const MIN_VALID_BYTES = 30000;
    let result = null;

    if (encoderMode === 'webcodecs') {
      if (!hasWebCodecsVideo()) {
        throw new Error('この環境は WebCodecs に未対応です。設定の「エンコード方式」を自動または MediaRecorder にしてください。');
      }
      result = await generateWithWebCodecs({ ...params, allowSilentFallback: true });
    } else if (encoderMode === 'recorder') {
      const attemptParams = [
        params,
        { ...params, audioEnabled: false, forceSimpleStart: true }
      ];
      for (let i = 0; !result && i < attemptParams.length; i++) {
        try {
          log(`録画試行 ${i + 1}/${attemptParams.length}`);
          const r = await generateWithMediaRecorder(attemptParams[i]);
          if (r?.blob && (r.blob.size >= MIN_VALID_BYTES || r.partial)) {
            result = r;
            break;
          }
          log(`出力が小さいです（${((r?.blob?.size || 0) / 1024).toFixed(1)}KB）`);
        } catch (e) {
          if (e?.name === 'AbortError' || signal.aborted) throw e;
          log(`録画試行失敗: ${e?.message || e}`);
        }
      }
    } else {
      // 自動: まずWebCodecs（音声指定どおり）→ ダメならMediaRecorder → さらにダメならWebCodecs（音声なし）→ MediaRecorder（音声なし）
      if (hasWebCodecsVideo()) {
        try {
          const r = await generateWithWebCodecs({ ...params, allowSilentFallback: false });
          if (r?.blob && r.blob.size > 0) result = r;
        } catch (e) {
          if (e?.name === 'AbortError' || signal.aborted) throw e;
          log(`高速モード不可: ${e?.message || e} → 従来の録画方式に切り替えます`);
        }
      } else {
        log('WebCodecs未対応のため従来の録画方式を使います');
      }

      if (!result) {
        try {
          log('録画試行 1/2');
          const r = await generateWithMediaRecorder(params);
          if (r?.blob && (r.blob.size >= MIN_VALID_BYTES || r.partial)) {
            result = r;
          } else {
            log(`出力が小さいです（${((r?.blob?.size || 0) / 1024).toFixed(1)}KB）`);
          }
        } catch (e) {
          if (e?.name === 'AbortError' || signal.aborted) throw e;
          log(`録画試行失敗: ${e?.message || e}`);
        }
      }

      // 音声付き録画が失敗したときの2回目（音声なし）: WebCodecs 映像が使えるなら高速モードを優先する
      if (!result && !signal.aborted && hasWebCodecsVideo()) {
        try {
          log('録画試行 2/2（WebCodecs・音声なし）');
          const r = await generateWithWebCodecs({ ...params, audioEnabled: false, allowSilentFallback: true });
          if (r?.blob && r.blob.size > 0) result = r;
        } catch (e) {
          if (e?.name === 'AbortError' || signal.aborted) throw e;
          log(`WebCodecs（音声なし）失敗: ${e?.message || e}`);
        }
      }

      if (!result && !signal.aborted) {
        try {
          log('録画試行 2/2（MediaRecorder・音声なし）');
          const r = await generateWithMediaRecorder({ ...params, audioEnabled: false, forceSimpleStart: true });
          if (r?.blob && (r.blob.size >= MIN_VALID_BYTES || r.partial)) {
            result = r;
          } else {
            log(`出力が小さいです（${((r?.blob?.size || 0) / 1024).toFixed(1)}KB）`);
          }
        } catch (e) {
          if (e?.name === 'AbortError' || signal.aborted) throw e;
          log(`録画試行失敗: ${e?.message || e}`);
        }
      }
    }

    const blob = result?.blob || null;
    if (!blob) {
      throw new Error('録画データが取得できませんでした');
    }

    log(`出力サイズ: ${(blob.size / 1024).toFixed(1)}KB / type=${blob.type}`);

    currentBlob = blob;

    if (currentUrl) {
      URL.revokeObjectURL(currentUrl);
      currentUrl = null;
    }

    currentUrl = URL.createObjectURL(blob);

    const filename = filenameForBlob(blob);

    $('outputVideo').src = currentUrl;
    $('outputVideo').load();

    // 出力ファイルの中身を残す（音が出ないときの原因調べ）
    describeOutputMp4(blob)
      .then(t => log(`出力ファイルの中身: ${t}`))
      .catch(e => log(`出力ファイルの中身を調べられません: ${e?.message || e}`));
    $('outputVideo').addEventListener('loadedmetadata', () => {
      const v = $('outputVideo');
      const tracks = v.audioTracks ? `${v.audioTracks.length}本` : '不明';
      log(`再生側の認識: 長さ=${v.duration.toFixed?.(2)}秒 / 音声トラック=${tracks}`);
    }, { once: true });
    $('outputVideo').addEventListener('playing', () => {
      const v = $('outputVideo');
      setTimeout(() => {
        const d = v.webkitAudioDecodedByteCount;
        log(`再生中: 音声デコード量=${d === undefined ? '不明' : d + 'バイト'} / muted=${v.muted} / volume=${v.volume}`);
      }, 1000);
    }, { once: true });

    $('downloadLink').href = currentUrl;
    $('downloadLink').download = filename;

    setResultReady(true);
    showDisplay('output');

    $('saveHint').textContent = isIOS
      ? 'iOSでは📤 SHAREから「ファイルを保存」または「ビデオを保存」を選んでください（⬇️ DOWNLOADはiOSでは弱いことがあります）。'
      : '';

    if (result.partial) {
      const summary = `${result.encodedFrames}/${result.totalFrames}フレーム・${result.encodedSeconds.toFixed(1)}s`;
      progressEl.textContent = `途中まで保存しました（${summary}）`;
      log(`途中データを保存しました（${result.reason || '途中終了'} / ${summary}）`);
    } else {
      progressEl.textContent = '完了';
      log('生成完了');
    }
  } catch (err) {
    clearDemuxCache();
    // 失敗しても前回の出力は残っているので、保存ボタンを戻す
    if (currentBlob && currentUrl) setResultReady(true);
    if (err?.name === 'AbortError' || signal.aborted) {
      progressEl.textContent = '生成を中止しました';
      log('生成を中止しました（保存できるデータはありませんでした）');
    } else {
      showError(err);
    }
  } finally {
    for (const clip of clips) releaseFrames(clip.frames);
    activeAbort = null;
    setGenerating(false);
    updateGenerateButton();
  }
});

initEffectUI();

// AI補間（RIFE）は WebGPU 対応の iOS/iPadOS なら最初から表示。非対応 iOS とオプティカルフローは制限中は隠す。
// 設定の「iOS で隠している項目を表示（試験的）」がオンなら iOS でもすべて出す
const rifeOption = $('frameInterpRife');
const flowOptions = ['frameInterpFlow', 'frameInterpFlowOwn'].map(id => $(id)).filter(Boolean);

function applyIosLimitToInterp() {
  const sel = $('frameInterp');
  if (!sel) return;
  const allowRife = canUseRife();
  const allowFlow = !iosLimited();
  let changed = false;

  const syncOpt = (opt, allow) => {
    if (!opt) return;
    if (!allow && opt.parentNode) {
      if (opt.selected) {
        sel.value = 'blend';
        changed = true;
      }
      opt.remove();
    } else if (allow && !opt.parentNode) {
      sel.appendChild(opt);
    }
  };

  syncOpt(rifeOption, allowRife);
  for (const opt of flowOptions) syncOpt(opt, allowFlow);
  if (changed) sel.dispatchEvent(new Event('change'));
}

applyIosLimitToInterp();
document.addEventListener('ioslimitchange', applyIosLimitToInterp);

initInterpUI();
initPWA();
