// ---------------------------------------------------------------
// 数値の操作部品（Alight Motion 風）。今後、数値の設定はすべてこれを使う
// 数字の上を左右にドラッグすると増減（右で増える・左で減る）、タップすると数字を直接入力できる。
// 元の <input>（number / range）は隠して値の置き場にし、読み取り側はこれまでどおり input.value を読む。
// 値を変えたら元の input に input / change イベントを出す。プログラムから input.value を書き換えても表示が追従する。
// 設定は input の属性: min / max / step、data-unit（単位）、data-decimals（小数の桁）、
//   data-signed（0 を中心に ± の値。数字に符号を付け、バーは中央から伸びる）、data-drag（ドラッグ1pxあたりの増減）
// ---------------------------------------------------------------
const TAP_PX = 5;           // これより動かなければタップ（直接入力）
const DRAG_SPAN_PX = 260;   // min〜max を何pxのドラッグで動かすか（data-drag がないとき）

const valueDesc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');

export function makeScrub(input) {
  if (!input || input.dataset.scrubReady) return null;
  input.dataset.scrubReady = '1';

  const num = (v, d) => (Number.isFinite(Number(v)) && v !== '' && v !== null ? Number(v) : d);
  // 範囲・単位などは毎回属性から読む（種類によって範囲が変わる項目があるため）
  let min, max, step, unit, signed, decimals, perPx;
  function readConfig() {
    min = num(input.getAttribute('min'), -Infinity);
    max = num(input.getAttribute('max'), Infinity);
    step = num(input.getAttribute('step'), 1) || 1;
    unit = input.dataset.unit || '';
    signed = input.dataset.signed !== undefined;
    decimals = input.dataset.decimals !== undefined
      ? Number(input.dataset.decimals)
      : Math.max(0, (String(step).split('.')[1] || '').length);
    perPx = input.dataset.drag
      ? Number(input.dataset.drag)
      : Number.isFinite(max - min) ? (max - min) / DRAG_SPAN_PX : step / 2;
  }
  readConfig();

  const box = document.createElement('div');
  box.className = 'scrub';
  box.tabIndex = 0;
  box.setAttribute('role', 'slider');
  if (input.getAttribute('aria-label')) box.setAttribute('aria-label', input.getAttribute('aria-label'));
  box.innerHTML = '<span class="scrub-fill"></span><span class="scrub-val"></span><span class="scrub-unit"></span><span class="scrub-arrows" aria-hidden="true">‹ ›</span>';
  const fill = box.querySelector('.scrub-fill');
  const valEl = box.querySelector('.scrub-val');
  const unitEl = box.querySelector('.scrub-unit');

  input.hidden = true;
  input.insertAdjacentElement('afterend', box);

  const read = () => num(valueDesc.get.call(input), 0);
  const fmt = (v) => {
    const s = v.toFixed(decimals);
    return signed && v > 0 ? `+${s}` : s;
  };
  const clampV = v => Math.min(max, Math.max(min, Math.round(v / step) * step));

  function refresh() {
    readConfig();
    const v = read();
    unitEl.textContent = unit;
    box.classList.toggle('signed', signed);
    valEl.textContent = fmt(v);
    box.setAttribute('aria-valuenow', String(v));
    box.classList.toggle('disabled', input.disabled);

    // バー: 範囲が決まっていれば、どこにいるかを薄く出す（signed は真ん中を0にして左右へ伸ばす）
    if (Number.isFinite(max - min) && max > min) {
      const span = Math.max(Math.abs(min), Math.abs(max)) || 1;
      const pos = signed ? 0.5 + v / (2 * span) : (v - min) / (max - min);
      const origin = signed ? 0.5 : 0;
      const a = Math.min(pos, origin);
      fill.style.left = `${a * 100}%`;
      fill.style.width = `${Math.abs(pos - origin) * 100}%`;
    } else {
      fill.style.width = '0';
    }
  }

  function setValue(v) {
    const nv = clampV(v);
    if (nv === read()) return;
    valueDesc.set.call(input, String(Number(nv.toFixed(Math.max(decimals, 6)))));
    refresh();
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // プログラムから value を書き換えたときも表示を合わせる
  Object.defineProperty(input, 'value', {
    configurable: true,
    get() { return valueDesc.get.call(this); },
    set(v) { valueDesc.set.call(this, v); refresh(); }
  });

  let start = null;

  box.addEventListener('pointerdown', (e) => {
    if (input.disabled || box.querySelector('input')) return;
    e.preventDefault();
    box.setPointerCapture?.(e.pointerId);
    start = { x: e.clientX, v: read(), moved: false };
  });

  box.addEventListener('pointermove', (e) => {
    if (!start) return;
    const dx = e.clientX - start.x;
    if (!start.moved && Math.abs(dx) < TAP_PX) return;
    start.moved = true;
    box.classList.add('dragging');
    setValue(start.v + dx * perPx);
  });

  const end = () => {
    if (!start) return;
    const tapped = !start.moved;
    start = null;
    box.classList.remove('dragging');
    if (tapped) edit();
  };
  box.addEventListener('pointerup', end);
  box.addEventListener('pointercancel', () => {
    start = null;
    box.classList.remove('dragging');
  });

  // タップ: 数字をその場で直接入力（Enter か外をタップで確定）
  function edit() {
    const field = document.createElement('input');
    field.type = 'text';
    // iOS の数字キーボードにはマイナスがないので、± の値は普通のキーボードにする
    field.inputMode = signed || min < 0 ? 'text' : 'decimal';
    field.className = 'scrub-input';
    field.value = read().toFixed(decimals);
    box.appendChild(field);
    box.classList.add('editing');
    field.focus();
    field.select();

    let done = false;
    const commit = (ok) => {
      if (done) return;
      done = true;
      const v = Number(field.value.replace(/[^\d.+-]/g, ''));
      field.remove();
      box.classList.remove('editing');
      if (ok && Number.isFinite(v) && field.value.trim() !== '') setValue(v);
    };
    field.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') commit(true);
      if (e.key === 'Escape') commit(false);
    });
    field.addEventListener('blur', () => commit(true));
  }

  // キーボード操作（←→ で1刻み）
  box.addEventListener('keydown', (e) => {
    if (box.querySelector('input')) return;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') setValue(read() + step);
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') setValue(read() - step);
    else if (e.key === 'Enter') edit();
    else return;
    e.preventDefault();
  });

  // disabled の切り替えにも追従
  new MutationObserver(refresh).observe(input, { attributes: true });

  refresh();
  return { refresh, box };
}
