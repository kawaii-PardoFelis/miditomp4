// Motion blur で1出力フレームに重ねる位置の最大数（多いほどなめらかだが描画が重い）。Deghost を上げると最大2倍まで増やす
const MOTION_BLUR_SAMPLES = 8;
// Remove duplicate の画素差を測る縮小画像の大きさ
const DUP_THUMB_W = 32;
const DUP_THUMB_H = 18;

// ---------------------------------------------------------------
// Chord grouping
// ---------------------------------------------------------------
export function groupNotes(notes) {
  const groups = [];
  let currentGroup = null;

  const threshold = 0.005;

  for (const n of notes) {
    const dur = Number.isFinite(n.duration) ? Math.max(0, n.duration) : 0;

    if (!currentGroup || (n.time - currentGroup.startTime) > threshold) {
      currentGroup = {
        startTime: n.time,
        endTime: n.time + dur,
        notes: [n]
      };

      groups.push(currentGroup);
    } else {
      currentGroup.notes.push(n);
      currentGroup.endTime = Math.max(currentGroup.endTime, n.time + dur);
    }
  }

  return groups;
}

export function computeMaxLoopSeconds(groups, lastMultiplier) {
  if (!groups.length) return 0;

  let maxDur = 0;

  for (let i = 0; i < groups.length; i++) {
    let d;

    if (i + 1 < groups.length) {
      d = groups[i + 1].startTime - groups[i].startTime;
    } else {
      const durations = groups[i].notes.map(n => Number.isFinite(n.duration) ? n.duration : 0);
      const maxNoteDur = durations.length ? Math.max(...durations) : 0;
      d = maxNoteDur * (Number(lastMultiplier) || 1);
    }

    if (Number.isFinite(d) && d > maxDur) {
      maxDur = d;
    }
  }

  return maxDur;
}

export function buildNoteFramesFromGroups(groups, fps, lastMultiplier) {
  const noteFrames = [];
  let accumError = 0;

  for (let i = 0; i < groups.length; i++) {
    let duration;

    if (i + 1 < groups.length) {
      duration = groups[i + 1].startTime - groups[i].startTime;
    } else {
      const durations = groups[i].notes.map(n => Number.isFinite(n.duration) ? n.duration : 0);
      const maxDur = durations.length ? Math.max(...durations) : 0;
      duration = maxDur * lastMultiplier;
    }

    if (!isFinite(duration) || duration < 0) duration = 0;

    const exact = duration * fps;
    let base = Math.floor(exact);

    accumError += exact - base;

    if (accumError >= 1) {
      base += 1;
      accumError -= 1;
    }

    if (!Number.isFinite(base) || base < 1) base = 1;

    noteFrames.push(base);
  }

  return noteFrames;
}

export function computeFlips(eventCount, flipMode, groups = []) {
  return Array.from({ length: eventCount }, (_, i) => {
    if (flipMode === 'manual') return !!groups[i]?.notes?.some(n => n.flip);
    if (flipMode === 'all') return true;
    if (flipMode === 'alternate') return i % 2 === 1;
    if (flipMode === 'random') return Math.random() < 0.5;
    return false;
  });
}

// ---------------------------------------------------------------
// チョップ（素材の区間）の割り当て
// ---------------------------------------------------------------
// イベントごとに使うチョップ番号（0始まり）を返す
export function computeEventClips(groups, chopMode, chopCount) {
  if (!(chopCount > 1)) return groups.map(() => 0);

  const wrap = (v) => ((v % chopCount) + chopCount) % chopCount;

  let lowest = Infinity;
  for (const g of groups) {
    for (const n of g.notes) {
      if (Number.isFinite(n.midi)) lowest = Math.min(lowest, n.midi);
    }
  }

  return groups.map((g, i) => {
    if (chopMode === 'pitch' && Number.isFinite(lowest)) {
      // サンプラーのスライスと同じく半音ごとに次のチョップ。和音は一番高い音で決める
      const top = Math.max(...g.notes.map(n => Number.isFinite(n.midi) ? n.midi : lowest));
      return wrap(top - lowest);
    }

    if (chopMode === 'random') return Math.floor(Math.random() * chopCount);

    if (chopMode === 'manual') {
      const c = g.notes.find(n => Number.isInteger(n.chop))?.chop ?? 0;
      return wrap(c);
    }

    return wrap(i);
  });
}

