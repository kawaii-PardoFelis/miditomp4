import { $, isIOS } from './util.js';
import { EASE_LABELS, defaultEaseSpec, isLinearEase, makeEasing, normalizeEaseSpec } from './easing.js';
import { createEaseButton } from './ease-editor.js';
import { makeScrub } from './scrub.js';
import { barsToSeconds } from './effects.js';

// ---------------------------------------------------------------
// VIDEOタブの主な設定（MODE / 反転スタイル / 再生スタイル / イージング / 終了時スタイル）
// ボタン（.seg）で選び、生成処理が読む隠しセレクト（flipMode / reverseMode / playMode / shortVideoMode）に書き込む
// イージング（ノート内の速さ）は共通のイージングエディタで決め、getSpeedEase() で渡す
// 各項目はメニュー（.menu-btn。名前と今の値。2列）をタップするとサブメニュー（.submenu）が画面中央にポップアップする。右上の×か背景のタップで閉じる（選んでも閉じない）。開くのは1つだけ。反転時の動き・フレーム補間・サイン波も同じ形（選択ボタンのない項目は今の値が空）
// ---------------------------------------------------------------
const MODES_STORAGE_KEY = 'miditomp4.modes.v1';

const DEFAULTS = {
  mode: 'flip',        // oshima（順再生⇄逆再生）/ flip（左右反転）
  switchStyle: 'alternate', // alternate（全ノートで切り替え）/ random / manual（ピアノロールの指定）
  play: 'loop',        // loop（1ノートずつ頭から）/ continuous（そのまま再生）
  end: 'freeze'        // 素材が足りないとき: freeze / loop / stretch（ノートの長さに合わせてスロー）
};

const VALID = {
  mode: ['oshima', 'flip'],
  switchStyle: ['alternate', 'random', 'manual'],
  play: ['loop', 'continuous'],
  end: ['freeze', 'loop', 'stretch']
};

const settings = { ...DEFAULTS };

try {
  const saved = JSON.parse(localStorage.getItem(MODES_STORAGE_KEY) || 'null');
  if (saved && typeof saved === 'object') {
    for (const key of Object.keys(VALID)) {
      if (VALID[key].includes(saved[key])) settings[key] = saved[key];
    }
  }
} catch (_) {
  // 読めなければ初期値
}

const SEGMENTS = { segMode: 'mode', segSwitch: 'switchStyle', segPlay: 'play', segEnd: 'end' };

// ---- イージング（ノート内の速さ）。直線の Bezier ＝一定の速さ ----
const SPEED_EASE_KEY = 'miditomp4.speedease.v1';
let speedEase = defaultEaseSpec('bezier');

try {
  const saved = JSON.parse(localStorage.getItem(SPEED_EASE_KEY) || 'null');
  if (saved) {
    speedEase = normalizeEaseSpec(saved, defaultEaseSpec('bezier'));
  } else {
    // 以前の速度スタイル「指定」（だんだん速く・遅く・ゆっくり→速く→ゆっくり）を同じ形の Bezier に引き継ぐ
    const old = JSON.parse(localStorage.getItem(MODES_STORAGE_KEY) || 'null');
    const OLD = {
      in: [{ x: 1 / 3, y: 0 }, { x: 2 / 3, y: 1 / 3 }],
      out: [{ x: 1 / 3, y: 2 / 3 }, { x: 2 / 3, y: 1 }],
      inout: [{ x: 1 / 3, y: 0 }, { x: 2 / 3, y: 1 }]
    };
    if (old?.speed === 'ease' && OLD[old.ease]) speedEase = defaultEaseSpec('bezier', OLD[old.ease]);
  }
} catch (_) {
  // 読めなければ一定
}

function speedEaseName(spec) {
  return isLinearEase(spec) ? '一定' : EASE_LABELS[spec.type];
}

// ---- 時間制御の設定: イージングが効く長さ（note: ノート全体 / seconds: 秒数 / bars: 小節単位。今の BPM で秒に直す） ----
const SPEED_SPAN_KEY = 'miditomp4.speedspan.v1';
const SPEED_SPAN_MODES = ['note', 'seconds', 'bars'];
const SPEED_AFTER_MODES = ['hold', 'linear'];
const BAR_DIVS = [1, 2, 4, 8, 16, 32, 64];
const speedSpan = { mode: 'note', seconds: 0.3, barDiv: 4, barCount: 1, after: 'hold', preview: true };

