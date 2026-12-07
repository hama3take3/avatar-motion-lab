# Avatar Motion Lab — Phase 1〜2.7: 骨格可視化・動作改変・周回カメラ・データ記録・実験者/被験者ビュー・自動実験プロトコル

Noitom **Perception Neuron Studio** + **Axis Studio** の IMU モーションキャプチャを、実験用 Windows PC 内だけで（クラウド不使用）ブラウザの Three.js にリアルタイム表示するシステムです。HCI／運動学習の研究用途で、将来的に動作改変・Mixamo アバター表示（Phase 2/3）へ拡張します。

> **現在のステータス**
> - **Phase 1（骨格可視化）**: 実機（Axis Studio BVH-Edit サンプル再生）で確認済み。
> - **Phase 2（リアルタイム動作改変: 体幹前傾）**: 実装・自動テスト済み。**実機では未確認**（下記「Phase 2」の確認手順）。
> - **Phase 2.5（Automatic Orbit Camera）**: 実装・自動テスト済み（ヘッドレス Chromium＋シミュレーション）。**実機・実ディスプレイでは未確認**。
> - **Phase 2.6（データ記録・実験者ビュー／被験者ビュー）**: 実装・自動テスト済み。**実機・拡張ディスプレイ・全画面では未確認**（「Phase 2.6」の確認項目）。
> - **Phase 2.7（自動実験プロトコル）**: 実装・自動テスト済み。**実機では未確認**（「Phase 2.7」の確認項目）。
> - Phase 3（Mixamo FBX アバター）: 未着手。

## 構成

```
Perception Neuron Studio ─▶ Axis Studio ─(UDP/TCP BVH Broadcasting)─▶ Python ブリッジ ─(WebSocket)─▶ ブラウザ(Three.js)
                                                         └ Noitom 公式 MocapApi (Python ラッパー) で受信
```

- **ブリッジ**（`bridge/`, Python）: 公式 MocapApi で Axis Studio のブロードキャストを受信し、最新フレームのみを JSON で WebSocket 配信。
- **Web アプリ**（`src/`, TypeScript + Three.js + Vite）: 受信・パース・骨格計算・描画・UI を分離。描画ループは受信とは独立（受信は最新フレームを保持するだけで、キューに溜めない）。
- 選定理由と調査記録は [docs/RESEARCH.md](docs/RESEARCH.md)、通信仕様は [docs/PROTOCOL.md](docs/PROTOCOL.md)。

## ディレクトリ構成

```
bridge/                 Python ブリッジ
  avatar_bridge/        config / protocol / tracker(接続状態) / sources(実機・シミュレーション) / server
  summary.py            Phase 2.7: 試行終了後の summary.csv（時間重み付き統計）
  recorder.py           Phase 2.6: 記録サービス（CSV 追記・flush/fsync・上書き拒否・異常時の確定）
  tests/                ブリッジのテスト（unittest）
  config.default.json   既定設定（config.local.json で上書き、CLI 引数が最優先）
src/
  protocol/             メッセージ型・検証付きパーサー
  net/                  WebSocket クライアント（自動再接続）
  skeleton/             座標系変換・FK・Root Lock・骨長維持（three 非依存の純粋計算）
  render/               layout（表示モード配置）, SceneView（カメラ/グリッド/視点）, SkeletonView（球+円柱, Instanced）
  experiment/           Phase 2.7: protocol（試行を時間の純粋関数で記述）, runner（状態機械）, session（条件順序・Attempt）, monitor（時間重み平均）
  record/ analysis/     Phase 2.6: CSV 列構成・記録セッション（ブリッジへ逐次送信）・分析指標（解剖学的角度）
  sync/ participant/    Phase 2.6: ウィンドウ間同期（BroadcastChannel）・被験者ビュー（participant.html）
  camera/               Phase 2.5: rig（周回・固定視点の純粋ロジック）, controller（OrbitControls との排他制御）
  motion/               Phase 2: pipeline（入力→改変→出力）, trunk（体幹前傾）, baseline, record（研究用記録構造）, math
  ui/ debug/            状態ラベル、FPS・遅延統計、右パネル（motionPanel）
  main.ts               アプリ組み立て・UI
tests/                  Vitest（パーサー・骨格・統計・ラベル）＋ブリッジ生成のシミュレーションfixture
scripts/                setup.ps1（Windowsセットアップ）, dev.mjs（ブリッジ+Vite同時起動）
docs/                   RESEARCH.md / PROTOCOL.md
vendor/                 （git管理外）Noitom MocapApi をクローンする場所
```

## 実機確認済み（BVH-Edit サンプル再生、Axis Studio + MocapApi）

| 項目 | 結果 |
|---|---|
| 受信 | 実機データ受信中、59関節、約150fps |
| 動作条件 | Axis Studio: Frame Format=Binary / **Displacement オン** / Rotation=YXZ / Coordinate system=OPT / UDP。ブリッジ: `bvh_rotation`=**YXZ**（Axis Studio の Rotation と一致させる） |
| 姿勢・座標系 | 動きは自然、直立。**既定の入力座標系（Y up・右手系・cm・Yaw 0°）のまま左右・向きが正しい** |
| 骨オフセット | ストリームの位置から取得（基準=`first-frame`、骨長ドリフト 0.00 mm）。Displacement オフだと非ルート位置が届かない |
| Root Lock | 正常 |
| 推定身長 | 1.30〜1.60 m で変動（上下方向の extent。動作で変わる） |
| ソフト内部遅延 | ブリッジ→ブラウザ 平均0.6 ms / 最大10 ms、受信→描画 平均4.0 ms / 最大14.3 ms。描画FPS 60（ディスプレイ周期）、受信は約150fps（最新フレームのみ描画） |

> 上記は**ソフトウェア内部**の遅延で、センサー→画面のエンドツーエンド遅延ではありません。

## Windows セットアップ

前提: Windows 10/11、**64bit** Python 3.10+（PATH に追加）、Node.js 20+、Git。

```powershell
git clone https://github.com/hama3take3/avatar-motion-lab.git
cd avatar-motion-lab
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
```

`setup.ps1` は ① `.venv` 作成と `websockets` のインストール ② `npm install` ③ `vendor\MocapApi` に **pnmocap/MocapApi をクローン** を行います。

> **SDK はリポジトリに含めていません。** MocapApi のリポジトリには LICENSE が無く、DLL の再配布可否が確認できないためです。利用者が各自の環境で取得します（Noitom に再配布条件を確認するまでコミットしないでください）。

## Axis Studio 側の設定

SDK 同梱ドキュメント（`demo/demo-py/README.md`）で確認できた範囲の手順です。**Axis Studio のバージョンにより項目名が異なる可能性があります（公開マニュアルには放送設定の記載がなく未確認）。実際の画面と違う場合は教えてください。**

1. Perception Neuron Studio を接続し、Axis Studio でキャリブレーションして、ライブでモーションが表示される状態にする。
2. Axis Studio の **Settings（設定）→ BVH Broadcasting** を開き有効化する。
3. **Destination Address（送信先）** に本ブリッジを動かす PC の IP（同一PCなら `127.0.0.1`）、**ポート** にブリッジの受信ポート（既定 `7012`・UDP）を指定する。Local Address は Axis Studio を動かす PC の IP。
4. データ種別は SDK ドキュメントの記述では「BVH-Capture」（テスト用）を選択。
5. Windows ファイアウォールが `python.exe` の UDP 受信をブロックしている場合は許可する。

**実機の画面（BVH - Edit、Axis Studio）で確認できた項目**（ユーザー提供のスクリーンショットによる）:
Frame Format = Binary（Use old header format オフ）／Sync = GenLock／Skeleton = Mixamo／BVH Format: Rotation = YXZ, **Displacement（既定オフ）**／Coordinate system = OPT／Protocol = UDP／Local Address 127.0.0.1:7001／Destination Address 255.255.255.255:7012。

- **Displacement をオン**にする。オフだと非ルート関節の位置が届かず骨格が潰れる（実機で確認。SDK 資料には明記なし）。
- **BVH回転順序**（アプリ左パネル／`bridge/config`）は Axis Studio の Rotation に合わせる（既定は YXZ に変更済み。実機で YXZ で自然に動作）。
- Coordinate system「OPT」の軸・手系の定義は公式資料では未確認だが、既定の入力座標系設定で実機の向き・左右が正しいことを確認済み。

> ポート 7012 は SDK **サンプル**の既定値で、Axis Studio の公式既定値ではありません。画面上のポート番号に合わせて、アプリ左パネル（または `bridge/config.local.json`）の値を変更してください。

## 起動

```powershell
npm start              # ブリッジ + Web アプリ（実機データ）
npm run start:sim      # シミュレーション（テストデータ。実機不要）
```

`start.bat` / `start-sim.bat` をダブルクリックしても起動できます（ブラウザが自動で開きます）。ブラウザで `http://127.0.0.1:5173/` を開き、左パネルで受信設定を確認してください。個別起動: `npm run bridge`（ブリッジのみ）, `npm run dev`（Web のみ）。

### 接続状態の表示

| 表示 | 意味 |
|---|---|
| 待受中 — データ未受信 | ソケットを開いただけ。UDP には接続確認が無いので「接続済み」とは表示しません。3秒以上続くと原因チェックリストを表示 |
| **実機データ受信中** | Axis Studio からフレームが実際に届いている |
| データ途絶 | 受信実績があるが 1 秒以上届かない |
| N/A — シミュレーション | テストデータ表示中。**実機接続とは表示せず**、画面上部に常時 `SIMULATED DATA` バナーを表示 |

### 操作

- 視点: 左ドラッグ回転 / ホイールでズーム / 右ドラッグ平行移動。正面・背面・左側面・右側面・斜め前方・全身を収める ボタン。
- **Root Lock**: 骨盤の水平移動を固定（高さは維持）。OFF で計測位置を反映。
- 骨の長さを固定: 休止姿勢のオフセットを使い、骨長を一定に保つ（ストリームの値との差は「骨長ドリフト」に表示）。
- 関節クリック／右リストで選択 → 位置・回転（生データ＋変換後）を表示。
- **Presentation モード**（`P` キー）: GUI とデバッグを隠して 3D ビューのみ。`F` でフルスクリーン、`Esc` で解除。