// イージング（ノート内の速さ。順再生・逆再生とも）。g: 進み具合(0〜1)→再生位置の割合(0〜1)、d: その速さ（g の微分。平均は1）
// ふだんは modes.js の getSpeedEase()（イージングエディタの形）が { g, d } を渡す。名前の指定は以前の形
const SPEED_EASES = {
  in: { g: u => u * u, d: u => 2 * u },
  out: { g: u => 1 - (1 - u) * (1 - u), d: u => 2 * (1 - u) },
  inout: { g: u => u * u * (3 - 2 * u), d: u => 6 * u * (1 - u) }
};

// イベントごとの逆再生フラグ。flip は「左右反転したノートだけ逆再生」、manual はピアノロールの印（ノートの flip）を逆再生の指定に使う
export function computeReverses(eventCount, reverseMode, flips = [], groups = []) {
  return Array.from({ length: eventCount }, (_, i) => {
    if (reverseMode === 'alternate') return i % 2 === 1;
    if (reverseMode === 'all') return true;
    if (reverseMode === 'random') return Math.random() < 0.5;
    if (reverseMode === 'flip') return !!flips[i];
    if (reverseMode === 'manual') return !!groups[i]?.notes?.some(n => n.flip);
    return false;
  });
}

// エンコーダ共通: イベントごとにチョップを切り替えながら元フレームを1枚ずつ返す
// clips: [{ frames, sourceFrameCount, frameTimeScale }]
// clips[].fit: 「範囲全体を使う」チョップ。長さに関係なく、チョップ全体が次のノートまでにちょうど収まる速さにする
// shortVideoMode（fit でないチョップ用）: loop（足りない分は頭から）/ freeze（最後のフレームで止める）
//                 / stretch（足りないときだけスローで引き伸ばす）
// reverses: イベントごとの逆再生フラグ
//   loop（1音ごとに繰り返す）: そのノートで順再生したときのフレーム列を後ろから並べる（最後はチョップの頭で終わる。補間ありなら
//     順の [0, 終わり) の鏡（終わり → 1コマ分手前）をたどり、順・逆の折り返しで同じ位置が続かないようにする）
//   continuous（終わるまで再生）: 再生位置を戻していく。順・逆が交互なら行ったり来たりになる
// speedEase: ノート内の速さのイージング（{ g, d, seconds }。null / 'none' なら一定。'in' / 'out' / 'inout' も使える）。
//   順再生・逆再生とも、ノートの頭からの進み具合で速さを変える（平均の速さは変えない）
//   seconds（時間制御の効く長さ）があれば、頭からその秒数だけで g を使い切り、その後は一定の速さ（ノートより長ければノート全体）
// interpolate: true なら、元フレームの間に来たとき前後2枚をクロスフェードする（blend() で { image, alpha } を取得）
// mix（readInterpSettings の値）:
//   style: 'framemix'（上の補間だけ）/ 'motionblur'（1出力フレームの間に通り過ぎる位置をいくつも取り、重ねてぶらす。
//          blend() が { samples: [{ a, b, t, w }] } を返す。a と b の間の割合 t の絵を重み w で重ねる。描くのは mix.js）
//   removeDup: 同じ画像が続く所を1枚とみなして、その前後で補間する（Off なら1コマずつ）
//   dupTolerance: Motion blur のとき、画素差（0〜255の平均）がこれ以下の隣のコマも同じ画像とみなす
//   blur: { length（1出力フレームの進みに対する割合）, dispersion（0=中央に寄せる〜1=均等）,
//           deghost（0〜1。重ねる位置を細かくして、くっきりした二重像を減らす。端の重みも少し下げる）}
// fps: 出力fps。素材のタイムラインは30fps換算なので、等速なら1出力コマで 30/fps コマ進む（60fps なら0.5コマ）
export function createClipCursor({ clips, eventClips, playMode, shortVideoMode, noteFrames = [], reverses = [], interpolate = false, speedEase = null, mix = {}, fps = 30 }) {
  const speedFn = typeof speedEase === 'string' ? SPEED_EASES[speedEase] || null
    : speedEase && typeof speedEase.g === 'function' && typeof speedEase.d === 'function' ? speedEase : null;
  const unit = 30 / (Number.isFinite(fps) && fps > 0 ? fps : 30);
  // 時間制御の効く長さ（出力コマ数）。
  // hold=true: 頭からこの長さの間にイージングで最後まで進み切り、残りは停止
  // hold=false: 頭からこの長さだけイージングで速さを変え、その後は一定速
  // 指定なし（ノート全体）か、ノートより長いときはノート全体
  const spanSec = speedFn && Number.isFinite(speedEase.seconds) && speedEase.seconds > 0 ? speedEase.seconds : null;
  const spanFrames = spanSec ? Math.max(1, Math.round(spanSec * (Number.isFinite(fps) && fps > 0 ? fps : 30))) : Infinity;
  const holdAfterSpan = !!(speedFn && speedEase.hold && Number.isFinite(spanFrames));
  // 進み具合 k（0〜total コマ）をイージングで歪めた位置（コマ単位）
  function easedK(k, total) {
    const L = Math.min(total, spanFrames);
    if (!(L > 0)) return k;
    if (holdAfterSpan) {
      if (k >= L) return total;
      return speedFn.g(Math.max(0, k) / L) * total;
    }
    if (k >= L) return k;
    return speedFn.g(Math.max(0, k) / L) * L;
  }
  // 位置 k（コマ単位）での速さの倍率（平均は1）。hold時は効く長さの間に total/L 倍で進み切ってその後は0
  function easedSpeed(k, total) {
    const L = Math.min(total, spanFrames);
    if (!(L > 0)) return 1;
    if (holdAfterSpan) {
      if (k >= L) return 0;
      return speedFn.d(Math.max(0, k) / L) * (total / L);
    }
    if (k >= L) return 1;
    return speedFn.d(Math.max(0, k) / L);
  }
  const motionBlur = mix.style === 'motionblur';
  const removeDup = mix.removeDup !== false;
  const dupTolerance = motionBlur ? Math.max(0, mix.dupTolerance || 0) : 0;
  const blurOpt = mix.blur || {};
  // 元フレームの位置を小数のまま扱うか
  const frac = interpolate || motionBlur;
  const list = clips.map(c => ({
    frames: c.frames,
    sourceFrameCount: Number.isFinite(c.sourceFrameCount) && c.sourceFrameCount > 0 ? c.sourceFrameCount : c.frames.length,
    frameTimeScale: Number.isFinite(c.frameTimeScale) && c.frameTimeScale > 0 ? c.frameTimeScale : 1,
    fit: !!c.fit,
    runs: null
  }));

  // Remove duplicate の画素差用の縮小白黒画像
  const thumbs = new Map();
  let thumbCtx = null;
  function thumbOf(img) {
    let t = thumbs.get(img);
    if (t) return t;
    if (!thumbCtx) {
      const c = document.createElement('canvas');
      c.width = DUP_THUMB_W;
      c.height = DUP_THUMB_H;
      thumbCtx = c.getContext('2d', { willReadFrequently: true });
    }
    thumbCtx.drawImage(img, 0, 0, DUP_THUMB_W, DUP_THUMB_H);
    const d = thumbCtx.getImageData(0, 0, DUP_THUMB_W, DUP_THUMB_H).data;
    t = new Float32Array(DUP_THUMB_W * DUP_THUMB_H);
    for (let i = 0, p = 0; i < t.length; i++, p += 4) t[i] = d[p] * 0.299 + d[p + 1] * 0.587 + d[p + 2] * 0.114;
    thumbs.set(img, t);
    return t;
  }

  function sameImage(a, b) {
    if (a === b) return true;
    if (!dupTolerance || typeof document === 'undefined') return false;
    const ta = thumbOf(a);
    const tb = thumbOf(b);
    let sum = 0;
    for (let i = 0; i < ta.length; i++) sum += Math.abs(ta[i] - tb[i]);
    return sum / ta.length <= dupTolerance;
  }

  // 同じ画像が続く所（24fps素材を30fps枠に並べたときなど）の、続きの始まりと次の別の画像の位置。
  // 補間はこの2つの間で行う。同じ画像同士で補間すると、そこで動きが止まり次で一気に進んでカクつく
  // Remove duplicate が Off なら、1コマずつ（同じ画像でも別のコマとして）補間する
  function runsOf(clip) {
    if (clip.runs) return clip.runs;
    const n = clip.frames.length;
    const start = new Int32Array(n);
    const next = new Int32Array(n);
    // 少しずつ変わるコマが全部つながらないよう、続きの始まりのコマと比べる
    for (let i = 0; i < n; i++) start[i] = removeDup && i > 0 && sameImage(clip.frames[i], clip.frames[start[i - 1]]) ? start[i - 1] : i;
    for (let i = n - 1; i >= 0; i--) next[i] = i < n - 1 && start[i + 1] === start[i] ? next[i + 1] : Math.min(n - 1, i + 1);
    clip.runs = { start, next };
    return clip.runs;
  }

  const stretchMode = shortVideoMode === 'stretch';
  // 速さを変えるか / 素材の端に来たら止める（ループしない）か
  const stretchOf = (clip) => clip.fit || stretchMode;
  const holdOf = (clip) => clip.fit || stretchMode || shortVideoMode === 'freeze';
  const clipOf = (i) => Math.min(list.length - 1, Math.max(0, eventClips[i] ?? 0));

  // 「映像を終わるまで再生する」で引き伸ばすときは、チョップごとに使われる合計フレーム数で速さを決める
  const continuousRate = list.map(() => unit);

  if (playMode !== 'loop') {
    const used = list.map(() => 0);
    noteFrames.forEach((n, i) => { used[clipOf(i)] += n; });
    list.forEach((clip, c) => {
      if (!stretchOf(clip)) return;
      if (used[c] > 0 && (clip.fit || used[c] * unit > clip.sourceFrameCount)) continuousRate[c] = clip.sourceFrameCount / used[c];
    });
  }

  // continuous: チョップごとの再生位置（元フレーム単位、小数あり）。初めて使うときに向きに合わせて端から始める
  const heads = list.map(() => null);
  // 向きが変わったら、最後に見せたフレームから折り返す（行ったり来たりで1コマ飛ばないように）
  const dirs = list.map(() => null);
  const lastShown = list.map(() => null);

  let cur = 0;
  let rate = 1;
  let roundIdx = false;
  let rev = false;
  let need = 0;
  let k = 0; // loop: このイベントで何フレーム目か

  // 素材の範囲外を、止める or ループで範囲内に戻す
  function wrapIdx(clip, idx) {
    const have = clip.sourceFrameCount;
    const hold = holdOf(clip);
    if (idx >= have) return hold ? have - 1 : idx % have;
    if (idx < 0) return hold ? 0 : ((idx % have) + have) % have;
    return idx;
  }

  // 直前に返したフレームに重ねる次のフレーム（{ image, alpha }）か、Motion blur の重ねる位置（{ samples }）。なければ null
  let lastBlend = null;

  // 元のタイムライン上の位置 idx（小数あり）の絵を { a, b, t }（a と b の間の割合 t。b が null なら a そのもの）で返す
  // 同じ画像が続く所は1枚とみなし、続きの始まり〜次の別の画像の間で割合を出す
  function sampleOf(clip, idx) {
    const srcIdx = wrapIdx(clip, idx);
    const pos = Math.min(clip.frames.length - 1, srcIdx / clip.frameTimeScale);
    const i0 = Math.floor(pos);
    const { start, next } = runsOf(clip);
    const s0 = start[i0];
    const i1 = next[i0];
    const a = clip.frames[s0];
    const b = clip.frames[i1];
    const t = i1 > s0 ? (pos - s0) / (i1 - s0) : 0;

    // ほとんどどちらかに寄っているときは重ねない（無駄な描き直しを減らす）
    // 末尾まで同じ画像なら重ねても変わらないので重ねない
    if (a === b || t <= 0.02 || start[i1] === s0) return { a, b: null, t: 0 };
    if (t >= 0.98) return { a: b, b: null, t: 0 };
    return { a, b, t };
  }

  // idx: 元のタイムライン上のフレーム番号（補間するときは小数あり）
  function imageOf(clip, idx) {
    lastBlend = null;

    if (interpolate) {
      const s = sampleOf(clip, idx);
      if (s.b) lastBlend = { image: s.b, alpha: s.t };
      return s.a;
    }

    const srcIdx = wrapIdx(clip, idx);
    return clip.frames[Math.floor(Math.min(clip.frames.length - 1, srcIdx / clip.frameTimeScale))];
  }

  // Motion blur: 位置 pos を中心に、dir の向きへ speed × length 枚分の幅で位置を取り、重みを付けて lastBlend に入れる
  // 戻り値は中心の絵（描き直し判定用）
  function motionBlurAt(clip, pos, dir, speed) {
    const span = Math.max(0, blurOpt.length ?? 1) * Math.abs(speed);
    const center = sampleOf(clip, pos);

    if (span < 0.05) {
      lastBlend = { samples: [{ ...center, w: 1 }] };
      return center.a;
    }

    // deghost: 位置の間隔を細かくする（元フレーム0.5枚おき → 最大0.125枚おき）。
    // 間隔が粗いと、離れたコマがくっきり重なって二重・三重に見える
    const deghost = Math.min(1, Math.max(0, blurOpt.deghost || 0));
    const gap = 0.5 / (1 + 3 * deghost);
    const maxN = Math.round(MOTION_BLUR_SAMPLES * (1 + deghost));
    const n = Math.min(maxN, Math.max(2, Math.ceil(span / gap) + 1));
    // dispersion: 0 なら中央に寄せた山形、1 ならほぼ均等
    const disp = Math.min(1, Math.max(0, blurOpt.dispersion ?? 1));
    const sigma = 0.12 + 1.5 * disp * disp;
    // deghost で端の重みも少し下げる（端のコマが輪郭として残りにくくなる）
    const power = 1 + 4 * deghost;
    const samples = [];

    for (let j = 0; j < n; j++) {
      const x = j / (n - 1) - 0.5;
      const s = sampleOf(clip, pos + dir * span * x);
      samples.push({ ...s, w: Math.exp(-(x * x) / (2 * sigma * sigma)) ** power });
    }

    lastBlend = { samples };
    return center.a;
  }

  // イベント i の再生速度（出力1コマで進む元フレーム数。30fps換算）と、四捨五入で割り当てるか
  function rateOf(i) {
    const clip = list[clipOf(i)];
    const have = clip.sourceFrameCount;
    const n = noteFrames[i] || 0;

    if (playMode !== 'loop') return { rate: continuousRate[clipOf(i)], roundIdx: false };
    if (!stretchOf(clip)) return { rate: unit, roundIdx: false };
    // fit・補間あり: 順再生は 0 から最後の1コマ手前まで、逆再生は最後のコマから1コマ手前までを一定の速さでたどる
    // （next() 参照。順・逆を繰り返しても折り返しで同じ位置が2回続かない）
    if (clip.fit && frac && n > 0) return { rate: (have - 1) / n, roundIdx: false };
    // fit: 最初と最後のフレームが必ず出るよう、端と端を合わせて四捨五入で割り当てる
    if (clip.fit && n > 1) return { rate: (have - 1) / (n - 1), roundIdx: true };
    // stretch: 素材が足りないときだけ、ちょうど収まる速さに落とす（長いときは等速のまま）
    return { rate: n > 0 && (clip.fit || n * unit > have) ? have / n : unit, roundIdx: false };
  }

  return {
    // ログ用: イベントごとの再生速度の分布。抽出して保持したフレームで数えて、1コマ以下しか進まないときだけ
    // 補間（クロスフェード・フロー）が前後のコマの間を作れる。それより速いとコマを飛ばすだけになる
    speedSummary() {
      const steps = noteFrames.map((_, i) => rateOf(i).rate / list[clipOf(i)].frameTimeScale).filter(Number.isFinite);
      if (!steps.length) return '';
      const sorted = [...steps].sort((x, y) => x - y);
      const count = (lo, hi) => steps.filter(r => r > lo && r <= hi).length;
      const nf = [...noteFrames].sort((x, y) => x - y);
      const mid = (arr) => arr[arr.length >> 1];
      return `再生速度（出力1コマで進む保持フレーム数）: 最小${sorted[0].toFixed(2)} / 中央${mid(sorted).toFixed(2)} / 最大${sorted[sorted.length - 1].toFixed(2)}`
        + ` / イベント数 1以下=${count(-1, 1)} 1〜2=${count(1, 2)} 2〜4=${count(2, 4)} 4超=${count(4, Infinity)}（補間が効くのは1以下）`
        + `\nノートの長さ（出力コマ数）: 最小${nf[0]} / 中央${mid(nf)} / 最大${nf[nf.length - 1]}`;
    },

    startEvent(i) {
      cur = clipOf(i);
      rev = !!reverses[i];
      need = noteFrames[i] || 0;
      k = 0;
      roundIdx = false;

      const clip = list[cur];
      const have = clip.sourceFrameCount;

      ({ rate, roundIdx } = rateOf(i));

      if (playMode !== 'loop') {
        if (heads[cur] === null) heads[cur] = rev ? have - 1 : 0;
        // 補間ありなら小数の位置のまま折り返す（整数に戻すと少し後戻りしてから進み、カクッと見える）
        else if (!frac && dirs[cur] !== null && dirs[cur] !== rev && lastShown[cur] !== null) heads[cur] = lastShown[cur];
        dirs[cur] = rev;
      }
    },

    next() {
      const clip = list[cur];

      if (playMode === 'loop' && frac) {
        // 補間あり: 順再生は [0, need×rate) を、逆再生はその鏡（need×rate → rate）をたどる。
        // 順の最後と逆の最初（逆の最後と次の順の最初）が同じ位置にならないので、行ったり来たりしても折り返しで止まらない
        const span = need * rate;
        const ease = need > 0 ? speedFn : null;
        let pos = rev ? span - k * rate : k * rate;
        if (ease) {
          const e = easedK(Math.min(k, need), need) * rate;
          pos = rev ? span - e : e;
        }
        k++;
        if (motionBlur) {
          const speed = ease ? rate * easedSpeed(k - 0.5, need) : rate;
          return motionBlurAt(clip, pos, (rev ? -1 : 1) * Math.sign(speed || 1), Math.abs(speed));
        }
        return imageOf(clip, pos);
      }

      if (playMode === 'loop') {
        let step = rev ? Math.max(0, need - 1 - k) : k;
        const ease = need > 1 ? speedFn : null;
        // 速度のイージング: 最初のフレームから最後のフレームまでの進み具合を歪める（両端のフレームは必ず出る）
        if (ease) {
          const e = easedK(Math.min(k, need - 1), need - 1);
          step = rev ? (need - 1) - e : e;
        }
        k++;
        if (motionBlur) {
          const speed = ease ? rate * easedSpeed(k - 0.5, need) : rate;
          return motionBlurAt(clip, step * rate, (rev ? -1 : 1) * Math.sign(speed || 1), Math.abs(speed));
        }
        if (frac) return imageOf(clip, step * rate);
        return imageOf(clip, roundIdx ? Math.round(step * rate) : Math.floor(step * rate));
      }

      const head = heads[cur];
      lastShown[cur] = Math.floor(head + 1e-9);

      let speed = rate;
      if (need > 0 && speedFn) {
        speed *= easedSpeed(k + 0.5, need);
        k++;
      }

      const image = motionBlur
        ? motionBlurAt(clip, head, (rev ? -1 : 1) * Math.sign(speed || 1), Math.abs(speed))
        : imageOf(clip, frac ? head : lastShown[cur]);
      let nextHead = head + (rev ? -speed : speed);
      if (holdOf(clip)) nextHead = Math.min(clip.sourceFrameCount - 1, Math.max(0, nextHead));
      heads[cur] = nextHead;

      return image;
    },

    blend() {
      return lastBlend;
    },

    firstImage() {
      return list[clipOf(0)]?.frames[0];
    }
  };
}