try {
  const saved = JSON.parse(localStorage.getItem(SPEED_SPAN_KEY) || 'null');
  if (saved && typeof saved === 'object') {
    if (SPEED_SPAN_MODES.includes(saved.mode)) speedSpan.mode = saved.mode;
    if (Number.isFinite(saved.seconds) && saved.seconds > 0) speedSpan.seconds = saved.seconds;
    if (BAR_DIVS.includes(saved.barDiv)) speedSpan.barDiv = saved.barDiv;
    if (Number.isInteger(saved.barCount) && saved.barCount > 0) speedSpan.barCount = saved.barCount;
    if (SPEED_AFTER_MODES.includes(saved.after)) speedSpan.after = saved.after;
    speedSpan.preview = saved.preview !== false;
  }
} catch (_) {
  // 読めなければノート全体
}

function currentBpm() {
  const v = Number($('rollBpm')?.value);
  return Number.isFinite(v) && v > 0 ? v : 120;
}

// 効く長さ（秒）。ノート全体なら null
function speedSpanSeconds() {
  if (speedSpan.mode === 'seconds') return speedSpan.seconds;
  if (speedSpan.mode === 'bars') return barsToSeconds(speedSpan.barCount, speedSpan.barDiv, currentBpm());
  return null;
}

function speedSpanName() {
  const sec = speedSpanSeconds();
  if (sec === null) return '';
  return ` / ${sec.toFixed(2)}秒${speedSpan.after === 'hold' ? '・止まる' : '・一定速'}`;
}

// 生成処理用: 一定かつ止まる指定なしなら null、それ以外は { g, d, seconds, hold, name }
export function getSpeedEase() {
  const seconds = speedSpanSeconds();
  const hold = seconds !== null && speedSpan.after === 'hold';
  if (isLinearEase(speedEase) && !hold) return null;
  const f = makeEasing(speedEase, true);
  const g = u => Math.min(1, Math.max(0, f(Math.min(1, Math.max(0, u)))));
  const H = 1e-3;
  const d = (u) => {
    const a = Math.max(0, u - H);
    const b = Math.min(1, u + H);
    return (g(b) - g(a)) / (b - a);
  };
  // seconds: 効く長さ（秒。null ならノート全体）、hold: true なら効く長さの間に最後まで進んで停止
  return { g, d, seconds, hold, name: speedEaseName(speedEase) + speedSpanName() };
}

// 開いているサブメニューのセグメントID（null なら全部閉じている。保存はしない）
// 補間の種類・方式の表示名
function interpName() {
  const kind = $('frameInterp')?.value;
  const KIND = { none: 'なし', blend: 'なめらか', rife: 'RIFE AI', flow: 'OpenCV', flowown: '自前推定' };
  const style = $('interpStyle')?.value === 'motionblur' ? 'Motion blur' : 'Frame mix';
  return `${style} / ${KIND[kind || 'none'] || kind}`;
}

// 簡易音声の波形設定（保存・メニュー表示）
const AUDIO_STORAGE_KEY = 'miditomp4.audio.v1';
const AUDIO_WAVE_LABELS = { square: 'Square', sine: 'Sine', triangle: 'Triangle', sawtooth: 'Sawtooth' };
{
  const waveEl = $('audioWave');
  try {
    const saved = JSON.parse(localStorage.getItem(AUDIO_STORAGE_KEY) || 'null');
    if (waveEl && saved?.wave && AUDIO_WAVE_LABELS[saved.wave]) waveEl.value = saved.wave;
  } catch (_) {
    // 読めなければ既定値（Square）
  }
  waveEl?.addEventListener('change', () => {
    try {
      localStorage.setItem(AUDIO_STORAGE_KEY, JSON.stringify({ wave: waveEl.value }));
    } catch (_) {
      // noop
    }
    apply();
  });
  $('audioEnabled')?.addEventListener('change', () => apply());
}

