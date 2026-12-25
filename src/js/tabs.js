import { $ } from './util.js';

// ---------------------------------------------------------------
// タブ（MIDI編集 / チョップ（動画の切り出し） / 動画編集）
// 切り替えたら 'tabchange' を出す。隠れている間は幅0で描けないキャンバス（ピアノロール・手書きイージング）が描き直す
// ---------------------------------------------------------------
const TAB_STORAGE_KEY = 'miditomp4.tab.v1';

const TABS = [
  { tab: 'tabMidi', panel: 'panelMidi', name: 'midi' },
  { tab: 'tabChop', panel: 'panelChop', name: 'chop' },
  { tab: 'tabVideo', panel: 'panelVideo', name: 'video' }
];

export function getActiveTab() {
  return TABS.find(t => !$(t.panel).hidden)?.name || 'midi';
}

export function showTab(name) {
  const target = TABS.find(t => t.name === name) || TABS[0];

  for (const t of TABS) {
    const on = t === target;
    $(t.tab).classList.toggle('active', on);
    $(t.tab).setAttribute('aria-selected', on ? 'true' : 'false');
    $(t.panel).hidden = !on;
  }

  // MIDIタブではディスプレイがピアノロールになる（CSS が見る）
  // 上のボタン列もタブごとに入れ替える（tab-midi / tab-chop / tab-video）
  for (const t of TABS) document.body.classList.toggle(`tab-${t.name}`, t === target);

  try {
    localStorage.setItem(TAB_STORAGE_KEY, target.name);
  } catch (_) {
    // 保存できない環境では毎回MIDI編集から
  }

  document.dispatchEvent(new CustomEvent('tabchange', { detail: { tab: target.name } }));
}

for (const t of TABS) {
  $(t.tab).addEventListener('click', () => showTab(t.name));
}

let saved = null;
try {
  saved = localStorage.getItem(TAB_STORAGE_KEY);
} catch (_) {
  saved = null;
}

showTab(TABS.some(t => t.name === saved) ? saved : 'midi');