### デバッグ表示（下部）

Axis Studio / WebSocket 状態、受信FPS（ブラウザ到着・ブリッジ/SDK）、描画FPS、最終受信からの経過、受信フレーム数、関節数、SDK姿勢時刻、推定身長、骨オフセット基準・骨長ドリフト、**ソフトウェア内部遅延**（ブリッジ生成→ブラウザ受信、受信→描画）。
遅延はソフト内部で測れる区間のみで、**センサー計測→画面表示のエンドツーエンド遅延ではありません**（ブリッジとブラウザが同一PCで時計を共有している前提。Axis Studio・無線・ディスプレイ側の遅延は含みません）。

## 実機での動作確認手順

1. `npm start` → ブラウザ。WebSocket が「接続済み」、Axis Studio が「待受中」になることを確認。
2. Axis Studio で放送を有効化 → 「**実機データ受信中**」に変わり、受信FPS が Axis Studio の出力レートと一致することを確認。変わらない場合は表示されるチェックリストを確認。
3. **関節数・名前**（右パネル）が想定通りか、`SDK姿勢時刻` が進むかを確認。
4. **単位**: 推定身長が 1.4–2.0 m 付近か。0.01–0.02 付近なら「長さの単位」を `m`、100 以上なら `cm` を確認。
5. **上方向**: 直立しているのに骨格が寝ている → 上方向軸を `Z up` に。
6. **左右（手系）**: 被験者が**右手**を挙げたとき、リストの `RightHand` がハイライト（橙）されたまま、正面ビューで**画面左側**の腕が上がること。逆なら手系を「左手系」に。
7. **向き**: 前進方向が +Z（左側面ビューで被験者が画面左向き）か確認。ずれていれば「正面向き補正」を 90/180/270°。
8. 骨オフセット基準（`bvh-file` / `sdk-default` / `first-frame`）、骨長ドリフト、警告を確認。ストリームに骨オフセットが無い場合は、左パネルで `.bvh` ファイルを読み込む。
9. トレッドミル走行で Root Lock の ON/OFF、描画の滑らかさ、遅延表示を確認。
10. 結果（特に 4–8 で設定した座標系、骨オフセット基準、関節名一覧、実際の Axis Studio の設定画面の項目名・ポート）を共有してください。Phase 2 以降の前提になります。

## Phase 2: リアルタイム動作改変（体幹前傾）

原動作（Motion Input）は上書きせず、そのコピーに改変（Motion Modifier）を適用して Motion Output を作ります。右パネル「動作改変」で操作します。

### 体幹前傾の定義
- 前傾方向は**身体基準**（カメラやワールドではない）。骨盤の左右軸（右股関節→左股関節）と、骨盤→最初の脊椎の向きから前方・上方を定め、その左右軸まわりに回転させる。
- 変更量は骨盤と Neck の間の脊椎関節（例: Spine, Spine1, Spine2）に**等分配**（全身を傾けない）。正＝前傾が増える、負＝後傾。
- 「体幹角」＝最上部脊椎の骨盤に対するピッチ。改変後は入力＋変更量になる（単体テストで厳密確認）。

### モード
- **Fixed Offset**: `出力角 = 入力角 + offset`（offset: −30〜+30°、1°刻み、初期0°、Resetで0）
- **Baseline Reference**: `出力角 = baseline + gain × (入力角 − baseline) + offset`。「基準を取得」で指定秒数の入力角の平均を baseline とする（原動作から計測。offset は混入しない）。baseline 未取得の間は gain は効かない。
- 総変更量は ±90° に制限。

### 表示モード
Original Motion Only / Modified Motion Only / Side-by-Side Comparison / Overlay Comparison。原動作は青系、改変後はピンク系（選択関節は黄）。

### 拡張・研究用
- 新しい改変（肘・肩・腕振り・膝・股関節・左右非対称）は `MotionModifier`（`src/motion/pipeline.ts`）を実装して `MotionPipeline.modifiers` に追加する。
- `src/motion/record.ts` に、フレーム番号・時刻・原/改変の関節位置と回転・全改変パラメータ・条件・baseline を持つ記録構造（`buildFrameRecord`）がある。原/改変は同一 `seq` で対応付く。**実際の保存・ファイル出力は未実装。**

### Phase 2 実機確認手順
1. Phase 1 と同様に起動し受信中にする（BVH-Edit 再生または BVH-Capture）。
2. 右パネルで「体幹角」が表示され、骨格が解決（Spine 系列の名前が出る）されているか確認。
3. 表示を Side-by-Side にし、offset を +15 → 改変側（ピンク）の上体が**前方へ**傾くか、−15 で後方か。向きが逆なら報告。
4. Overlay で下半身・腕が原動作と一致し、体幹だけ変わるか。Original Only でオリジナルが改変の影響を受けないか。
5. Reset で offset=0、改変＝原動作に戻るか。
6. Baseline Reference: 走行（または再生）中に基準取得 → gain を 0 / 0.5 / 1 / 1.5 に。gain=0 で体幹角が baseline 付近に固定、gain=1 で offset のみになるか。
7. 遅延表示（受信→描画）が Phase 1 から悪化していないか、描画FPSを確認。
8. トレッドミル前のディスプレイで Presentation Mode / フルスクリーンでの見え方を確認。

## Phase 2.5: Automatic Orbit Camera

左パネル「Camera Control」。**カメラだけ**を動かし、アバター（身体座標系・動作改変の方向）は回転しません。モーションデータ処理とは独立（`src/camera/`、描画ループ内で `requestAnimationFrame` の時刻差 dt から更新）。

| モード | 内容 |
|---|---|
| **Auto Orbit**（既定） | 一定角速度で周回。Orbit Speed 1〜60 °/s（1刻み、既定 12 °/s＝30秒/周）、時計回り／反時計回り、Pause／Resume（停止した角度から再開）。現在の角速度と一周の所要時間を表示。速度変更は角度を保ったまま角速度のみ変更。dt 方式でフレームレート非依存（タブ非表示後の巨大 dt は 0.25 s に制限）。 |
| **Fixed View** | プリセット 8 方向（Front 0° / Front Right 45° / Right 90° / Back Right 135° / Back 180° / Back Left 225° / Left 270° / Front Left 315°）は**最短経路で滑らかに**移動。View Angle スライダー（0〜360°）で任意角度（ドラッグ中は即時追従）。 |
| **Manual** | 従来どおり OrbitControls（左ドラッグ回転・ホイール拡縮・右ドラッグ平行移動）。 |

- 方位角の定義: 0°＝被験者の正面（+Z 側）、90°＝被験者の**右**側、180°＝背面、270°＝被験者の左側。角度が増える向き＝上から見て時計回り。
- 共通設定（Auto / Fixed）: Camera Distance、Camera Elevation（仰角）、Look-at Height、Reset Camera（距離・仰角・注視高さ・中心を既定に戻す。現在の角度・速度・方向は維持）。Manual では Reset Camera は距離・仰角・注視高さを既定に戻し、現在の方位角は維持。
- 周回中心・注視点は**固定**（床面の原点、高さは全身の中央）。計測した骨盤・上体の動きには追従せず、フレーム毎に再計算もしない。Root Lock OFF で骨盤が水平移動する場合、アバターは固定カメラ中心に対して動く（Root Lock ON なら中心に留まる）。既定の距離・注視高さは、初回フレーム／表示モード・座標系変更時の身長と配置（Side-by-Side は幅を加味）から 1 回だけ算出。
- モード切替で視点は飛ばない（Manual→Auto/Fixed は OrbitControls の現在位置・注視点から方位・距離・仰角を引き継ぐ。OrbitControls は Auto/Fixed 中は無効化し、同時に両方がカメラを動かすことはない）。
- 既存の視点ボタン（正面/背面/左側面/右側面/斜め前方）: Manual では従来どおり。Auto/Fixed では Fixed View の該当方位へ移動。「全身を収める」は Auto/Fixed では Reset Camera 相当。
- **キー O**: 周回の一時停止/再開（Presentation Mode でもパネル非表示のまま操作可）。Presentation Mode・フルスクリーン中も周回は継続。
- Phase 3 の FBX アバターでも同じ `CameraRig` / `CameraController` を使える（カメラは被写体の種類に依存しない）。
- 変更した既存挙動: Manual の OrbitControls に範囲制限を追加（距離 0.5〜10 m、仰角 −10〜+80°）。Auto/Fixed と相互に引き継ぐため。
- 設定の保存: モード・速度・方向（一時停止状態と距離などは保存しない）。

### Phase 2.5 実機確認手順
1. 起動直後（データ受信前でも）カメラが周回し、受信後もアバターを中心に周回すること。360° の境目で途切れないこと。
2. Orbit Speed を動かして速度が即時に変わり、視点が飛ばないこと。方向切替、Pause/Resume（O キー）。
3. Fixed View のプリセット各方向（特に 315°→45° が 0° 経由の最短経路で動くこと）と View Angle スライダー。
4. 走行（または再生）中、周回しても動作改変（体幹前傾）の向きが身体基準のまま変わらないこと。Side-by-Side / Overlay で両スケルトンが画面内に収まること。
5. Manual でマウス操作できること、Manual⇄Auto 切替で視点が飛ばないこと。
6. Presentation Mode（P）とフルスクリーン（F）中の周回。トレッドミル前ディスプレイでの見え方（距離・仰角・注視高さを調整）。

## Phase 2.6: データ記録・実験者ビュー／被験者ビュー

> **状態: 実装・自動テスト済み（シミュレーションデータ＋ヘッドレス Chromium）。実機（Axis Studio ライブ計測・拡張ディスプレイ・全画面）では未確認。** 確認項目は後述「Phase 2.6 実機確認」。