function audioMenuName() {
  if (!$('audioEnabled')?.checked) return 'オフ';
  const w = $('audioWave')?.value || 'square';
  return AUDIO_WAVE_LABELS[w] || w;
}

let openMenu = null;

const SWITCH_HINTS = {
  oshima: {
    alternate: '毎ノート、順再生と逆再生を交互に切り替えます。',
    random: 'ノートごとにランダムで逆再生します。',
    manual: 'ピアノロールの「set reverse」で印を付けた和音を逆再生します。'
  },
  flip: {
    alternate: '毎ノート、左右反転を交互に切り替えます。',
    random: 'ノートごとにランダムで左右反転します。',
    manual: 'ピアノロールの「set mirror」で印を付けた和音を反転します。'
  }
};

const PLAY_HINTS = {
  loop: isIOS
    ? 'ノートごとに範囲の頭から再生し直します（iOSでは必要な最大秒数＋1.5秒だけ素材を使います）。'
    : 'ノートごとに範囲の頭から再生し直します。',
  continuous: 'ノートが変わっても続きから再生します。'
};

const END_HINTS = {
  freeze: '素材が足りないときは最後のフレームで止めます。',
  loop: '素材が足りないときは頭からループします。',
  stretch: '素材が足りないときはノートの長さに合わせてスロー再生します。'
};

function save() {
  try {
    localStorage.setItem(MODES_STORAGE_KEY, JSON.stringify(settings));
  } catch (_) {
    // 保存できない環境では毎回初期値
  }
}

function setSelect(id, value) {
  const el = $(id);
  if (el && el.value !== value) {
    el.value = value;
    el.dispatchEvent(new Event('change'));
  }
}

function apply() {
  // ボタンの見た目
  for (const [segId, key] of Object.entries(SEGMENTS)) {
    for (const btn of $(segId).querySelectorAll('button')) {
      btn.classList.toggle('active', btn.dataset.value === settings[key]);
    }
  }

  // メニューの今の値とサブメニューの開閉
  for (const menuBtn of document.querySelectorAll('.menu-btn[data-menu]')) {
    const segId = menuBtn.dataset.menu;
    const seg = document.getElementById(segId);
    const active = seg?.querySelector('button.active');
    let value = active ? active.textContent.trim() : '';
    if (segId === 'foldSpeed') {
      const holdActive = speedSpanSeconds() !== null && speedSpan.after === 'hold';
      value = speedEaseName(speedEase) + (!isLinearEase(speedEase) || holdActive ? speedSpanName() : '');
    }
    if (segId === 'foldInterp') value = interpName();
    if (segId === 'foldSine') value = audioMenuName();
    menuBtn.querySelector('.menu-value').textContent = value;

    const open = openMenu === segId;
    menuBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    menuBtn.classList.toggle('open', open);
    menuBtn.nextElementSibling.hidden = !open;
  }
  // メニュー以外のボタン（data-popup。MIDIタブの TRACK など）から開くパネル
  for (const btn of document.querySelectorAll('[data-popup]')) {
    const open = openMenu === btn.dataset.popup;
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    $(btn.dataset.popup).hidden = !open;
  }
  document.body.classList.toggle('menu-modal-open', !!openMenu);
  $('menuBackdrop').hidden = !openMenu;

  // 生成処理が読むセレクトへ
  const oshima = settings.mode === 'oshima';
  setSelect('flipMode', oshima ? 'none' : settings.switchStyle);
  setSelect('reverseMode', oshima ? settings.switchStyle : 'none');
  setSelect('playMode', settings.play);
  setSelect('shortVideoMode', settings.end);

  // 表示の言葉
  $('switchStyleName').textContent = oshima ? '反転スタイル（順⇄逆）' : '反転スタイル（左右）';
  $('modeHint').textContent = oshima ? '順再生と逆再生を行ったり来たりします。' : '映像を左右反転させます。';
  $('switchHint').textContent = SWITCH_HINTS[settings.mode][settings.switchStyle];
  $('playHint').textContent = PLAY_HINTS[settings.play];
  $('endHint').textContent = END_HINTS[settings.end];
  const rollFlipBtn = $('rollModeFlip');
  if (rollFlipBtn) $('rollFlipLabel').textContent = oshima ? 'set reverse' : 'set mirror';
}

