// モジュール間で共有する状態（代入が複数のファイルから行われるものだけ）
export const state = {
  currentMidi: null,
  selectedTracks: [],
  midiNotes: [],
  midiReady: false,
  videoReady: false,
  sourceFileBuffer: null,
  // 素材の大きさと長さ { width, height, duration, from }。video 要素から取れなければ mp4box の解析結果
  videoMeta: null,
  outputTarget: null
};