### 構成（接続・動作改変・記録は実験者ウィンドウに一元化）

```
Perception Neuron Studio → Axis Studio → [Python ブリッジ] ──WebSocket──┐
                                              ▲ rec_* (CSV テキストを書込み)│
                                              │                            ▼
                                  ┌── 実験者ウィンドウ (index.html) = ハブ ──────────────┐
                                  │  Motion Input → Motion Modification → Motion Output  │
                                  │  ├─ 記録（original / modified / events / presentation）│
                                  │  ├─ 実験者ビュー（比較表示・プレビュー・全操作）        │
                                  │  └─ BroadcastChannel ──→ 被験者ウィンドウ (participant.html)
                                  └──────────────────────────────────────────────────────┘
```

- Axis Studio／ブリッジへの接続と動作改変は**実験者ウィンドウだけ**が行います。被験者ウィンドウは受け取った状態を描画するだけです（独立して接続・改変しません）。
- **フレームごとの処理（改変・記録・被験者への配信）は WebSocket 受信イベントで行い、`requestAnimationFrame` に依存しません。** ウィンドウが非アクティブ／描画が間引かれても、改変と記録は受信データごとに継続します（描画のみ停止）。
- ファイルの書き込みは**ローカルのブリッジ（Python）**が行います（ブラウザの一時領域ではありません）。ブラウザは CSV 行を整形し、約 100 ms ごとにまとめてブリッジへ送ります（`rec_data`）。ブリッジの専用スレッドが追記し、0.5 秒ごとに flush、2 秒ごとに fsync します。**全データをメモリに溜めて最後に保存する方式ではありません。**

### 操作方法

1. `start.bat`（または `start-sim.bat`）で起動し、通常どおり受信を開始します。
2. 右パネル **Participant View Control** → **Open Participant View**（別ウィンドウ）。拡張ディスプレイへ直接開く場合は「拡張ディスプレイに開く」（ブラウザの許可が必要）。**自動移動／自動全画面ができない場合の確実な手順**: 被験者ウィンドウをマウスで拡張ディスプレイへドラッグし、そのウィンドウ内で **F キー**（またはダブルクリック）で全画面、解除は Esc。ブラウザ標準の **F11** も使えます。ポップアップがブロックされたら許可して再度押してください。
3. 被験者ビューの内容は **Original / Modified / Blank Screen** から選択（実験者側の比較表示とは独立）。初期は Modified のみ。背景色・関節色・骨色・関節の太さ・骨の太さ・カーソル非表示・「全身が収まる距離を下限にする」を設定できます。**Blank Screen でも受信・改変・記録は継続します。** ビューポート下部のクイックバーにも REC／Start・Stop／マーカー／Blank Screen があります。
4. **Participant Camera Control**: Phase 2.5 のカメラ操作（Auto Orbit／Fixed View、速度、方向、Pause、View Angle、距離、仰角、注視高さ）を被験者カメラに対して行います。**Experimenter Camera Control**（左パネル、Manual を含む）は実験者側の確認用で、被験者ビューには影響しません。実験者画面の「プレビュー」は被験者ウィンドウと同じ描画コードです。
5. **Recording Control**: Participant ID（匿名ID。氏名は使わない）、Session ID、Trial ID、Condition、Notes、保存先フォルダ（空欄＝プロジェクトの `recordings/`）を入力して **Start Recording**。記録中は赤い **● REC**、経過時間、記録フレーム数、記録 FPS、欠損フレーム数、保存先、書き込み状態が表示されます。**Stop Recording** でフラッシュして閉じます。**Open Recording Folder** で保存先を開きます。
6. **Event Marker Control**: Baseline Start/End、Modification Start、Ramp Start/End、Hold Start/End、Recovery Start/End、Participant Noticed Modification、Trial End、Custom Marker（任意テキスト）。

誤操作対策: 記録中は Start が無効で二重開始できません。記録フォルダ（`Trial名_日時`）が既に存在する場合や、ファイルが既にある場合は**上書きせず**エラーにします（排他的作成）。空き容量 50 MB 未満では開始を拒否し、500 MB 未満になると警告します。記録中にページを閉じようとすると確認が出ます。

### 保存先とファイル構成

```
recordings/                        （.gitignore 済み。Git にアップロードされません）
  P001/
    Session01/
      Trial01_20261207_103015/     （Trial ID + ローカル時刻 yyyymmdd_HHMMSS）
        original_motion.csv        実測の身体動作
        modified_motion.csv        動作改変後
        events.csv                 操作・条件変更・マーカー
        presentation_frames.csv    被験者ビューが描画したフレーム
        metadata.json              実験情報・設定・結果
```

ID に使える文字は英数字と `._-`（それ以外は `_` に置換。パス区切り等は使えません）。`metadata.json` は記録開始時に `"completed": false` で作られ、停止時に原子的に書き換えられます。**ブラウザの終了・ブリッジとの切断・ブリッジの停止でも**、ブリッジが残りのバッファを書き出してファイルを閉じ、`"completed": false`、`"status": "interrupted"`、`"end_reason"` を記録します（電源断などの強制終了では最大約 1 秒分が失われ得ます）。書き込みエラー（ディスク満杯など）は検出して画面に赤く通知し、`events.csv` に `write_error`、`metadata.json` に `write_error`／`dropped_rows` を残します。

`metadata.json` の主な項目: `participant_id` / `session_id` / `trial_id` / `condition` / `notes` / `recording_start_utc` / `recording_end_utc` / `duration_s` / `frames_recorded` / `frames_missed` / `duplicate_frames_skipped` / `skeleton`（関節名・親・骨オフセット基準）/ `coordinate_system` / `modification_at_start` / `camera_at_start` / `participant_view_at_start` / `root_lock` / `bone_length_lock` / `bridge`（設定・版）/ `app_version` / `git_commit` / `data_source`・`simulated`（**シミュレーションデータの記録は `simulated: true` で判別できます**）/ `completed`・`status`・`end_reason` / `rows_written` / `write_error`。サンプルは `docs/sample/`（シミュレーションデータ）にあります。

### CSV の仕様（Wide format、1 行 = 1 モーションフレーム）

文字コードは UTF-8（BOM なし）、区切りはカンマ、小数点は `.`、改行は `\n`。位置は **m**、角度は **度**。空欄は「計算できない／取得できない」を表します（`NaN` という文字列は書きません）。Python/R ではそのまま読み込めます（`pandas.read_csv("original_motion.csv")`）。Excel で日本語（Notes・マーカー文）を含むファイルを開くときは「データ → テキストまたは CSV から」で UTF-8 を指定してください。

**列構成**（`original_motion.csv` と `modified_motion.csv` は末尾の改変ブロックを除き同一）:

| ブロック | 列 |
|---|---|
| 基本 | `frame_id`, `timestamp_utc`, `elapsed_ms`, `source_frame_id`, `source_timestamp`, `received_utc`, `frames_missed_before` |
| 関節ごと（受信した全関節、順序はブリッジの骨格順） | `<joint>_position_x/y/z`、`<joint>_local_quaternion_x/y/z/w`、`<joint>_world_quaternion_x/y/z/w` |
| 分析指標（15） | `trunk_forward_lean_deg`, `trunk_lean_rel_pelvis_deg`, `pelvis_forward_tilt_deg`, `left/right_elbow_flexion_deg`, `left/right_shoulder_flexion_deg`, `left/right_shoulder_abduction_deg`, `left/right_hip_flexion_deg`, `left/right_hip_abduction_deg`, `left/right_knee_flexion_deg` |
| 提示状態（12） | `pv_connected`, `pv_content`, `pv_skeleton_visible`, `root_lock`, `pv_camera_mode`, `pv_camera_azimuth_deg`, `pv_camera_elevation_deg`, `pv_camera_distance_m`, `pv_lookat_height_m`, `pv_orbit_speed_dps`, `pv_orbit_direction`, `pv_orbit_paused` |
| 改変（**modified のみ**） | `mod_enabled`, `mod_mode`, `mod_gain`, `mod_baseline_deg`, `mod_trunk_target_offset_deg`, `mod_trunk_target_delta_deg`, `mod_trunk_applied_delta_deg`, `mod_clamped`, `mod_phase`, `mod_ok`, 続けて関節ごとの `<joint>_mod_delta_deg` |

関節名は既存の骨格名を snake_case にしたものです（`Hips`→`hips`、`RightUpLeg`→`right_up_leg`、`Spine1`→`spine1`、`mixamorig:` 接頭辞は除去、衝突時は `_2` を付与）。59 関節なら original は 697 列、modified は 766 列（21 関節のシミュレーションは 279／310 列。Phase 2.7 で実験列 14 を追加、下記）。

- `frame_id` = ブリッジが付ける通し番号（`seq`）。**original と modified、記録・両ビューで共通のキー**です。両ファイルは同じ行順・同じ `frame_id`・同じ `timestamp_utc` を持ちます。
- `timestamp_utc` = ブリッジがフレームを作った時刻（UTC、ISO 8601、ミリ秒）。`received_utc` = ブラウザが受信した時刻。`elapsed_ms` = `timestamp_utc` − 記録開始時刻（ブリッジとブラウザが同一 PC の時計を共有している前提。別 PC だと負値になり得ます）。
- `source_frame_id` / `source_timestamp`: MocapApi は Axis Studio 側のフレーム番号を提供しないため `source_frame_id` は**常に空欄**です。`source_timestamp` は SDK の姿勢時刻（`HH:MM:SS.mmm`、送信側の時刻で UTC ではない）が取得できたときのみ入ります（BVH 受信では取得できないことが多く、その場合は空欄）。
- `frames_missed_before` = このフレームの直前に欠けた `frame_id` の数（ブリッジ→ブラウザ間で最新フレーム優先により間引かれた分）。同じ `frame_id` の重複は記録せず数だけ数えます。`frame_id` が巻き戻った場合（ブリッジ再起動等）は `events.csv` に `frame_id_reset` を残します。**SDK／Axis Studio より上流（センサー→Axis Studio→ブリッジ）での欠損はこのシステムからは見えません。**
- **座標系**（`*_position_*`、`*_world_quaternion_*`、分析指標）: **シーン座標系**＝右手系、**+Y が上**、単位 m。入力座標系設定（上方向軸・手系・単位）で変換した後、設定された**正面向き補正（Yaw）と Z-up→Y-up 補正を適用**した、画面に表示されるのと同じ座標系です（被験者が +Z を向く設定にしたとき +Z が前方、被験者の左が +X）。**`*_local_quaternion_*` は親関節に対するローカル回転**で、座標系補正ではなく手系変換のみを適用した値（x,y,z,w、単位クォータニオン）です。位置は FK で求めたワールド位置（ルートはストリームの位置、他は骨長固定時は休止姿勢オフセット）で、Root Lock が有効なら水平移動は固定されています。
- 位置は小数 6 桁、クォータニオンは 7 桁、角度は 4 桁（`*_mod_delta_deg` は 5 桁）。