// 実際に中間フレーム補間（前後2フレームの合成）が何回発生するかを事前確認する
// 等速・早送りしかないのに RIFE ONNX や OpenCV.js を読み込む無駄なメモリ消費・待ち時間を防ぐ
export function countInterpolatedSamples(cursorOpts) {
  const { noteFrames = [] } = cursorOpts;
  const cursor = createClipCursor(cursorOpts);
  let count = 0;
  for (let i = 0; i < noteFrames.length; i++) {
    cursor.startEvent(i);
    for (let f = 0; f < noteFrames[i]; f++) {
      const src = cursor.next();
      const b = cursor.blend();
      if (b?.samples) {
        for (const s of b.samples) {
          if (s.b && s.a !== s.b) count++;
        }
      } else if (b?.image && b.image !== src) {
        count++;
      }
    }
  }
  return count;
}

// ---------------------------------------------------------------
// MIDI トラック名の補完と表示用テキスト
// ---------------------------------------------------------------
function decodeMidiText(raw) {
  let clean = raw;
  if (raw.includes(0)) clean = raw.filter(b => b !== 0);
  if (!clean.length) return '';

  let text = '';
  for (const enc of ['utf-8', 'shift-jis', 'windows-1252']) {
    try {
      text = new TextDecoder(enc, { fatal: enc !== 'windows-1252' }).decode(clean);
      break;
    } catch (_) {
      // 次の文字コードを試す
    }
  }
  if (!text) text = Array.from(clean, b => String.fromCharCode(b)).join('');
  return text.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
}