// 補間の種類・方式を変えたらメニューの表示を更新する（apply の中で付けると呼ぶたびに増えるので、ここで1回だけ）
for (const id of ['frameInterp', 'interpStyle']) $(id)?.addEventListener('change', () => apply());

// ピアノロールに切り替えたら「指定」、MIDIに戻したら「全ノート」に（pianoroll.js から呼ぶ）
export function setSwitchStyle(style) {
  if (!VALID.switchStyle.includes(style)) return;
  settings.switchStyle = style;
  save();
  apply();
}

export function getSwitchStyle() {
  return settings.switchStyle;
}

// サブメニューは画面の中央に出るパネル。右上の×（と背景のタップ）で閉じる
const backdrop = document.createElement('div');
backdrop.id = 'menuBackdrop';
backdrop.hidden = true;
document.body.appendChild(backdrop);

// ポップアップを開く／閉じる（pianoroll.js などから呼ぶ）
export function openPopup(id) {
  openMenu = id;
  apply();
}

export function closeMenu() {
  openMenu = null;
  apply();
}

// パネルの上に見出しと×を入れる
function addPanelHead(panel, titleText) {
  const head = document.createElement('div');
  head.className = 'submenu-head';
  const title = document.createElement('span');
  title.className = 'submenu-title';
  title.textContent = titleText;
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'submenu-close';
  close.setAttribute('aria-label', '閉じる');
  close.innerHTML = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 4 L16 16 M16 4 L4 16"/></svg>';
  // data-return があるパネルは、×で閉じるとそのメニューに戻る
  close.addEventListener('click', () => {
    if (panel.dataset.return) {
      openMenu = panel.dataset.return;
      apply();
    } else {
      closeMenu();
    }
  });
  head.append(title, close);
  panel.prepend(head);
}

for (const btn of document.querySelectorAll('[data-popup]')) {
  const panel = $(btn.dataset.popup);
  addPanelHead(panel, panel.dataset.title || '');
  btn.addEventListener('click', () => {
    openMenu = btn.dataset.popup;
    apply();
    // 隠れている間は幅0のキャンバス（動きのプレビュー）を描き直す
    document.dispatchEvent(new CustomEvent('tabchange', { detail: { tab: 'menu' } }));
  });
}

for (const menuBtn of document.querySelectorAll('.menu-btn[data-menu]')) {
  const panel = menuBtn.nextElementSibling;
  const head = document.createElement('div');
  head.className = 'submenu-head';
  const title = document.createElement('span');
  title.className = 'submenu-title';
  title.textContent = menuBtn.querySelector('.style-name').textContent;
  // 名前が切り替わる項目（反転スタイル）に追従させる
  new MutationObserver(() => { title.textContent = menuBtn.querySelector('.style-name').textContent; })
    .observe(menuBtn.querySelector('.style-name'), { childList: true, characterData: true, subtree: true });
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'submenu-close';
  close.setAttribute('aria-label', '閉じる');
  close.innerHTML = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 4 L16 16 M16 4 L4 16"/></svg>';
  close.addEventListener('click', () => {
    openMenu = null;
    apply();
  });
  head.append(title, close);
  panel.prepend(head);

  menuBtn.addEventListener('click', () => {
    openMenu = menuBtn.dataset.menu;
    apply();
    // 隠れている間は幅0のキャンバス（動きのプレビュー）を描き直す
    document.dispatchEvent(new CustomEvent('tabchange', { detail: { tab: 'menu' } }));
  });
}

for (const [segId, key] of Object.entries(SEGMENTS)) {
  $(segId).addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-value]');
    if (!btn || !VALID[key].includes(btn.dataset.value)) return;
    settings[key] = btn.dataset.value;
    save();
    apply();
  });
}

// 背景をタップしても閉じる
backdrop.addEventListener('click', () => {
  openMenu = null;
  apply();
});

