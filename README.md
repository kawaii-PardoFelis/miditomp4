# miditomp4（MIDI同期動画ジェネレーター）

音MADスマホ勢向けの、**MIDIノートに同期して動画を反転・逆再生・切り替えてMP4を生成するブラウザ完結ツール**です。  
選んだ動画・MIDI ファイルは外部サーバーへ送信されず、すべて端末内のブラウザで処理されます。

<p align="center">
  <a href="https://kawaii-pardofelis.github.io/miditomp4/">
    <img src=".github/assets/launch-button.svg" alt="このボタンを押してアプリを起動" width="420">
  </a>
</p>

<p align="center">
  <a href="https://kawaii-pardofelis.github.io/miditomp4/">https://kawaii-pardofelis.github.io/miditomp4/</a>
</p>

> [!TIP]
> アプリを起動すると、画面上部に **「ホーム画面に追加（PWA）」** の案内が表示されます。  
> ホーム画面に追加すると、全画面・オフライン対応・自動更新つきのアプリとして使えます。

---

## 主な機能

### MIDI タブ（ピアノロール）
- `.mid` / `.midi` ファイルの読み込み（複数トラックの選択・一括読み込みに対応）
- ピアノロールでのノート編集（配置、範囲選択、コピー・貼り付け、オクターブ／半音移動、削除、全選択、Undo / Redo）
- BPM・小節数の変更、プレビュー再生／停止
- **set mirror / set reverse**：指定したノートごとに反転・逆再生を割り当て
- **insert vid**：ノートごとに使う動画チョップを手動指定
- 簡易サイン波のオン／オフ、発音モード（ノートの長さ／次ノートまで／開始時クリック）

### CHOP タブ（素材の切り出し）
- 動画から複数区間（チョップ）を切り出し・追加・名前変更・削除
- ズーム付きスクラブバー＆クロップバー（開始・終了位置）、範囲再生／リセット
- ノートへの割り当て方式：`順番に` / `音の高さで（半音ごと）` / `ランダム` / `手動指定（insert vid）`
- 範囲スタイル：`そのまま流す` / `範囲全体を使う（次のノートまでに収める）`

### VIDEO タブ（動き・エフェクト・補間）
- **MODE**：`反転`（左右反転） / `大島`（順再生・逆再生の切り替え）
- **反転・逆再生スタイル**：`全ノート`（交互） / `ランダム` / `指定`（ピアノロール）
- **再生スタイル**：`1ノートずつ` / `そのまま再生`
- **終了時スタイル**：動画が短い場合の挙動（`フリーズ` / `ループ` / `ノーツに依存`）
- **イージング（時間制御・動き）**：`Bezier` / `Elastic` / `Step` / `Bounce` / `Noise` / `Write`（手描き）
- **反転・大島時の動き（FX）**：`Scale` / `Position（横・縦）` / `Rotate` / `ぷるぷる（伸び縮み）` / `不透明度`（プレビュー・復帰時間指定あり）
- **フレーム補間**：`なし` / `クロスフェード` / `AI補間（RIFE・WebGPU推奨）` / `オプティカルフロー（OpenCV / 自前推定）`（`Frame mix` / `Motion blur`、抽出fps、Remove duplicate、HD slow など）

### 出力・その他
- 出力設定：解像度（`自動` / `元動画のまま` / `2160` / `1920` / `1280` / `720`）、fps（`30fps` / `60fps`）、終了フリーズ時間
- 生成後は **DOWNLOAD / SHARE** に対応（設定で **別タブで開く** も表示可能）
- ログ表示・コピー・共有・拡大表示
- PWA のホーム画面追加・更新確認・キャッシュ削除（設定メニュー内）

---

## 使い方（基本の3ステップ）

1. **MIDI** タブで `.mid` / `.midi` を読み込む（またはピアノロールで直接打ち込む）
2. **CHOP** タブで動画を選び、使う範囲を切り出す
3. **VIDEO** タブでモードや動きを調整し、下の **「動画を生成する」** をタップ

---

## 動作環境・注意事項

- **PWA / 更新について**  
  HTTPS（GitHub Pages）上で動作し、初回読み込み後はオフラインでも利用できます。更新がある場合は、動画未読み込み時は自動で適用され、動画読み込み中は作業を消さないよう画面上部にバナーが表示されます（設定メニューから手動での更新確認・キャッシュ削除も可能）。
- **エンコード・フレーム抽出**  
  `WebCodecs`（H.264 + AAC）および `mp4box.js` + `VideoDecoder` を優先して使用し、非対応環境や失敗時は `MediaRecorder` 等にフォールバックします。
- **iOS での制限**  
  メモリ負荷やクラッシュ対策のため、デフォルトでは解像度「自動」が長辺 720px・抽出上限 120 枚になり、オプティカルフロー補間と HD slow は非表示になっています（WebGPU 対応の iOS / iPadOS では AI補間・RIFE をそのまま利用できます。設定メニューから試験的に全項目を解除することもできます）。
- **外部読み込み**  
  AI補間（RIFE）を選択した場合は、初回のみ ONNX Runtime Web（`cdn.jsdelivr.net`）と RIFE ONNX モデル（`v4.25 lite` 約22MB / `v4.17 lite` 約10MB、`huggingface.co`）を読み込みます（モデルはブラウザにキャッシュされ、2回目以降はオフラインでも利用できます）。オプティカルフロー補間で OpenCV エンジンを選択した場合は `opencv.js`（約10MB）を読み込みます。また、一部のライブラリは外部 CDN から読み込むため、初回読み込み時はネット接続が必要です。

---

## 使用している主な OSS・ライセンス（フレーム補間関連）

- **[Practical-RIFE](https://github.com/hzwer/Practical-RIFE)**（Copyright (c) 2021 hzwer）— MIT License（コード・学習済みモデル）
  - ONNX 変換モデル：[t9749/rife-4.25-lite-onnx](https://huggingface.co/t9749/rife-4.25-lite-onnx)（MIT License）、[archgod94/tellcue-models](https://huggingface.co/archgod94/tellcue-models)（MIT License）
- **[ONNX Runtime Web](https://github.com/microsoft/onnxruntime)**（Copyright (c) Microsoft Corporation）— MIT License
- **[OpenCV.js](https://github.com/opencv/opencv)**（`@techstark/opencv-js`）— Apache-2.0 License

---

## 免責・サポートについて

個人で作成したツールをそのまま公開している**現状渡し**です。  
**Issues はオフにしており、個別サポート・不具合対応・機能要望への対応は行っていません。** 
が、更新もしたいのでもし問題があればこのmailにfeedbackください
→redzone@fanclub.pm
ご自身の環境で動く範囲でご自由にお使いください。

> ※ 実装にあたっては AI の支援を利用しています。