**サンプル**（`docs/sample/`、シミュレーションデータ・体幹オフセット +10°適用中、一部の列のみ抜粋）:

| file | frame_id | timestamp_utc | elapsed_ms | hips_position_y | spine_local_quaternion_x | neck_position_z | trunk_forward_lean_deg | trunk_lean_rel_pelvis_deg | left_knee_flexion_deg |
|---|---|---|---|---|---|---|---|---|---|
| original | 4050 | 2026-12-06T21:55:37.912Z | 2513.738 | 0.950049 | 0.0599640 | 0.179126 | 6.8755 | 6.8755 | 20.0141 |
| original | 4051 | 2026-12-06T21:55:37.928Z | 2530.387 | 0.957263 | 0.0599640 | 0.175354 | 6.8755 | 6.8755 | 14.2278 |
| modified | 4050 | 2026-12-06T21:55:37.912Z | 2513.738 | 0.950049 | 0.0889710 | 0.223644 | 16.8755 | 16.8755 | 20.0141 |
| modified | 4051 | 2026-12-06T21:55:37.928Z | 2530.387 | 0.957263 | 0.0889710 | 0.219873 | 16.8755 | 16.8755 | 14.2278 |

`modified_motion.csv` の改変ブロック（同サンプル）: `mod_enabled=1`, `mod_mode=fixed`, `mod_gain=1.000`, `mod_baseline_deg=`(空), `mod_trunk_target_offset_deg=10.000`, `mod_trunk_applied_delta_deg=10.0000`, `mod_phase=static`, `spine_mod_delta_deg=3.33339`（脊椎 3 関節に等分配）。

### 動作改変パラメータの記録（`modified_motion.csv`）

GUI の設定値ではなく**そのフレームに実際に適用された量**を記録します。
- `mod_enabled`: Modification Enabled スイッチ（OFF のとき改変後＝原動作、`applied`＝0）。`mod_mode`: `fixed`／`baseline`。`mod_gain`、`mod_baseline_deg`（未取得なら空欄）。
- `mod_trunk_target_offset_deg`: GUI のオフセット。`mod_trunk_target_delta_deg`: 式から求めた目標変更量（`baseline` では `(gain−1)(入力角−baseline)+offset`）。`mod_trunk_applied_delta_deg`: 安全上限（±90°）適用後に**実際に加えた量**。`mod_clamped`: 上限で減らしたか。`mod_ok`: 骨格から体幹リグを解決できたか。
- `<joint>_mod_delta_deg`: 関節ごとの「改変後ローカル回転 − 原ローカル回転」の回転角（度）。体幹前傾では Spine 系の各関節に等分配された角度が入り、他は 0。
- `mod_phase`: 現状は常に `static`。**将来の Ramp／Hold／Recovery** では、フレームごとに `mod_phase`（`ramp`/`hold`/`recovery`）、`mod_trunk_target_delta_deg`（目標）と `mod_trunk_applied_delta_deg`（実適用）が時系列で変化し、そのまま記録できる構造です（自動進行は今回未実装）。追加する改変（肘・膝など）は `MotionModifier` を実装し、`mod_*` 列に追加します。

### 分析用指標の定義（すべてシーン座標系・度・解剖学的定義に基づく。Euler 角は使用しない）

前提: 全ローカル回転が単位クォータニオンのとき（休止姿勢＝Mixamo の T ポーズ）、各セグメントの座標軸は骨盤と一致するとみなします。骨盤座標系は既存の体幹リグ（`resolveTrunkRig`）と同じで、**左軸**＝右股関節→左股関節、**上軸**＝骨盤→最初の脊椎（左軸に直交化）、**前軸**＝左×上。セグメント s の軸はそのワールド姿勢で回して得ます（`axis_world = q_world(s) · axis_pelvis`）。矢状面への射影に使う「向き」は骨盤の左軸を水平面へ射影して求めるため、**被験者が向いている方向に依存しません**（ヨー回転しても値は変わりません）。

| 列 | 定義 | 正負 |
|---|---|---|
| `trunk_forward_lean_deg` | **上体の前傾（重力鉛直基準）**: 最上部の脊椎関節（Spine2 など）の上軸を矢状面（骨盤の向き）に射影し、鉛直上方向からの角度 `atan2(v·前, v·上)`。 | 前傾 +、後傾 − |
| `trunk_lean_rel_pelvis_deg` | **体幹前傾（骨盤基準）**: 骨盤に対する最上部脊椎の矢状面ピッチ（ローカル回転のみから計算）。**動作改変スライダーが操作する角度そのもの**です。 | 前傾 +、後傾 − |
| `pelvis_forward_tilt_deg` | **骨盤の前傾**: 骨盤（ルート）の上軸の、鉛直からの矢状面角。マーカーが無いため ASIS/PSIS による臨床的骨盤傾斜ではなく、骨盤セグメント（ルート→最初の脊椎方向）の傾斜です。 | 前傾（前方傾斜）+ |
| `left/right_elbow_flexion_deg` | 肘屈曲 = 180° − 肘での内角（肩→肘 と 手首→肘 のなす角）。位置（上腕・前腕・手の関節）から計算。 | 完全伸展 0、屈曲 + |
| `left/right_knee_flexion_deg` | 膝屈曲 = 180° − 膝での内角（股関節→膝 と 足首→膝）。 | 伸展 0、屈曲 + |
| `left/right_shoulder_flexion_deg` | 肩関節の屈曲/伸展: 上腕方向（肩→肘）を**上部体幹座標系**（最上部脊椎の左・上・前軸）で表し、矢状面での挙上角 `atan2(前成分, −上成分)`。腕を下げた姿勢が 0。 | 前方挙上（屈曲）+、後方（伸展）− |
| `left/right_shoulder_abduction_deg` | 肩関節の外転: 同座標系で前額面での挙上角 `atan2(±左成分, −上成分)`（左腕は左成分、右腕は符号反転）。 | 体幹から離れる方向 +（T ポーズは約 90°） |
| `left/right_hip_flexion_deg` | 股関節の屈曲/伸展: 大腿方向（股関節→膝）を**骨盤座標系**で表した矢状面角 `atan2(前, −上)`。 | 大腿が前方 +（屈曲）、後方 −（伸展） |
| `left/right_hip_abduction_deg` | 股関節の外転: 同座標系の前額面角（左右で符号を揃える）。 | 外側へ開く +、内転 − |

- **上体の前傾と動作改変の対応**: 改変は骨盤の左軸まわりに、骨盤と Neck の間の脊椎関節へ変更量 Δ を等分配します。`trunk_lean_rel_pelvis_deg` は改変で**ちょうど Δ だけ**変わります（modified − original = `mod_trunk_applied_delta_deg`、全フレームで確認済み）。`trunk_forward_lean_deg`（鉛直基準）は、骨盤が直立で体幹に側方傾斜がない姿勢では同じく Δ だけ変わり、骨盤が傾いている／側方傾斜があるときは近似的に変わります。一般に `trunk_forward_lean ≈ pelvis_forward_tilt + trunk_lean_rel_pelvis`（矢状面内の運動では厳密）。
- **定義上の注意**: 肩・股関節の屈曲/外転は「方向ベクトルの平面射影」による定義で、投影した成分が小さい姿勢（腕が真横の T ポーズでは肩屈曲、真下付近の外転など）は**角度が不定のため空欄**にします（成分長 < 0.1）。肩・股関節の**回旋**は記録していません（骨の長軸まわりの回転は位置から決まらず、Euler 角を避けるため）。腕・脚の関節名（`LeftArm`/`LeftForeArm`/`LeftHand`、`LeftUpLeg`/`LeftLeg`/`LeftFoot` 等）が見つからない骨格では該当列が空欄になります。各指標は単体テスト（既知角度、ヨー不変性、改変との整合）で検証しています。

### `events.csv`

列: `event_id, timestamp_utc, elapsed_ms, frame_id, source, event_type, label, value, details_json`。`frame_id` はそのとき**処理済みの最新モーションフレーム**（最初のフレーム前は空欄）、`elapsed_ms` は記録開始からの経過時間。`source`: `user`（マーカー）／`auto`（自動記録）／`system`。`details_json` は JSON 文字列（CSV 引用済み）。

- マーカー: `marker`（label=プリセット名）、`custom_marker`（value=入力テキスト）。
- 自動: `modification_enabled`／`modification_disabled`、`modification_param_changed`（offset・gain。スライダーは**操作が止まって 250 ms 後**に記録。正確な時間変化は `mod_*` 列で確認）、`modification_mode_changed`、`baseline_capture_started`／`baseline_captured`／`baseline_cleared`、`camera_mode_changed`（`details.camera` = `experimenter`／`participant`）、`participant_camera_changed`（速度・方向・Pause・プリセット・距離・仰角・注視高さ・View Angle・Reset）、`participant_content_changed`（Original／Modified／Blank）、`participant_style_changed`、`participant_view_connected`／`participant_view_disconnected`、`axis_state_changed`（Axis Studio の受信状態）、`bridge_connected`、`root_lock_changed`、`experimenter_display_mode_changed`、`recording_start`（開始時の設定を details に）／`recording_stop`。
- 記録システム: `frames_missed`（欠損フレーム数）、`frame_id_reset`、`write_error`、`hierarchy_changed`／`skeleton_changed`（記録中に骨格が変わった場合。CSV の列が合わなくなるため、一致するまでモーション行は書きません）。