createEaseButton($('speedEaseBtn'), {
  title: 'イージング（ノート内の速さ）',
  get: () => speedEase,
  set: (spec) => {
    speedEase = spec;
    try {
      localStorage.setItem(SPEED_EASE_KEY, JSON.stringify(spec));
    } catch (_) {
      // 保存できない環境では毎回一定
    }
    apply();
  },
  label: spec => (isLinearEase(spec) ? 'Bezier（直線＝一定）' : EASE_LABELS[spec.type])
});

// 時間制御の設定パネル（効く長さ・終わったあと）
function initSpeedSpanUI() {
  const modeEl = $('speedSpanMode');
  const secEl = $('speedSpanSeconds');
  const divEl = $('speedSpanBarDiv');
  const countEl = $('speedSpanBarCount');
  const afterEl = $('speedAfterMode');
  if (!modeEl || !secEl || !divEl || !countEl) return;

  modeEl.value = speedSpan.mode;
  secEl.value = speedSpan.seconds.toFixed(2);
  divEl.value = String(speedSpan.barDiv);
  countEl.value = String(speedSpan.barCount);
  if (afterEl) afterEl.value = speedSpan.after;
  makeScrub(secEl);
  makeScrub(countEl);

  function saveSpan() {
    try {
      localStorage.setItem(SPEED_SPAN_KEY, JSON.stringify(speedSpan));
    } catch (_) {
      // 保存できない環境では毎回ノート全体
    }
  }

  function sync() {
    $('speedSpanSecondsRow').hidden = speedSpan.mode !== 'seconds';
    $('speedSpanBarsRow').hidden = speedSpan.mode !== 'bars';
    const afterRow = $('speedAfterRow');
    if (afterRow) afterRow.hidden = speedSpan.mode === 'note';
    const hint = $('speedSpanHint');
    if (hint) {
      hint.textContent = speedSpan.mode === 'note'
        ? 'ノート全体に対してイージングで再生速度を変えます。'
        : speedSpan.after === 'hold'
          ? 'ノートの頭からこの長さの間にイージングで最後まで進み、残りの時間は最後の絵で止まります。ノートより長いときはノート全体に効きます。'
          : 'ノートの頭からこの長さだけイージングで速さを変え、その後は一定の速さで再生します。ノートより長いときはノート全体に効きます。';
    }
    const sec = barsToSeconds(speedSpan.barCount, speedSpan.barDiv, currentBpm());
    $('speedSpanBarInfo').textContent = `＝ ${sec.toFixed(3)}秒（BPM ${currentBpm()}）`;
    apply();
  }

  function read() {
    if (SPEED_SPAN_MODES.includes(modeEl.value)) speedSpan.mode = modeEl.value;
    const sec = Number(secEl.value);
    if (Number.isFinite(sec) && sec > 0) speedSpan.seconds = sec;
    const div = Number(divEl.value);
    if (BAR_DIVS.includes(div)) speedSpan.barDiv = div;
    const count = Math.round(Number(countEl.value));
    if (Number.isFinite(count) && count > 0) speedSpan.barCount = count;
    if (afterEl && SPEED_AFTER_MODES.includes(afterEl.value)) speedSpan.after = afterEl.value;
    saveSpan();
    sync();
  }

  for (const el of [modeEl, secEl, divEl, countEl, afterEl].filter(Boolean)) {
    el.addEventListener('input', read);
    el.addEventListener('change', read);
  }
  // BPM を変えたら小節単位の秒数を計算し直す（pianoroll.js が出す）
  document.addEventListener('bpmchange', sync);
  sync();

  initSpeedPreview(saveSpan);
}

// ---------------------------------------------------------------
// 時間制御のプレビュー（軽い図）: 1/4音符のノート4つを今の BPM で流し、再生位置を時間制御あり（白）と一定の速さ（灰）で並べて見せる。
// 速さの変わり方が分かりやすいよう、ノートごとに 右へ行く（順再生）→ 左へ戻る（逆再生）を交互に繰り返す
// （大島の「全ノート」と同じ。1ノートずつ・そのまま再生のどちらでも、順と逆が交互ならこの動きになる）。
// 上の2本の線は丸（再生位置）、下のグラフは横が時間・縦が再生位置。各ノートの明るい所がイージングの効く長さ。
// 位置の計算は notes.js の createClipCursor と同じ（頭から効く長さ L で g を使い切り、その後は一定）。
// 設定パネルが開いていてプレビューが On の間だけ動かす
// ---------------------------------------------------------------
const SPEED_PREVIEW_NOTES = 4;    // 1/4音符をいくつ並べるか
const SPEED_PREVIEW_HOLD = 0.6;   // 4つ流し終えてから次に始めるまで（秒）

