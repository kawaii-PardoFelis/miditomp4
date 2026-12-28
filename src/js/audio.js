// ---------------------------------------------------------------
// Audio helpers
// ---------------------------------------------------------------
export const AUDIO_WAVES = ['sine', 'square', 'triangle', 'sawtooth'];

export function normalizeWave(wave) {
  return AUDIO_WAVES.includes(wave) ? wave : 'square';
}

// 矩形波・ノコギリ波は倍音が多く実効音量が大きいため、波形ごとに聴きやすい音量へ補正する
export function waveGainScale(wave) {
  switch (normalizeWave(wave)) {
    case 'square': return 0.34;
    case 'sawtooth': return 0.38;
    case 'triangle': return 0.95;
    default: return 1.0;
  }
}

// 矩形波・ノコギリ波の超高域倍音による AAC 圧縮時の音割れ・ジャリつきを抑えるため、やさしいローパスを通す
export function connectOscToGain(ctx, osc, gain, wave) {
  const w = normalizeWave(wave);
  if (w === 'square' || w === 'sawtooth') {
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = 3200;
    filter.Q.value = 0.7;
    osc.connect(filter);
    filter.connect(gain);
    return;
  }
  osc.connect(gain);
}

export function midiToFreq(midi) {
  if (!Number.isFinite(midi)) return 440;
  return 440 * Math.pow(2, (midi - 69) / 12);
}

export function getSoundDurationExact(group, gap, mode, isLast, lastMultiplier) {
  if (!Number.isFinite(gap) || gap <= 0) return 0;

  const actual = group
    ? Math.max(0, group.endTime - group.startTime)
    : 0;

  let d;

  if (mode === 'video') {
    d = isLast ? actual * (Number(lastMultiplier) || 1) : gap;
  } else if (mode === 'click') {
    d = 0.02;
  } else {
    // 最後は途切れにくくするため、動画側の長さに合わせる
    d = isLast ? gap : (actual > 0.001 ? actual : gap);
}

  d = Math.min(d, gap);

  const minD = Math.min(0.015, gap);

  return Math.max(minD, d);
}

export function noteGain(localTime, duration) {
  if (!Number.isFinite(duration) || duration <= 0) return 0;
  if (localTime < 0 || localTime >= duration) return 0;

  const attack = Math.min(0.0015, duration * 0.2);
  const release = Math.min(0.006, duration * 0.3);
  const releaseStart = Math.max(attack, duration - release);

  if (attack > 0 && localTime < attack) {
    return localTime / attack;
  }

  if (localTime >= releaseStart) {
    const denom = Math.max(0.000001, duration - releaseStart);
    return Math.max(0, (duration - localTime) / denom);
  }

  return 1;
}

export function scheduleAudioTimeline({
  audioCtx,
  osc,
  gain,
  groups,
  noteFrames,
  fps,
  audioTimingMode,
  audioWave = 'square',
  lastMultiplier,
  baseTime,
  freezeDuration
}) {
  if (!groups.length) return;

  const videoActiveDuration = noteFrames.reduce((a, b) => a + b, 0) / fps;
  const totalAudioDuration = videoActiveDuration + (Number(freezeDuration) || 0);

  if (!Number.isFinite(videoActiveDuration) || videoActiveDuration <= 0) return;

  const baseMidiTime = groups[0].startTime;
  const peakGain = 0.5 * waveGainScale(audioWave);

  gain.gain.cancelScheduledValues(baseTime);
  gain.gain.setValueAtTime(0, baseTime);

  for (let i = 0; i < groups.length; i++) {
    const startOffset = Math.max(0, groups[i].startTime - baseMidiTime);

    if (startOffset >= totalAudioDuration) continue;

    let gap;

    if (i + 1 < groups.length) {
      gap = groups[i + 1].startTime - groups[i].startTime;
    } else {
      const actual = Math.max(0, groups[i].endTime - groups[i].startTime);
      gap = actual * (Number(lastMultiplier) || 1);
    }

    gap = Math.max(0, Math.min(gap, totalAudioDuration - startOffset));

    const soundDuration = getSoundDurationExact(
      groups[i],
      gap,
      audioTimingMode,
      i === groups.length - 1,
      lastMultiplier
    );

    if (soundDuration <= 0) continue;

    const start = baseTime + startOffset;

    const attack = Math.min(0.0015, soundDuration * 0.2);
    const release = Math.min(0.006, soundDuration * 0.3);
    const releaseStart = Math.max(attack, soundDuration - release);

    const midi = groups[i]?.notes[0]?.midi ?? 69;

    osc.frequency.setValueAtTime(midiToFreq(midi), start);

    gain.gain.setValueAtTime(0, start);
    gain.gain.linearRampToValueAtTime(peakGain, start + attack);
    gain.gain.setValueAtTime(peakGain, start + releaseStart);
    gain.gain.linearRampToValueAtTime(0, start + soundDuration);
  }

  gain.gain.setValueAtTime(0, baseTime + videoActiveDuration + 0.05);
}

// OfflineAudioContextで音声を一瞬でレンダリング
export async function renderAudioOffline({ groups, noteFrames, fps, audioTimingMode, audioWave = 'square', lastMultiplier, freezeSeconds, totalSeconds, sampleRate }) {
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!OAC) throw new Error('OfflineAudioContext未対応');

  const length = Math.max(1, Math.ceil(totalSeconds * sampleRate));
  const ctx = new OAC(1, length, sampleRate);

  const osc = ctx.createOscillator();
  const gain = ctx.createGain();

  osc.type = normalizeWave(audioWave);
  osc.frequency.value = 440;
  gain.gain.value = 0;

  connectOscToGain(ctx, osc, gain, audioWave);
  gain.connect(ctx.destination);

  scheduleAudioTimeline({
    audioCtx: ctx,
    osc,
    gain,
    groups,
    noteFrames,
    fps,
    audioTimingMode,
    audioWave,
    lastMultiplier,
    baseTime: 0,
    freezeDuration: freezeSeconds
  });

  osc.start(0);

  return await ctx.startRendering();
}