### `presentation_frames.csv`（被験者ビューが実際に描画したフレーム）

被験者ウィンドウの**描画 1 回 = 1 行**（約 60 行/秒）。列: `render_index, render_time_utc, elapsed_ms, displayed_frame_id, new_frame, frame_age_ms, render_interval_ms, content, skeleton_visible, camera_mode, camera_azimuth_deg, camera_elevation_deg, camera_distance_m, lookat_height_m, viewport_width_px, viewport_height_px, fullscreen`。

- **モーションフレーム（`original/modified_motion.csv`）と描画フレームは別物です。** モーションは受信ごと（最大約 150 Hz）に記録し、描画は被験者ウィンドウの描画周期（60 Hz 程度）で最新のフレームを表示するため、**描画されなかったモーションフレームがあります**。`displayed_frame_id` で「どのモーションフレームがいつ描画されたか」を後から対応付けられます（`new_frame=1` はそのフレームが初めて描画された行）。
- **`render_time_utc` はブラウザが描画を発行した時刻で、物理ディスプレイに実際に表示された時刻（ディスプレイ遅延・垂直同期・ブラウザの合成遅延）を保証しません。** 実際の表示遅延は別途測定が必要です。
- `camera_*` は被験者ウィンドウが描画に使った**実際の**カメラ角、`camera_distance_m` は「全身が収まる距離を下限にする」適用後の実距離です（`*_motion.csv` の `pv_camera_*` はハブ側のカメラモデルの値で、距離は設定値）。被験者ウィンドウが開いていない間は行がありません。
- 記録開始より前に描画された行は書きません。ただし最初の数行は、記録開始の直前に処理された（まだ記録されていない）フレームの ID を表示している場合があります。

### ウィンドウ間の同期方式

- 通信は **BroadcastChannel**（同一ブラウザ・同一オリジンの 2 ウィンドウ間）。サーバー経由ではないため遅延は小さく、既存の WebSocket（ブリッジ）構成も変わりません。
- ハブ→被験者: `state`（表示内容・色・太さ・座標系設定・骨格定義・全身サイズ・オプション）、`camera`（カメラの完全なスナップショット）、`pose`（**最新のポーズのみ**。受信側は上書きし、キューに溜めません）。被験者→ハブ: `hello`（起動時に最新状態を要求）、`hb`（0.5 秒ごとの生存確認：FPS・サイズ・全画面・表示フレームID）、`renders`（描画記録）、`bye`。
- **共通フレームID**: 被験者ビューへ送る `pose` は同じ `frame_id`（`seq`）を持ち、描画記録がその ID を返します。
- **カメラ周回の同期**: 周回は「絶対時刻（epoch ms）で進む決定的な状態」として扱います。設定変更のたびにハブが完全なスナップショットを送り、被験者側はそれを復元して**絶対時刻まで進めます**（フレームレートに依存しない）。2 秒ごとにも再同期するため角度はずれません。実験者画面のプレビューはハブのカメラ状態をそのまま使います。
- **被験者ビュー起動時**: `hello` に対して状態・カメラ・最新ポーズが送られ、設定が復元されます（閉じて開き直しても同じ見た目）。ハブをリロードしても、被験者ウィンドウのハートビートを検知して状態を再送します。
- **切断検知**: 被験者ウィンドウを閉じると `bye` で即時、異常なら 3.5 秒間ハートビートが無い場合に「切断」とし、画面表示と `participant_view_disconnected` イベントで通知します。**切断中も記録・改変は継続**します。

### 動作確認（自動テスト）

`npm run check`（型チェック＋Vitest＋ビルド）と `npm run test:bridge`。Phase 2.6 で追加: 分析指標 9 件（既知角度・ヨー不変性・改変との整合ほか）、CSV 形式・記録セッション 22 件（列構成、original/modified の対応、改変の反映、欠損/重複/巻戻り検出、バッチ送信でメモリが増えないこと、イベント時刻、書き込みエラー通知ほか）、カメラ同期 5 件、記録サービス（Python）11 件（フォルダ構成、上書き拒否、パス逸脱防止、定期 flush、書き込みエラー、ディスク満杯、接続断時の確定処理、WebSocket 経由）。さらにシミュレーションブリッジ＋ヘッドレス Chromium（2 ウィンドウ）で実施した確認は下記の通りです（実機ではありません）。

- 別ウィンドウで被験者ビューを起動／被験者ビューに GUI 要素なし（ヒント文のみ、全画面または 8 秒で消える）／改変・Original・Modified・Blank の反映／被験者カメラを実験者から操作（実験者側カメラ操作は被験者に影響なし）／ウィンドウを閉じて開き直すと設定とカメラ角を復元／被験者ウィンドウ上のマウス操作でカメラが動かない／アスペクト比が変わっても歪まず、縦長ウィンドウでは距離が自動で広がって全身が収まる。
- 記録: `original`/`modified`/`events`/`presentation_frames`/`metadata.json` の生成、両 CSV の `frame_id`・`timestamp_utc` が完全一致、改変あり/なし/OFF の時系列が `mod_*` に反映、記録中のパラメータ変更・マーカー・Blank 切替・被験者ウィンドウの切断/再接続がイベントに記録、改変後−原動作の体幹角差＝適用量（全フレーム一致）。
- ストレス（シミュレーション 240 fps、被験者ウィンドウ表示、40 秒）: 記録 240 FPS、描画 60 FPS のまま低下なし、ヒープは 16〜29 MB で増加せず、受信側で欠けた 5 フレームを `frames_missed_before` とイベントで検出、`rows_written` が行数と一致。
- 同期精度: 記録中のハブのカメラ角（`pv_camera_azimuth_deg`）と、被験者ウィンドウが実際に描画した角度（`presentation_frames.csv`）を時刻補正して比較し、644 サンプルで最大 0.03°の差。
- 描画ループ（`requestAnimationFrame`）を停止させたハブでも記録フレーム数が増え続けることを確認（ウィンドウが非アクティブになった状況の模擬）。

### Phase 2.6 実機確認（お願いしたい項目）

1. Axis Studio（BVH-Edit 再生／BVH-Capture）で Start Recording → 数分走行 → Stop。CSV を Python/Excel で開き、関節数・列数、`frame_id` の連続性、`frames_missed_before`、`timestamp_utc` を確認（受信 FPS が約 150 のとき、記録 FPS も同程度か）。
2. 体幹オフセットを変えたとき、`trunk_forward_lean_deg`／`trunk_lean_rel_pelvis_deg` の original と modified の差が `mod_trunk_applied_delta_deg` と一致するか。肘・膝・股関節・肩の角度が実際の動作の向き・大きさ・符号と合うか（特に **左右の取り違え、屈曲の符号、T ポーズ以外の休止姿勢**でも前提が成り立つか）。
3. 実験用 PC＋大型モニター（拡張ディスプレイ）で被験者ウィンドウを開き、ドラッグ移動、F／ダブルクリックでの**全画面**、アスペクト比の違うモニターで全身が収まること、カーソルが隠れること、Presentation Mode との併用。「拡張ディスプレイに開く」が動作するか（ブラウザ許可が必要）。
4. 実験者ウィンドウを別のウィンドウの背後／別デスクトップにした状態（フォーカスが被験者ウィンドウにある状態）で、記録フレーム数・改変・被験者表示が止まらないか。数十分〜1 時間の記録でメモリ・CPU・ディスク書き込みが安定か。
5. 記録フォルダの場所（実験用 PC の空き容量）。ディスク使用量の目安（下記）。

### 既知の問題・制約（Phase 2.6）

- **実機未確認**（上記）。ヘッドレス Chromium では全画面 API が許可されないため、全画面表示は実機のブラウザで要確認です。
- **ディスク使用量が大きい**: 約 6〜7 KB/フレーム/ファイル（59 関節）。150 fps で original＋modified 合計 **約 2 MB/秒（約 7 GB/時間）**。十分な空き容量を確保してください（50 MB 未満で開始拒否、500 MB 未満で警告）。
- ブリッジ（Python）への WebSocket が切れると、ブリッジは記録を「中断（interrupted）」として閉じます。**自動再接続後も記録は再開されません**（新しい記録を開始してください）。切断までのデータは保存されます。
- ブラウザ・ブリッジが別 PC の場合、`elapsed_ms` や遅延表示は時計差の影響を受けます。被験者ウィンドウは実験者ウィンドウと**同じブラウザ（同一プロファイル）**で開く必要があります（BroadcastChannel の制約）。被験者ウィンドウは 1 つを想定（複数開くと状態表示は最新の応答に従います）。
- `source_frame_id` は MocapApi から取得できないため空欄。SDK 姿勢時刻（`source_timestamp`）も受信方式によっては空欄です。
- 欠損検出はブリッジ→ブラウザ間のみ（上流の欠損は見えません）。ブリッジは最新フレーム優先のため、ブラウザが追い付けないと意図的に間引きます。
- スライダー操作のイベントは操作が止まってから記録されます（時間変化は各フレームの `mod_*` 列が正確）。実験者ウィンドウのタイマー（イベントのデバウンスなど）は、ウィンドウが背景に回ると最大 1 秒程度遅れる場合があります（フレームごとの処理は影響を受けません）。
- 肩・股関節の回旋角は記録していません。肩・股関節の屈曲/外転は上記の射影定義で、姿勢によって不定（空欄）になります。
- 記録の自動進行（Ramp／Hold／Recovery）は未実装（`mod_phase` 列と時系列で記録できる構造のみ）。
- 記録中は Experimenter 側の Original/Modified 比較表示や Presentation Mode を操作してもよいですが、被験者ビューの描画に影響しません。ブラウザの更新／閉じる操作は確認ダイアログが出ます。

