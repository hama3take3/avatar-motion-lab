# Avatar Motion Lab — Phase 1〜2.5: 骨格可視化・リアルタイム動作改変・自動周回カメラ

Noitom **Perception Neuron Studio** + **Axis Studio** の IMU モーションキャプチャを、実験用 Windows PC 内だけで（クラウド不使用）ブラウザの Three.js にリアルタイム表示するシステムです。HCI／運動学習の研究用途で、将来的に動作改変・Mixamo アバター表示（Phase 2/3）へ拡張します。

> **現在のステータス**
> - **Phase 1（骨格可視化）**: 実機（Axis Studio BVH-Edit サンプル再生）で確認済み。
> - **Phase 2（リアルタイム動作改変: 体幹前傾）**: 実装・自動テスト済み。**実機では未確認**（下記「Phase 2」の確認手順）。
> - **Phase 2.5（Automatic Orbit Camera）**: 実装・自動テスト済み（ヘッドレス Chromium＋シミュレーション）。**実機・実ディスプレイでは未確認**。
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
  tests/                ブリッジのテスト（unittest）
  config.default.json   既定設定（config.local.json で上書き、CLI 引数が最優先）
src/
  protocol/             メッセージ型・検証付きパーサー
  net/                  WebSocket クライアント（自動再接続）
  skeleton/             座標系変換・FK・Root Lock・骨長維持（three 非依存の純粋計算）
  render/               layout（表示モード配置）, SceneView（カメラ/グリッド/視点）, SkeletonView（球+円柱, Instanced）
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