function initSpeedPreview(saveSpan) {
  const canvas = $('speedPreview');
  const onEl = $('speedPreviewOn');
  const hint = $('speedPreviewHint');
  if (!canvas || !onEl) return;

  let raf = 0;
  let t0 = 0;

  function showOrHide() {
    canvas.hidden = !onEl.checked;
    if (hint) hint.hidden = !onEl.checked;
  }

  onEl.checked = speedSpan.preview;
  showOrHide();
  onEl.addEventListener('change', () => {
    speedSpan.preview = onEl.checked;
    saveSpan();
    showOrHide();
    start();
  });

  function frame(now) {
    raf = 0;
    if (!onEl.checked || !canvas.clientWidth) return; // 閉じたら止める（開いたら start で再開）

    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(canvas.clientWidth * dpr);
    const h = Math.round(canvas.clientHeight * dpr);
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;

    const ease = getSpeedEase();
    const span = speedSpanSeconds();
    const COUNT = SPEED_PREVIEW_NOTES;
    // 1/4音符1つの長さ（秒）と、効く長さ（ノートより長ければノート全体）
    const N = 60 / currentBpm();
    const L = ease ? Math.min(N, span ?? N) : 0;
    // ノートの中の時刻 u（秒）での再生位置（0〜1。ノート内の割合）
    // notes.js の createClipCursor（easedK）と式を揃える
    const posIn = (u, withEase) => {
      if (!withEase || !ease) return u / N;
      if (ease.hold) return u < L ? ease.g(u / L) : 1;
      return (u < L ? ease.g(u / L) * L : u) / N;
    };
    // 奇数番目のノートは逆再生（右端から左へ戻る）
    const dirPos = (i, p) => (i % 2 ? 1 - p : p);
    // 全体の時刻 T での表示位置（0〜1）
    const posAt = (T, withEase) => {
      const i = Math.min(COUNT - 1, Math.floor(T / N));
      return dirPos(i, posIn(Math.min(N, T - i * N), withEase));
    };

    const total = N * COUNT;
    const cycle = total + SPEED_PREVIEW_HOLD;
    const T = Math.min(total, Math.max(0, ((now - t0) / 1000) % cycle));
    const noteIdx = Math.min(COUNT - 1, Math.floor(T / N));

    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, w, h);

    const pad = 12 * dpr;
    const left = pad + 50 * dpr;
    const right = w - pad;
    const width = right - left;
    const r = 6 * dpr;
    ctx.font = `${10 * dpr}px system-ui, sans-serif`;
    ctx.textBaseline = 'middle';

    // 再生位置の2本の線（上: 時間制御あり、下: 一定）
    const rows = [
      { y: h * 0.12, label: '時間制御', x: posAt(T, true), color: '#eeeeee' },
      { y: h * 0.27, label: '一定', x: posAt(T, false), color: '#7a7a7a' }
    ];
    for (const row of rows) {
      ctx.fillStyle = '#8c8c8c';
      ctx.fillText(row.label, pad, row.y);
      ctx.strokeStyle = '#333';
      ctx.lineWidth = 2 * dpr;
      ctx.beginPath();
      ctx.moveTo(left, row.y);
      ctx.lineTo(right, row.y);
      ctx.stroke();
      ctx.fillStyle = row.color;
      ctx.beginPath();
      ctx.arc(left + width * Math.min(1, Math.max(0, row.x)), row.y, r, 0, Math.PI * 2);
      ctx.fill();
    }

    // グラフ: 横が時間（1/4音符4つ）、縦が再生位置
    const gTop = h * 0.40;
    const gBot = h * 0.76;
    const gH = gBot - gTop;
    const noteW = width / COUNT;
    ctx.fillStyle = '#8c8c8c';
    ctx.fillText('位置', pad, (gTop + gBot) / 2);
    for (let i = 0; i < COUNT; i++) {
      const x0 = left + i * noteW;
      ctx.fillStyle = i === noteIdx ? '#1c1c1c' : '#121212';
      ctx.fillRect(x0 + dpr, gTop, noteW - 2 * dpr, gH);
      // イージングの効く長さ
      if (L > 0) {
        ctx.fillStyle = i === noteIdx ? '#333' : '#262626';
        ctx.fillRect(x0 + dpr, gTop, (noteW - 2 * dpr) * (L / N), gH);
      }
      ctx.fillStyle = '#8c8c8c';
      ctx.textAlign = 'center';
      ctx.fillText(i % 2 ? '← 戻る' : '行く →', x0 + noteW / 2, gBot + 8 * dpr);
      ctx.textAlign = 'left';
    }

    // 再生位置の線（灰: 一定、白: 時間制御あり）
    const STEPS = 48;
    for (const withEase of [false, true]) {
      ctx.strokeStyle = withEase ? '#eeeeee' : '#666';
      ctx.lineWidth = (withEase ? 2 : 1.5) * dpr;
      for (let i = 0; i < COUNT; i++) {
        ctx.beginPath();
        for (let j = 0; j <= STEPS; j++) {
          const u = (j / STEPS) * N;
          const p = posIn(u, withEase);
          const y = dirPos(i, p);
          const x = left + i * noteW + (u / N) * noteW;
          const yy = gBot - y * gH;
          if (j === 0) ctx.moveTo(x, yy);
          else ctx.lineTo(x, yy);
        }
        ctx.stroke();
      }
    }

    // 今の時刻
    const cx = left + (T / total) * width;
    ctx.fillStyle = '#eeeeee';
    ctx.fillRect(cx - dpr / 2, gTop - 3 * dpr, dpr, gH + 6 * dpr);
    ctx.beginPath();
    ctx.arc(cx, gBot - posAt(T, true) * gH, 3.5 * dpr, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#8c8c8c';
    const info = ease
      ? `1/4＝${N.toFixed(2)}秒（BPM ${currentBpm()}）・効く長さ ${span === null || span >= N ? 'ノート全体' : `${L.toFixed(2)}秒（${ease.hold ? '止まる' : '一定速'}）`}`
      : '時間制御は一定（カーブが直線）';
    ctx.fillText(info, pad, h * 0.93);

    raf = requestAnimationFrame(frame);
  }

  function start() {
    if (raf || !onEl.checked) return;
    t0 = performance.now();
    raf = requestAnimationFrame(frame);
  }

  // パネルを開いたとき（data-popup のボタンが tabchange を出す）に動かし始める
  document.addEventListener('tabchange', start);
}

