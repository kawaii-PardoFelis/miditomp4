import { $, canUseRife, iosLimited } from './util.js';
import { makeScrub } from './scrub.js';

// ---------------------------------------------------------------
// 補間の方式（Frame mix / Motion blur）の設定と、Motion blur の重ね描き
// Frame mix: 元フレームの間に来たとき中間の絵を1枚作る（クロスフェード / オプティカルフロー）
// Motion blur: 1出力フレームの間に通り過ぎる位置をいくつも取り（notes.js の createClipCursor）、
//              それぞれの絵（中間の絵も含む）を重みを付けて平均し、動きをぶらす
// ---------------------------------------------------------------

const pct = (id, def) => {
  const v = Number($(id)?.value);
  return (Number.isFinite(v) ? v : def) / 100;
};

// UI の値をまとめて読む。スライダーは 0〜100（Length は 0〜300%）
export function readInterpSettings() {
  return {
    style: $('interpStyle')?.value === 'motionblur' ? 'motionblur' : 'framemix',
    removeDup: $('removeDup')?.value !== 'off',
    // 0〜100 → 画素差 0〜12（0〜255 の平均）
    dupTolerance: pct('dupTolerance', 0) * 12,
    flow: {
      sensitivity: pct('mixSensitivity', 50),
      smooth: pct('mixSmooth', 30),
      hd: $('hdSlow')?.value === 'on' && !iosLimited()
    },
    rife: {
      model: $('rifeModel')?.value || 'v4.25-lite',
      quality: $('rifeQuality')?.value || 'standard'
    },
    blur: {
      length: pct('blurLength', 100),
      dispersion: pct('blurDispersion', 100),
      denoise: pct('blurDenoise', 0),
      deghost: pct('blurDeghost', 0)
    }
  };
}

// ログ用の説明
export function describeInterpSettings(s, interpMode) {
  const dup = s.removeDup ? 'On' : 'Off';
  if (s.style === 'motionblur') {
    const b = s.blur;
    return `補間の方式: Motion blur（Length ${Math.round(b.length * 100)}%・Dispersion ${Math.round(b.dispersion * 100)}`
      + `・Denoise ${Math.round(b.denoise * 100)}・Deghost ${Math.round(b.deghost * 100)}`
      + `・Remove duplicate ${dup}${s.removeDup ? `（許容${s.dupTolerance.toFixed(1)}）` : ''}）`;
  }
  const f = s.flow;
  const r = s.rife || {};
  const qLabels = { fast: '速い', standard: '標準', fine: '高精細', ultra: '超高精細', max: '最高精細', hd: 'HD' };
  const extra = interpMode === 'flow'
    ? `・Motion sensitivity ${Math.round(f.sensitivity * 100)}・Smooth ${Math.round(f.smooth * 100)}${f.hd ? '・HD slow' : ''}`
    : interpMode === 'rife'
      ? `・RIFE ${r.model || 'v4.25-lite'}・${qLabels[r.quality] || '標準'}`
      : '';
  return `補間の方式: Frame mix（Remove duplicate ${dup}${extra}）`;
}

// 描く元の絵を決める。戻り値 { image, blend }（blend は drawSourceFrame にそのまま渡す）
//   Motion blur（blend.samples）: 重ね描きした絵（このモジュールのキャンバス）
//   Frame mix + フロー: フロー補間の絵
//   それ以外: 元の絵とクロスフェード指定のまま
// flowInterp: createFlowInterpolator の戻り値（なければ null）
// mode: 'none'（補間なし: 各位置のコマをそのまま）/ 'blend'（クロスフェード）/ 'flow'
export function createMixer(width, height, { mode = 'none', flowInterp = null, denoise = 0 } = {}) {
  let acc = null;
  let actx = null;
  // Denoise: 重ねた絵を少しぼかす（0〜1 → 0〜2px）。ctx.filter が使えない環境では何もしない
  const blurPx = Math.max(0, denoise) * 2;
  const stats = { frames: 0, draws: 0 };

  function ensureCanvas() {
    if (acc) return;
    acc = document.createElement('canvas');
    acc.width = width;
    acc.height = height;
    actx = acc.getContext('2d');
  }

  // 重みを付けた平均: k 番目までの合計の重み cum に対して、w/cum の不透明度で重ねる
  async function composite(samples) {
    ensureCanvas();
    actx.save();
    actx.globalCompositeOperation = 'source-over';
    actx.clearRect(0, 0, width, height);
    if (blurPx > 0.05 && 'filter' in actx) actx.filter = `blur(${blurPx.toFixed(2)}px)`;

    let cum = 0;
    const put = (img, w) => {
      if (!img || !(w > 0)) return;
      cum += w;
      actx.globalAlpha = w / cum;
      actx.drawImage(img, 0, 0, width, height);
      stats.draws++;
    };

    for (const s of samples) {
      if (!s.b) put(s.a, s.w);
      else if ((mode === 'flow' || mode === 'rife') && flowInterp) put(await flowInterp.interpolate(s.a, s.b, s.t), s.w); // 次の呼び出しで上書きされるので、すぐ描く
      else if (mode === 'blend') {
        put(s.a, s.w * (1 - s.t));
        put(s.b, s.w * s.t);
      } else put(s.t < 0.5 ? s.a : s.b, s.w);
    }

    actx.restore();
    stats.frames++;
    return acc;
  }

  return {
    async resolve(source, blend) {
      if (blend?.samples) {
        // 1か所だけで中間の絵も要らないなら、重ね描きせずそのまま
        const only = blend.samples.length === 1 && !blend.samples[0].b && blurPx <= 0.05 ? blend.samples[0].a : null;
        return { image: only || await composite(blend.samples), blend: null, composed: !only };
      }
      if (blend?.image && flowInterp) {
        return { image: await flowInterp.interpolate(source, blend.image, blend.alpha), blend: null, composed: true };
      }
      return { image: source, blend, composed: false };
    },

    summary() {
      return stats.frames ? `Motion blur: 重ね描き${stats.frames}枚（平均${(stats.draws / stats.frames).toFixed(1)}回/枚）` : '';
    }
  };
}

// 方式に合わせて、関係する設定だけ見せる。スライダーの値も横に出す
export function initInterpUI() {
  const styleEl = $('interpStyle');
  const interpEl = $('frameInterp');
  const dupEl = $('removeDup');

  const update = () => {
    const blur = styleEl?.value === 'motionblur';
    const flow = ['flow', 'flowown'].includes(interpEl?.value) && !iosLimited();
    const rife = interpEl?.value === 'rife' && canUseRife();
    const show = (id, on) => {
      const el = $(id);
      if (el) el.style.display = on ? '' : 'none';
    };
    show('frameMixSettings', !blur && flow);
    show('motionBlurSettings', blur);
    show('rifeModelRow', rife);
    show('rifeQualityRow', rife);
    show('hdSlowRow', flow);
    show('dupToleranceRow', blur && dupEl?.value !== 'off');
  };

  [styleEl, interpEl, dupEl].forEach(el => el?.addEventListener('change', update));

  // スライダーは数値の操作部品（左右ドラッグで増減・タップで直接入力）に置き換える
  document.querySelectorAll('.interp-slider input[type="range"]').forEach((input) => {
    input.parentElement.querySelector('output')?.remove();
    makeScrub(input);
  });

  // HD slow の行はフロー補間を選んだときだけ出る（iOS の制限中はフローを選べないので出ない）
  document.addEventListener('ioslimitchange', update);
  update();
}