function readMidiVarLen(bytes, pos, end) {
  let value = 0;
  let i = pos;
  while (i < end) {
    const b = bytes[i++];
    value = (value * 128) + (b & 0x7f);
    if (!(b & 0x80)) break;
  }
  return [value, i];
}

function parseRawMidiTrackMeta(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (bytes.length < 14) return null;
  if (bytes[0] !== 0x4d || bytes[1] !== 0x54 || bytes[2] !== 0x68 || bytes[3] !== 0x64) return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLen = view.getUint32(4, false);
  const format = view.getUint16(8, false);
  const numTracks = view.getUint16(10, false);
  let pos = 8 + headerLen;

  const metas = [];
  let tracksRead = 0;
  while (pos + 8 <= bytes.length && tracksRead < numTracks) {
    const isMTrk = bytes[pos] === 0x4d && bytes[pos + 1] === 0x54 && bytes[pos + 2] === 0x72 && bytes[pos + 3] === 0x6b;
    const chunkLen = view.getUint32(pos + 4, false);
    const start = pos + 8;
    const end = Math.min(bytes.length, start + chunkLen);
    pos = start + chunkLen;
    if (!isMTrk) continue;
    const rawIndex = tracksRead++;

    const trackNames = [];
    const instNames = [];
    // @tonejs/midi は1つの MTrk に複数の (program, channel) があると別トラックに分けるため同じ規則で並べる
    const progChMap = new Map();
    const progs = new Array(16).fill(0);
    const hasProgSet = new Set();
    const explicitProgs = new Set();
    let eventCount = 0;
    let runningStatus = 0;
    let i = start;

    while (i < end) {
      [, i] = readMidiVarLen(bytes, i, end);
      if (i >= end) break;
      let st = bytes[i];

      if (st === 0xff) {
        i++;
        if (i >= end) break;
        const metaType = bytes[i++];
        let metaLen;
        [metaLen, i] = readMidiVarLen(bytes, i, end);
        const dataStart = i;
        const dataEnd = Math.min(end, i + metaLen);
        i = dataEnd;
        eventCount++;

        if (metaType === 0x03) {
          const s = decodeMidiText(bytes.subarray(dataStart, dataEnd));
          if (s && !trackNames.includes(s)) trackNames.push(s);
        } else if (metaType === 0x04) {
          const s = decodeMidiText(bytes.subarray(dataStart, dataEnd));
          if (s && !instNames.includes(s)) instNames.push(s);
        } else if (metaType === 0x20 && metaLen === 1 && dataStart < dataEnd) {
          const ch = bytes[dataStart];
          const key = `${progs[ch] ?? 0} ${ch}`;
          if (!progChMap.has(key)) progChMap.set(key, progChMap.size);
        }
      } else if (st === 0xf0 || st === 0xf7) {
        i++;
        let sysLen;
        [sysLen, i] = readMidiVarLen(bytes, i, end);
        i = Math.min(end, i + sysLen);
        eventCount++;
      } else {
        if (st & 0x80) {
          runningStatus = st;
          i++;
        } else {
          st = runningStatus;
        }
        if (!(st & 0x80)) break;
        const hi = st & 0xf0;
        const ch = st & 0x0f;
        const b1 = bytes[i] ?? 0;
        i += (hi === 0xc0 || hi === 0xd0) ? 1 : 2;
        eventCount++;

        if (hi === 0xc0) {
          progs[ch] = b1;
          explicitProgs.add(b1);
        }
        const key = `${progs[ch]} ${ch}`;
        if (!progChMap.has(key)) progChMap.set(key, progChMap.size);
        if (hi === 0xc0) hasProgSet.add(key);
      }
    }

    if (eventCount === 0) continue;
    const keys = [...progChMap.keys()];
    const splitCount = Math.max(1, keys.length);
    for (let k = 0; k < splitCount; k++) {
      metas.push({
        rawIndex,
        trackName: trackNames.join(' / '),
        instName: instNames.join(' / '),
        hasProg: keys[k] ? hasProgSet.has(keys[k]) : false,
        splitCount,
        explicitProgCount: explicitProgs.size
      });
    }
  }

  return { format, metas };
}