initSpeedSpanUI();

apply();

// ---------------------------------------------------------------
// 出力設定メニュー（画面下の生成ボタンの横）。タップで設定パネルが上に飛び出す
// ---------------------------------------------------------------
function updateOutMenuValue() {
  const res = $('outputResolution').value;
  const resText = res === 'auto' ? '自動' : res === 'original' ? '元のまま' : `長辺${res}`;
  $('outMenuValue').textContent = `${resText} / ${$('outputFps').value}fps`;
}

function setOutPanelOpen(open) {
  $('outPanel').hidden = !open;
  $('outMenuBtn').setAttribute('aria-expanded', open ? 'true' : 'false');
}

$('outMenuBtn').addEventListener('click', () => setOutPanelOpen($('outPanel').hidden));
// 生成を始めたら閉じる
$('generateBtn').addEventListener('click', () => setOutPanelOpen(false));
// パネルの外をタップしたら閉じる
document.addEventListener('pointerdown', (e) => {
  if ($('outPanel').hidden) return;
  if (e.target.closest('#outPanel, #outMenuBtn')) return;
  setOutPanelOpen(false);
});
for (const id of ['outputResolution', 'outputFps']) $(id).addEventListener('change', updateOutMenuValue);
makeScrub($('freezeSeconds'));
updateOutMenuValue();
