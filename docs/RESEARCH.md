# 調査記録: Axis Studio との通信方式（Phase 1 着手時）

調査日: 2026-12-03。**「確認済み」は一次資料で読めた事実、「未確認」は読めなかった事実**です。未確認事項は実装で推測せず、設定項目＋実機確認手順として扱っています。

## 確認済み

| 事項 | 出典 |
|---|---|
| MocapApi は計測ハードに直接接続せず、キャプチャソフト（Axis Studio など）が出力する **UDP/TCP ソケットストリームを受信**する（Axis Studio がサーバ、MocapApi がクライアント）。 | pnmocap/MocapApi `README.md`, `doc/MocapApi_en.md` |
| 受信設定 API: `SetSettingsUDP(localPort)`, `SetSettingsUDPServer(serverIp, serverPort)`, `SetSettingsTCP(serverIp, serverPort)`, `SetSettingsBvhRotation`, `SetSettingsBvhTransformation`, `SetSettingsBvhData`, `SetSettingsCalcData`。 | `include/MocapApi.h`, `doc/MocapApi_en.md` |
| `EMCPBvhRotation`: XYZ=0, XZY=1, YXZ=2, YZX=3, ZXY=4, ZYX=5。`EMCPBvhData`: String=0, BinaryWithOldFrameHeader=1, Binary=2, Mask_LegacyHumanHierarchy=4。 | `include/MocapApi.h` |
| 公式サンプルの UDP ポート既定値は **7012**（SDKの既定値ではなくサンプルの既定値）。 | `demo/demo-py/mocap_demo.py` |
| Python ラッパー（ctypes）は `demo/demo-py/MocapApi/mocap_api/` にあり、Windows(AMD64) では同梱の `lib/amd64/MocapApi.dll` を読み込む。 | `mocap_api.py` |
| Python ラッパーの使用手順: `MCPApplication` / `MCPSettings.set_udp(port)` / `set_bvh_rotation(...)` / `set_settings` / `open()` / `poll_next_event()` → `MCPEventType.AvatarUpdated` → `MCPAvatar(evt.event_data.avatar_handle)` → `get_joints()`, 各関節 `get_name()` / `get_local_position()` / `get_local_rotation()` / `get_children()`。 | `mocap_demo.py`, `mocap_api.py` |
| `get_local_rotation()` の返り値の順序は **(w, x, y, z)**。 | `mocap_api.py`（`MCPJoint`） |
| `EMCPJointTag` は 60 関節（Hips, RightUpLeg…, Spine3 まで。指関節含む）。階層は `GetAvatarRootJoint`/`GetJointChild` で辿る。 | `MocapApi.h`, `MocapApi_en.md` |
| Node.js/JS 用バインディングは**存在しない**（C / C++ / C# / Python のみ）。 | `README.md` |
| Axis Studio 側: 設定ダイアログで **BVH Broadcasting** を有効化し、Local Address / Destination Address を設定。 | `demo/demo-py/README.md` |
| Axis Studio は Windows 10/11 対応。v3.0 以降は Mag Immune 対応センサーが必要（PN Studio Anti-Mag 版など）。 | support.noitom.com.cn Axis Studio マニュアル概要ページ |

## 未確認（公式資料から読めなかった）

- **ライセンス・再配布条件**: MocapApi リポジトリに `LICENSE` ファイルなし（HTTP 404）、README にも記載なし。→ **SDK/DLL をこのリポジトリに含めない**。`scripts/setup.ps1` が利用者の環境で `vendor/` にクローンする（`.gitignore` 済み）。
- Axis Studio の BVH ブロードキャストの**ワイヤフォーマット**（ヘッダ、フレーム区切り、バイナリレイアウト）。→ 自前パーサーは実装せず、公式 SDK に任せる。
- Axis Studio の**既定ポート**、および PN Studio v3 での設定画面の**正確な項目名**（マニュアル公開ページには放送設定の記載がなかった）。
- **座標系**（上方向軸・手系・前方向）、**長さの単位**、**回転の既定順序**（Axis Studio 出力の既定値）。MocapApi の `EMCPUpVector` / `EMCPCoordSystem` / `EMCPUnit` 列挙は存在するが、既定値の記述がない。→ UI で変更可能な設定にし、実機確認手順を README に記載。
- PN Studio で実際に配信される**関節数**（60 タグのうちどれが有効か）。→ 階層は受信データからSDK経由で実行時に構築し、ハードコードしない。
- 非ルート関節の `get_local_position()` が**骨オフセット（ヘッダ相当）か 0 か**。→ `get_default_local_position()`（任意）の値を優先し、無ければ初回フレームのオフセットを基準にする。全て 0 の場合は警告を表示する。
- `MCPSettings.set_tcp` の存在（ラッパーの該当部分を読めていない）。→ 無ければブリッジがエラーを表示。
- Python ラッパーが要求する `IMCPJoint_003` と C++ ヘッダの `IMCPJoint_004` のバージョン差。ラッパー同梱の DLL との組み合わせで使う前提（`bin/` の DLL と混ぜない）。

## 採用した構成と理由

```
Axis Studio ──(UDP/TCP BVH Broadcasting)──▶ Python ブリッジ(MocapApi Python wrapper)
                                              │ WebSocket (JSON, ws://127.0.0.1:8765)
                                              ▼
                                        ブラウザ (Vite + TypeScript + Three.js)
```

- **Python + 公式 SDK**: ワイヤフォーマットが公式資料で確認できないため、自前実装（推測）を避け、公式 SDK に解釈を任せる。公式にバインディングがあるのは Python（と C/C++/C#）で、Node.js 版は無い。
- Node.js から DLL を呼ぶ案（ffi/koffi＋ヘッダ手書き）は、ABI を推測する必要があり保守性が低いので不採用。C# は WebSocket 中継のためだけに .NET を導入するのが過剰なので不採用。
- ブリッジは「最新フレーム優先」で、遅いクライアントにはフレームを溜めずスキップする。
