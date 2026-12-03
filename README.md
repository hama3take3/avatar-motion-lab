# Avatar Motion Lab — Phase 1: リアルタイム骨格可視化

Noitom **Perception Neuron Studio** + **Axis Studio** の IMU モーションキャプチャを、実験用 Windows PC 内だけで（クラウド不使用）ブラウザの Three.js にリアルタイム表示するシステムです。HCI／運動学習の研究用途で、将来的に動作改変・Mixamo アバター表示（Phase 2/3）へ拡張します。

> **現在のステータス: Phase 1（骨格可視化のみ）。実機（Axis Studio）との通信は未検証です。**
> 開発環境に実機が無いため、実機データでの動作確認は完了していません（下記「未確認事項」参照）。動作改変・FBX インポートは未実装です。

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
  render/               SceneView（カメラ/グリッド/視点）, SkeletonView（球+円柱, Instanced）
  ui/ debug/            状態ラベル、FPS・遅延統計
  main.ts               アプリ組み立て・UI
tests/                  Vitest（パーサー・骨格・統計・ラベル）＋ブリッジ生成のシミュレーションfixture
scripts/                setup.ps1（Windowsセットアップ）, dev.mjs（ブリッジ+Vite同時起動）
docs/                   RESEARCH.md / PROTOCOL.md
vendor/                 （git管理外）Noitom MocapApi をクローンする場所
```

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

- **Displacement がオフだと非ルート関節の位置が届かない**（骨格が潰れる）可能性が高い。実機でオンにして確認する（SDK 資料に明記は無く、推測）。
- **BVH回転順序**（アプリ左パネル）は Axis Studio の Rotation（上記では YXZ）に合わせる。SDK サンプル由来の既定 XYZ のままだと、SDK がオイラー角を誤って解釈して姿勢が歪む可能性がある（推測）。
- Coordinate system「OPT」の意味（軸・手系）は未確認。実機確認手順で補正する。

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

## テスト・ビルド

```powershell
npm run check          # 型チェック + Vitest + ビルド
npm run test:bridge    # ブリッジ(Python) のテスト
```

実機なしで検証可能な範囲: パーサー、FK・座標変換・Root Lock・骨長維持、接続状態ロジック、MocapApi ラッパー**の模擬**を使った変換ロジック、WebSocket 経路（シミュレーション）。**実機・実 DLL を使った検証は含まれません。**

## 未確認事項・既知の問題

- 実機（Axis Studio / MocapApi.dll）との通信・データ内容は**未検証**。
- Axis Studio の座標系・単位・回転の既定値・ポート・設定画面の項目名は未確認（[docs/RESEARCH.md](docs/RESEARCH.md)）。座標系は UI の設定で補正する設計で、既定値（Y up / 右手系 / cm）は**仮置き**。
- `vendor/` の SDK のライセンス未確認（再配布不可として扱う）。公式 Python ラッパーの `MCPSettings.set_tcp`、`get_default_local_position` の実在は未確認（無い場合は TCP 不可／初回フレーム基準に自動フォールバック）。
- **実機ログで確認: `get_avatar_posture_time err: 12`**。12 = `NoneMessage`（SDK ヘッダの `Error_NoneMessage`）。公式ラッパーはこの関数を呼ぶたびに（成功時も）この行を print し、失敗時は例外を投げる。ブリッジは例外を捕捉して「SDK姿勢時刻」を `-` 表示にし、3回連続で失敗したら以後は呼ばず、ラッパーの出力も抑止する（フレーム自体には影響しない）。この関数が `NoneMessage` を返す条件は SDK 資料に記載がなく未確認。
- **実機（BVH Edit・サンプルモーション再生）での結果**: 受信中・約150fps・59関節。ただし **非ルート関節の `get_local_position` が 58/59 関節で失敗**し、`get_default_local_position` も `NotSupported`。BVH Transformation を「有効」「無効」にしても変化なし（この設定は無関係と見られる）。つまりこのストリーム/SDK からは骨オフセットを取得できていない。BVH Capture（ライブ）モードで同じか、およびルート以外の位置が取れる条件は未確認。
  - **対処（実装済み）**: 左パネル「骨オフセット（BVHファイル）」で、同じ骨格の `.bvh` を読み込むと、その HIERARCHY の `OFFSET` を骨長の基準に使う（回転とルート位置はライブ受信）。関節は**名前**で対応付け、BVH に無い関節・親子関係の不一致を表示する。読み込んだ内容はブラウザに保存される。単位（cm/m）はストリームと同じ前提（推定身長で確認）。
  - 注意: BVH の関節名・階層が SDK 側と異なると骨が潰れる/ずれる。表示される不一致の一覧を確認すること。
- ブリッジの SDK ポーリングは 1 ms スリープ（Windows の Python 3.11+ で約 1 ms）。CPU 使用率は実機で要確認。
- 同一 PC 以外にブラウザを置く場合、ブリッジ→ブラウザ遅延表示は時計差で不正確。
- 指関節は PN Studio の構成によっては静止（単位クォータニオン）の可能性。
- Phase 1 の範囲外: 動作改変、FBX/アバター、リターゲティング、データ記録（`seq`/`tBridgeMs` は将来の対応付け用に保持）。