function resolveMidiTrackName(track, meta, isSplit) {
  const tName = meta.trackName;
  const iName = meta.instName;
  const gmName = (meta.hasProg || track.instrument?.percussion) ? (track.instrument?.name || '') : '';

  if (isSplit) {
    const part = iName || gmName || (Number.isInteger(track.channel) ? `ch${track.channel + 1}` : '');
    return tName && part && tName !== part ? `${tName} / ${part}` : (part || tName);
  }
  if (tName && iName) return tName === iName ? tName : `${tName} / ${iName}`;
  return tName || iName || gmName;
}

// @tonejs/midi は (1) 0xFF 0x04 の楽器名を捨て文字コードも Latin-1 扱いになり、
// (2) Format 1 でも1つの MTrk 内に複数チャンネルがあると別トラックに自動分割してしまう。
// 元のバイナリからトラック構造と名前（UTF-8 / Shift_JIS）を読み直し、分割された同一 MTrk を元に戻して名前を補う
export function applyMidiTrackNames(midi, buf) {
  if (!midi?.tracks?.length || !buf) return { mergedCount: 0 };
  let parsed = null;
  try {
    parsed = parseRawMidiTrackMeta(buf);
  } catch (_) {
    parsed = null;
  }
  if (!parsed) return { mergedCount: 0 };

  const { format, metas } = parsed;
  // format 1 で先頭がテンポ専用トラック（長さ0）のとき、@tonejs/midi は先頭を1つ詰める
  if (format === 1 && metas.length === midi.tracks.length + 1) metas.shift();
  if (metas.length !== midi.tracks.length) return { mergedCount: 0 };

  // Format 1 は各 MTrk が1トラック。チャンネル混在による自動分割を元の1トラックへ戻す
  // （ただしノートのある MTrk が1本だけで明示的な音色切替が複数ある Format 0 相当のファイルは分割を残す）
  if (format === 1) {
    const groups = [];
    for (let i = 0; i < midi.tracks.length; i++) {
      const item = { track: midi.tracks[i], meta: metas[i] };
      const prev = groups[groups.length - 1];
      if (prev && prev[0].meta.rawIndex === item.meta.rawIndex) prev.push(item);
      else groups.push([item]);
    }

    const noteGroupCount = groups.filter(g => g.some(x => x.track.notes?.length)).length;
    const nextTracks = [];
    let mergedCount = 0;

    for (const group of groups) {
      const keepSplit = group.length > 1 && noteGroupCount === 1 && group[0].meta.explicitProgCount >= 2;
      if (group.length === 1 || keepSplit) {
        for (const { track, meta } of group) {
          const name = resolveMidiTrackName(track, meta, keepSplit);
          if (name) track.name = name;
          nextTracks.push(track);
        }
        continue;
      }

      // 同一 MTrk から分割されたサブトラックを1本に統合
      const base = group.find(x => x.track.notes?.length)?.track || group[0].track;
      const mergedNotes = group
        .flatMap(x => x.track.notes || [])
        .sort((a, b) => (a.ticks - b.ticks) || (b.midi - a.midi));
      base.notes = mergedNotes;

      const gmTrack = group.find(x => x.meta.hasProg || x.track.instrument?.percussion)?.track || base;
      const mergedMeta = {
        ...group[0].meta,
        hasProg: group.some(x => x.meta.hasProg)
      };
      const name = resolveMidiTrackName(gmTrack, mergedMeta, false);
      if (name) base.name = name;

      nextTracks.push(base);
      mergedCount += group.length - 1;
    }

    midi.tracks = nextTracks;
    return { mergedCount };
  }

  midi.tracks.forEach((track, i) => {
    const m = metas[i];
    const name = resolveMidiTrackName(track, m, m.splitCount > 1);
    if (name) track.name = name;
  });
  return { mergedCount: 0 };
}