## Phase 2.7: 自動実験プロトコル（Automated Experiment Mode）

> **状態: 実装・自動テスト済み（シミュレーションデータ＋ヘッドレス Chromium）。実機（Axis Studio ライブ計測・トレッドミル・拡張ディスプレイ）では未確認**（確認項目は本節末尾）。Phase 3（Mixamo FBX）は未着手。

実験者が参加者情報と条件を設定して **Start Trial** を押すだけで、記録開始 → 視覚刺激の提示 → 動作改変 → フェーズ切替 → 記録終了までが自動進行します。既存の動作改変アルゴリズム（Phase 2）は変更せず、そのパラメータ（offset / 有効無効）を**時間で制御**します。右パネル最上部の **Experiment Protocol** で操作します。

### 試行の構成（全条件で同一）

| Phase | 既定 | 経過時間 | アバター（被験者ビュー） | 動作改変 |
|---|---:|---|---|---|
| Pre-baseline | 30 s | 0〜30 | **非表示（Blank）** | なし（完全に無効） |
| Baseline | 60 s | 30〜90 | 表示（Modified 経路・改変 0°） | なし（0°・無効） |
| Ramp | 30 s | 90〜120 | 表示 | 0° → 目標値へ**線形** |
| Hold | 60 s | 120〜180 | 表示 | 目標値を維持 |
| Aftereffect | 60 s | 180〜240 | **非表示（Blank）** | なし（0°・無効） |

合計 240 s（各フェーズ時間から自動計算して表示）。条件（目標オフセットは試行前に変更可、`±30°` 以内）:

| Condition ID | Name | Target Offset |
|---|---|---:|
| Control | No Modification | 0° |
| Forward | Forward Lean | **+10°**（前傾を増やす） |
| Backward | Backward Lean | **−10°**（前傾を減らす） |

- **Ramp**: `progress = clamp(phaseElapsed / rampDuration, 0, 1)`, `currentOffset = targetOffset × progress`（Forward +10° の 5 s 刻み: 0 / 1.67 / 3.33 / 5.00 / 6.67 / 8.33 / 10.00°。単体テストで確認）。Control は Ramp 中も 0°。offset は**モーションフレームごと**に、その時点の試行経過時間から算出し、**小数のまま**改変処理へ渡します（スライダーの刻み 1° に丸めません。手動スライダーの経路は従来どおり丸め）。
- **Aftereffect（既定）**: Hold 終了と**同時に**アバターを非表示にし、改変量を 0° に戻して改変を無効化します。**改変なしアバターの再提示ではありません**（0° 条件でも同じタイミングで非表示）。表示状態と改変解除は**1 つの状態更新**として適用され（下記）、改変を解除したアバターが一瞬でも映ることはありません。背景色などは Pre-baseline と Aftereffect で同一（スケルトンのみ非表示）。
- **Recovery モード（Unmodified Self-Avatar、セッション開始前に選択）**: Hold 終了時に改変を即座に 0° に戻し、改変なしアバターを**表示し続けます**。フェーズ名は Recovery、イベントは `RECOVERY_START/END`（`AVATAR_HIDE` は出しません）。時間設定は両モード共通。選択は GUI・CSV（`post_hold_mode`）・イベント・`metadata.json` に記録され、同一セッション内では変更できません。
- **Trial 終了**: `TRIAL_END` を記録 → 記録を停止してファイルを閉じ → `metadata.json` を確定 → 改変を 0° に戻す → 被験者ビューを Blank にし、実験者画面に「試行完了」を表示。モーションキャプチャとの接続は維持し、**次の試行は自動では開始しません**。

### 動作改変方式と「目標値」の意味（Modification Mode）

同一セッションの 3 条件では同じ方式を使います（セッションで 1 回でも完了した後は固定）。
- **Fixed Offset**: 出力 = 入力 + offset。目標値 = Ramp/Hold の offset [°]。
- **Baseline Reference**: 出力 = b + gain×(入力 − b) + offset。**目標値は offset 項**で、gain は設定値（既定 1）、基準 b = **Baseline の最後 N 秒（既定 30 s）の入力体幹角の平均**（既存のベースライン取得機能を Baseline 終盤に自動起動。`BASELINE_REFERENCE_START` イベント）。Pre-baseline の基準（最後 20 s の平均）は別に集計し、`metadata.json` に区別して記録します。
- **忠実な再現の保証**: 改変は **Ramp/Hold で目標値が 0 でないとき（Forward/Backward）だけ有効**にします。Pre-baseline・Baseline・Aftereffect・Recovery、および Control 条件の全フェーズでは改変を完全に無効化するため、gain や基準姿勢の設定にかかわらず身体動作は忠実に再現されます（Control も同じ Modified Motion 経路を通り、実質的な改変量だけが 0）。CSV の `modification_enabled` / `applied_offset_deg` / `actual_angular_difference_deg` で確認できます。

### 操作方法（実験者）

1. **Mode** を *Automated Experiment Mode* にする（起動時は常に Manual）。被験者ビューを Blank・改変 OFF にし、被験者カメラを **Fixed View・Right 90°（側面）** に初期化します（初回のみ。以後は「実験用カメラ既定（側面）」ボタンで再適用。Manual Mode の既定は変更しません）。
2. Participant ID（匿名ID）・Session ID・**Condition Order**（6 通りのプルダウン。「IDから割当」は ID 末尾の番号で 6 通りを循環）を設定。Protocol settings（折りたたみ）で、実験用／テスト用、Modification Mode、Forward/Backward Offset、各フェーズ時間、Aftereffect/Recovery Mode、Ramp Profile（Linear）、Baseline 基準区間、移動平均幅を設定。Notes は Recording Control の欄。被験者カメラは Participant Camera Control で設定します。
3. Participant View を開き、Axis Studio のキャリブレーション完了を確認して **「キャリブレーション完了を確認した」** にチェック（MocapApi からは観測できないため人手の確認です）。
4. **Start Trial**。条件を満たさないと開始せず、理由を一覧で表示します（モーションデータ受信中／Participant View 接続中かつ Blank／Participant ID／条件・時間設定が有効／記録先に書込み可能／別の記録中でない／体幹リグ解決可／改変解除済み／キャリブレーション確認）。Baseline 中に取る基準は開始の必須条件ではありません。記録サービスと被験者ビューの準備が整ってから**試行時刻 0 を確定**して Pre-baseline を開始します。
5. 進行中の表示: Participant ID／Trial／Condition／Phase／全体の経過・残り／フェーズの経過・残り／Target Offset／Applied Offset／Avatar Visibility／Recording／Motion Capture 接続／Participant View 接続、**5 フェーズのプログレスバー**（幅は時間に比例）、**改変量グラフ**（計画プロファイル・実適用の履歴・現在時刻線・フェーズ境界・アバター表示区間＝緑／非表示区間＝灰）、**体幹前傾の時系列**（瞬間値＝淡色、移動平均＝濃色）、リアルタイム指標（Original／Modified Trunk Forward Lean、Actual Angular Difference、Pre-baseline／Baseline 平均、それらからの変化）。**移動平均はモニタ表示のみ**で、CSV の計測値は加工しません（幅は設定可、既定 3 s）。実験者用の比較ビュー（Original/Modified/Side-by-Side/Overlay）は全フェーズで動作します。
6. **Abort Trial**（試行中は常に押せます）: プロトコル停止・改変 0°/無効・被験者ビュー Blank・`TRIAL_ABORTED`・それまでの CSV 保存・メタデータに中断理由。**トレッドミルは止まりません**（本システムはトレッドミルを制御しません。参加者の安全のため、別途停止操作が必要です）。
7. **Next Condition**: 次の未実施条件を選択（スキップした条件は未実施のまま）。完了した試行の後は次の条件が自動で選択されますが、**開始はしません**。**Reset Session**: この参加者・セッションの進行状況を初期化（確認ダイアログあり。記録済みデータは消えません）。**参加者が改変に気づいた**／イベントマーカー（クイックバー）は試行中も使えます。

**ロック**: 試行中は、動作改変スライダー／モード／対象、実験条件・順序、各フェーズ時間、Aftereffect/Recovery Mode、被験者カメラ、被験者スケルトンの外観、被験者ビューの表示切替、手動の記録開始・停止がロックされます。実験者側プレビューのカメラ、イベントマーカー、Abort は使えます。Automated Mode 中は（試行外でも）手動の改変スライダーはロックされ、Manual に戻すと従来の値・操作が復帰します。完了した試行があるセッションでは、順序とプロトコル設定は固定されます（Reset Session で解除）。

### 条件順序と試行管理

- 6 通り: ①C→F→B ②C→B→F ③F→C→B ④F→B→C ⑤B→C→F ⑥B→F→C。現在の参加者について Condition Order／Current Trial／Current Condition／Completed／Remaining／Next Condition を表示。
- **Trial ID** = `T{試行番号}_{条件}_A{Attempt番号}`（例 `T02_Forward_A01`）。中断・失敗した試行は完了扱いにならず**同じ条件が選択されたまま**、再試行は新しい Attempt（`A02`）・新しい Trial ID・新しい記録フォルダになり、以前のデータは上書きされません。進行状況は参加者×セッションごとにこのブラウザ（localStorage）に保存されます。
- **セッション内の統一**: 被験者カメラと外観は、最初の試行の設定を保存し、以降の試行で復元します（復元したときは `session_look_restored` イベント）。Auto Orbit を使う場合は、アバター表示開始（Baseline 開始）時に周回開始角を初期化（既定 90°、方向・速度は設定どおり）し、試行間で一致させます。

### 制御方式（時間制御・同期）