// 複数トラックのノートを統合し、同じタイミング・同じ高さの重複ノートは長いほうを残して1つにまとめる
export function mergeMidiTrackNotes(tracks) {
  const byKey = new Map();
  for (const track of tracks || []) {
    for (const n of track?.notes || []) {
      const key = Number.isFinite(n.ticks) ? `${n.ticks}:${n.midi}` : `t${Math.round((n.time || 0) * 1000)}:${n.midi}`;
      const prev = byKey.get(key);
      const dur = Number.isFinite(n.durationTicks) ? n.durationTicks : (n.duration || 0);
      const prevDur = prev ? (Number.isFinite(prev.durationTicks) ? prev.durationTicks : (prev.duration || 0)) : -1;
      if (!prev || dur > prevDur) byKey.set(key, n);
    }
  }
  return [...byKey.values()].sort((a, b) => {
    const dt = (Number.isFinite(a.ticks) && Number.isFinite(b.ticks)) ? (a.ticks - b.ticks) : ((a.time || 0) - (b.time || 0));
    return dt || (b.midi - a.midi);
  });
}

// ノート配列から小節範囲とノート数の補助情報を作る
export function formatNotesDetail(notes, ppq = 480) {
  if (!notes?.length) return '0ノート';

  const barTicks = (Number(ppq) || 480) * 4;
  let minTick = Infinity;
  let maxTick = 0;
  for (const n of notes) {
    if (Number.isFinite(n.ticks)) {
      if (n.ticks < minTick) minTick = n.ticks;
      const end = n.ticks + (Number.isFinite(n.durationTicks) ? n.durationTicks : 0);
      if (end > maxTick) maxTick = end;
    }
  }

  if (Number.isFinite(minTick) && barTicks > 0) {
    const startBar = Math.floor(minTick / barTicks) + 1;
    const endBar = Math.max(startBar, Math.ceil(maxTick / barTicks - 1e-9));
    const bars = startBar === endBar ? `${startBar}小節` : `${startBar}–${endBar}小節`;
    return `${bars}・${notes.length}ノート`;
  }
  return `${notes.length}ノート`;
}

// トラック選択の一覧に出す補助情報（小節範囲とノート数）
export function formatTrackDetail(track, ppq = 480) {
  return formatNotesDetail(track?.notes || [], ppq);
}