- プロトコルは**独立モジュール**（`src/experiment/`）です。`protocol.ts` は試行経過時間 t の**純粋関数**（フェーズ・offset・有効/無効・表示内容・イベント予定を一括で返す）、`runner.ts` が状態機械（IDLE→PRE_BASELINE→BASELINE→RAMP→HOLD→AFTEREFFECT/RECOVERY→COMPLETED、各状態から ABORTED／FAILED）、`session.ts` が条件順序・試行番号、`monitor.ts` が時間重み付き平均・移動平均です。実時間を待たずに、フレーム時刻だけで全試行を再現するテストがあります。
- 時計は **`performance.now()`（単調増加）**。試行開始時刻 t0 からの**累積時間**で全境界を決めるため、タイマーや描画 FPS の誤差は蓄積しません。評価は (1) **モーションフレームごと（WebSocket 受信イベント）** と (2) 100 ms の保険タイマーで行い、**`requestAnimationFrame` に依存しません**（実験者ウィンドウが背景でも進行。シミュレーションで描画ループを 1 Hz に間引いた状態でも試行が正常完了することを確認）。各フレームの改変量は、**そのフレームを処理した時点の試行経過時間**から算出します。
- **進行の管理主体はブラウザの実験者ウィンドウ**です（要望の「可能な限りバックエンドで一元管理」に対し、動作改変の計算が TypeScript 側にあるため、時間制御もそこに置きました。ブリッジは記録・書込み・`summary.csv` 生成を担当）。そのため、**実験者ウィンドウのページが凍結・破棄されると進行が止まります**（フレームが届かない状態が 2 秒続くと失敗扱い）。
- **改変と表示状態の同期**: フェーズ切替時は `apply(state)` が **offset・有効/無効・被験者ビューの内容（Blank/Modified）を同じ呼び出しで**設定し、その後に BroadcastChannel で状態（Blank）を送ってから次のポーズを配信します。Hold 終了で `modified, offset=+10°` の最後のフレームの次は `blank` 状態であり、改変解除後のポーズが可視状態で配信されることはありません。検証: 記録した `presentation_frames.csv` で、アバターを描画した行の `displayed_frame_id` が、すべて「アバター表示を指示していた間に処理されたフレーム」であること（違反 0 件）。
- **時刻の対応**: 試行の t0 は記録サービスの開始確認後に確定します。`trial_elapsed_ms` は実験者ウィンドウの単調時計（フレーム処理時点）、`elapsed_ms`（Phase 2.6）は `timestamp_utc`（ブリッジ生成時刻）−記録開始時刻で、数 ms ずれます。実験者・被験者ウィンドウはどちらも `performance.timeOrigin + performance.now()`（epoch ms）を使い、`presentation_frames.csv` の描画時刻と `events.csv` の時刻を同じ軸で比較できます（同一 PC・同一ブラウザ前提）。

### CSV・メタデータの追加項目

スキーマ版 2（`metadata.json` の `csv_schema_version`）。**既存の列構成は維持**し、`original_motion.csv`／`modified_motion.csv` の提示状態ブロックの直後（modified の改変ブロックの前）に次の 14 列を**両ファイルに**追加しました（Manual 記録では試行に固有の列が空欄）。

| 列 | 内容 |
|---|---|
| `condition_id` / `target_offset_deg` | 条件 / その条件の**最終目標**改変量 |
| `trial_elapsed_ms` / `phase` / `phase_elapsed_ms` / `phase_remaining_ms` | 試行経過時間（フレーム処理時点）/ フェーズ名（`PRE_BASELINE`…）/ フェーズ経過・残り |
| `applied_offset_deg` | 当該フレームに**実際に適用した改変パラメータ**（無効時 0） |
| `actual_angular_difference_deg` | 改変前後の**実測の角度差**（`trunk_lean_rel_pelvis_deg` の modified − original。gain 等の影響を含む） |
| `modification_mode` / `modification_enabled` / `baseline_reference_deg` | 改変方式（fixed/baseline）/ 有効 / **改変に使った**基準角（Baseline Reference のみ） |
| `avatar_visible` / `participant_display_mode` | **指示された**アバター表示（被験者ビュー）/ `modified`・`blank`。実際の描画は `presentation_frames.csv` |
| `post_hold_mode` | `blank`（Aftereffect）／`unmodified`（Recovery） |

アバター非表示（Pre-baseline・Aftereffect）でも両 CSV の記録は継続します。**`modified_motion.csv` の動作は、`avatar_visible=0` の間は被験者に提示されていません。**

- `events.csv`: 既存列の後ろに `scheduled_trial_elapsed_ms, actual_trial_elapsed_ms, phase, condition_id, target_offset_deg, applied_offset_deg, avatar_visible` を追加（`frame_id` は直近処理フレーム、`timestamp_utc` と合わせて Event Type・Timestamp・Frame ID・Phase・Condition・Target/Applied Offset・Avatar Visibility を満たします）。手動マーカーにも試行中は同じ文脈が付きます。`applied_offset_deg`・`avatar_visible` は**そのイベントが属する瞬間にプロトコルが指示する値**（END 系イベントは境界の直前の状態）、`details_json` に実際の適用状況。
- `presentation_frames.csv`: 既存列に `trial_elapsed_ms, phase` を追加（`render_index`＝Presentation Frame ID、`displayed_frame_id`＝Source Motion Frame ID、`render_time_utc`、`skeleton_visible`＝Avatar Visibility、`content`＝Display Mode、`camera_azimuth_deg`/`camera_elevation_deg`＝実際のカメラ角）。Blank 中の描画・切替も行として残ります。
- `metadata.json`: `experiment`（入れ子）に Protocol Version(`2.7`)、`protocol_kind`/`is_test_protocol`、Participant/Session/Trial/Attempt ID、Condition ID・名・Condition Order、Trial Number、Target Offset、Modification Target/Mode/Gain、各フェーズ時間・Total Planned/Actual Duration、Ramp Profile、Aftereffect/Recovery Mode、**Pre-baseline／Baseline Reference Value**（`pre_baseline_reference_value_deg`＝改変器の体幹角（骨盤基準）の平均、`*_trunk_forward_lean_deg`＝鉛直基準）と **Baseline Reference Calculation Window**、Participant Camera/Display Settings、Analysis Window Definitions、`trial_status`（**Completed／Aborted／Failed**。`Unfinished`＝確定せず終了した場合）、`abort_reason`、アバター非表示の時刻（下記）。主要項目はトップレベルにも出力します。トップレベルの `status`/`completed`/`end_reason` は**ファイルの記録が正常に閉じたか**を表し、実験の結果は `trial_status` で判断してください。

### 自動イベント

既定（Blank）の `events.csv`（時刻は予定。実際の時刻は `actual_trial_elapsed_ms`。時間設定を変えると連動）:

`TRIAL_START`(0) / `PRE_BASELINE_START`(0) / `PRE_BASELINE_END`(30) / `BASELINE_START`(30) / `AVATAR_SHOW`(30) / `BASELINE_END`(90) / `RAMP_START`(90) / `RAMP_END`(120) / `HOLD_START`(120) / `HOLD_END`(180) / `AVATAR_HIDE`(180) / `AFTEREFFECT_START`(180) / `MODIFICATION_RESET`(180) / `AFTEREFFECT_END`(240) / `TRIAL_END`(240)。Recovery では `AVATAR_HIDE` が無く `RECOVERY_START/END`。Baseline Reference モードでは `BASELINE_REFERENCE_START` が加わります。中断／失敗は `TRIAL_ABORTED`／`TRIAL_FAILED`（理由つき）。各イベントは**重複して記録されません**。予定時刻（`scheduled_…`）と実際の発生時刻（`actual_…`）は別列で、フレームが遅れた場合は差が出ます。

**表示・非表示は 3 つの時刻を区別**します: ① 予定（`AVATAR_HIDE` の `scheduled_trial_elapsed_ms`）、② 指示発行（`AVATAR_HIDE` イベントの実際の時刻／`details.command_epoch_ms`）、③ 被験者ビューが非表示状態を**描画した**時刻（`AVATAR_HIDE_RENDERED`。被験者ウィンドウの描画レポートから、③ は報告到着後（≤250 ms）に書かれるため `events.csv` の行順は時刻順と一致しないことがあります）。表示（`AVATAR_SHOW` / `AVATAR_SHOW_RENDERED`）も同様。`metadata.json` にも `avatar_hide_scheduled_ms` / `avatar_hide_command_trial_ms` / `avatar_hide_rendered_trial_ms` を保存。**描画時刻はブラウザが描画を発行した時刻で、物理ディスプレイへの実際の表示時刻（ディスプレイ遅延・垂直同期・合成遅延）を保証しません。** 2 秒以内に描画確認が来なければ `AVATAR_HIDE_RENDER_UNCONFIRMED`。

**手動マーカー**: Phase 2.6 のプリセット・Custom Marker を維持。**「参加者が改変に気づいた」**（`PARTICIPANT_NOTICED_MODIFICATION`）は**実験者が認識・入力した時刻**であり、参加者が実際に気づいた瞬間とは一致しない場合があります。

### 分析区間と `summary.csv`

`metadata.json` の `experiment.analysis_windows` に区間（[開始, 終了) の試行経過時間）を保存します。既定: Pre-baseline Last 20s=10–30／Baseline Last 30s=60–90／Ramp=90–120／Hold Last 30s=150–180／Aftereffect 0–5s=180–185／5–15s=185–195／15–30s=195–210／30–60s=210–240。時間設定を変えると各フェーズに合わせて調整され、**フェーズより長い区間はフェーズ境界で切り詰め（`truncated`）、存在しない区間は作らず、他のフェーズから補いません**。Aftereffect の区間は、被験者ビューが非表示を**描画した時刻**を基準にした版も別行（`anchor=avatar_hide_rendered`）で出力します（Recovery では無し）。

試行終了後（中断・失敗でも）、**ブリッジが別スレッドで** `summary.csv` を生成します（リアルタイム処理には影響せず、元の CSV は加工しません）。列: `window_id, window_label, anchor, phase, start_ms, end_ms, truncated, valid_frame_count, data_coverage, mean/sd_original_trunk_forward_lean_deg, mean_modified_trunk_forward_lean_deg, mean_applied_offset_deg, change_from_pre_baseline_deg, change_from_baseline_deg`。平均は**時間重み付き**（各フレームを次のフレームまで保持。250 ms を超える欠測は補間せず `data_coverage` が下がる）なのでフレーム間隔の不均一に影響されにくく、SD も時間重みです。変化量は Original の体幹前傾（鉛直基準 `trunk_forward_lean_deg`）の「区間平均 − 参照区間（Pre-baseline Last 20s／Baseline Last 30s）の平均」で、残効の検討は Pre-baseline、提示中の追従効果は Baseline を主参照とします。窓の境界で最大 1 フレーム（約 7 ms）分の保持値が隣のフェーズから混入し得ます。統計検定などの本格的な分析は含みません。

### 中断・異常時

重大な障害は**失敗（Failed）**として試行を中断し、改変 0°/Blank に戻して、それまでのデータを保存、メタデータに理由を残します（正常完了にはなりません）。判定: **モーションデータが 2 秒以上途絶**（それより短い欠損は一時的として継続し、欠損は `frames_missed` に記録）／Axis Studio・ブリッジのエラー状態／ブリッジとの切断（ブリッジ側が記録を中断として閉じます）／**Participant View の切断**（ハートビート 3.5 秒途絶）／記録の書き込みエラー。Pause/Resume は未実装で、中断後は新しい試行として最初からやり直します。

### テスト用プロトコル

「Protocol: テスト用 Test（短縮）」は 3/6/3/6/6 s（24 s）の短縮版で、`metadata.json` に `protocol_kind: "test"`・`is_test_protocol: true` が残ります（実験用 `experiment` と明確に区別）。各時間は自由に変更できます。

### Phase 2.7 の動作確認

- 自動テスト: プロトコル 21（境界・Ramp 表の値・Aftereffect/Recovery・イベント予定・分析窓の切り詰め）、実験ロジック 21（状態機械を実時間なしで全周、イベントが 1 回ずつ・予定/実際の区別・遅延フレーム、**表示と改変解除が同一状態で適用され改変解除後のアバターが可視にならないこと**、abort/fail、条件順序 6 通り、Attempt 管理、移動平均・時間重み平均）、CSV（実験列・小数 offset・イベント文脈）、Python の summary 7（時間重み、ギャップ非補間、閾値、参照区間、中断試行）。
- シミュレーション＋ヘッドレス Chromium（2 ウィンドウ、13 s の短縮プロトコル）: Control／Forward／Backward／Recovery の試行が自動進行し、全フレームで「offset が線形 Ramp／Hold と一致」「実測角度差＝適用量」「`avatar_visible` がフェーズと一致」（違反 0）、改変解除後のアバター描画 0 行、`AVATAR_HIDE` の予定 10000 ms → 指示 10005 ms → 描画 10010 ms、イベント重複なし、`summary.csv` 生成、Abort／Participant View クローズ／モーションデータ停止（2 s）で `Aborted`／`Failed`、同条件の再試行（`A02`）、描画ループを間引いた状態でも完走、3 条件完了後の設定固定・次条件が自動開始されないこと、Manual Mode への復帰。

### Phase 2.7 実機確認（お願いしたい項目）

1. 実機（BVH-Capture）で 240 s の通常プロトコルを 3 条件。`phase`／`applied_offset_deg` の時系列、Ramp の線形性、`avatar_visible` と被験者ビューの実際の見え方（Pre-baseline・Aftereffect で完全に非表示、Hold 終了で改変解除アバターが映らない）。
2. トレッドミル上の走行中でも、被験者ビューの **Blank⇄アバター切替が視覚的に目立たない**か（背景色の一致、他の視覚変化なし）。
3. 実機のランニングで `trunk_forward_lean_deg` の移動平均幅（3 s）が適切か、`summary.csv` の値が妥当か。Baseline Reference モードの基準角の取得（Baseline 後半）と、Control/Pre/Aftereffect で改変が完全に 0 であること。
4. 長時間（3 条件連続）での安定性、実験者ウィンドウを背面にしても進行が止まらないこと（ブラウザ・OS の省電力設定を含む）。Abort の操作性（トレッドミルは別途停止が必要）。
5. 「失敗」判定のしきい値（データ途絶 2 s、被験者ビューの切断）が実機の運用に合うか。

### 既知の問題・制約（Phase 2.7）

- **実機未確認**。キャリブレーション完了は MocapApi から確認できないため、実験者の確認チェックに依存します。
- 進行管理は**ブラウザの実験者ウィンドウ**（ブリッジではありません）。ページが凍結・破棄・クラッシュすると進行が止まり、ブリッジ側では記録が「中断（interrupted）」として閉じ、`trial_status` は `Unfinished` のままになります（Failed 扱いで解析してください）。
- 描画時刻はブラウザ時刻で、物理ディスプレイへの表示時刻は不明。`AVATAR_HIDE_RENDERED` の時刻は被験者ウィンドウの描画レポート経由（最大 250 ms 遅れて書かれる）。
- 試行時間は 1 フレームの粒度（約 7 ms）で評価されるため、フェーズ境界はフレーム間隔分（数 ms）遅れて適用されます（`scheduled` と `actual` の差として記録）。
- 条件順序・進行状況・設定は**このブラウザの localStorage** に保存されます（別ブラウザ／プロファイルには引き継がれません）。ブラウザのデータを消去すると進行状況は失われます（記録済みデータは影響なし）。
- 改変対象は Trunk Forward Lean のみ（他の関節は `MotionModifier` の追加で拡張可）。Ramp Profile は Linear のみ。
- 被験者ビューの切断を失敗として扱うため、被験者ウィンドウを誤って閉じると試行は失敗になります。
- 59 関節・150 fps の実機データでのディスク使用量は約 7 GB/時間（Phase 2.6 と同様）。`summary.csv` の生成は、長い試行では数秒かかる場合があります。

## テスト・ビルド

```powershell
npm run check          # 型チェック + Vitest + ビルド
npm run test:bridge    # ブリッジ(Python) のテスト
```

実機なしで検証可能な範囲: パーサー、FK・座標変換・Root Lock・骨長維持、接続状態ロジック、MocapApi ラッパー**の模擬**を使った変換ロジック、WebSocket 経路（シミュレーション）。**実機・実 DLL を使った検証は含まれません。**

## 未確認事項・既知の問題

- **未確認**: センサー装着のライブ計測（BVH-Capture）、トレッドミル走行での長時間安定性・CPU 使用率、TCP 受信、Axis Studio の Coordinate system が OPT 以外のときの座標系、指関節の動き。
- 座標系の既定値（Y up / 右手系 / cm）は、**Axis Studio の Coordinate system=OPT・Rotation=YXZ の BVH-Edit で正しいことを実機確認済み**（[docs/RESEARCH.md](docs/RESEARCH.md) の公式資料上は未確認のまま）。他の設定では UI で補正が必要な可能性。
- `vendor/` の SDK のライセンス未確認（再配布不可として扱う）。公式 Python ラッパーの `MCPSettings.set_tcp`、`get_default_local_position` の実在は未確認（無い場合は TCP 不可／初回フレーム基準に自動フォールバック）。
- **実機ログで確認: `get_avatar_posture_time err: 12`**。12 = `NoneMessage`（SDK ヘッダの `Error_NoneMessage`）。公式ラッパーはこの関数を呼ぶたびに（成功時も）この行を print し、失敗時は例外を投げる。ブリッジは例外を捕捉して「SDK姿勢時刻」を `-` 表示にし、3回連続で失敗したら以後は呼ばず、ラッパーの出力も抑止する（フレーム自体には影響しない）。この関数が `NoneMessage` を返す条件は SDK 資料に記載がなく未確認。
- **実機（BVH Edit・サンプルモーション再生）での結果**: 受信中・約150fps・59関節。ただし **非ルート関節の `get_local_position` が 58/59 関節で失敗**し、`get_default_local_position` も `NotSupported`。BVH Transformation を「有効」「無効」にしても変化なし（この設定は無関係と見られる）。つまりこのストリーム/SDK からは骨オフセットを取得できていない。BVH Capture（ライブ）モードで同じか、およびルート以外の位置が取れる条件は未確認。
  - **対処（実装済み）**: 左パネル「骨オフセット（BVHファイル）」で、同じ骨格の `.bvh` を読み込むと、その HIERARCHY の `OFFSET` を骨長の基準に使う（回転とルート位置はライブ受信）。関節は**名前**で対応付け、BVH に無い関節・親子関係の不一致を表示する。読み込んだ内容はブラウザに保存される。単位（cm/m）はストリームと同じ前提（推定身長で確認）。
  - 注意: BVH の関節名・階層が SDK 側と異なると骨が潰れる/ずれる。表示される不一致の一覧を確認すること。
- ブリッジの SDK ポーリングは 1 ms スリープ（Windows の Python 3.11+ で約 1 ms）。CPU 使用率は実機で要確認。
- 同一 PC 以外にブラウザを置く場合、ブリッジ→ブラウザ遅延表示は時計差で不正確。
- 指関節は PN Studio の構成によっては静止（単位クォータニオン）の可能性。
- **Phase 2 未確認**: 実機でのすべて（前傾方向の正負、59関節骨格でのリグ解決、ライブ計測中の baseline 取得、トレッドミル上の見え方）。ヘッドレス Chromium＋シミュレーションでのみ動作確認。実機の関節名が想定（Hips/UpLeg/Spine系/Neck）と異なる場合、リグが解決できず改変は無効になる（画面にエラー表示）。
- 改変は骨格（FK）のみ。足の接地補正・慣性は考慮しない（体幹前傾で足位置は動かない）。offset/gain は再読み込みで 0/1 に戻る（表示モード・モード・取得秒数は保存）。
- **Phase 2.5 未確認**: 実機データ・実ディスプレイでの見え方。Side-by-Side は真横（90°/270°付近）から見ると 2 体が奥行き方向に重なる（配置が X 方向のため。周回中の自然な見え方）。
- データ記録の保存、FBX/アバター、リターゲティングは範囲外（Phase 3 以降／未実装）。
