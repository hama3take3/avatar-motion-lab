# ブリッジ ⇔ ブラウザ WebSocket プロトコル v1

JSON テキストメッセージ。`ws://127.0.0.1:8765`（`bridge/config.default.json` の `ws_host`/`ws_port`）。
ブラウザ以外の Origin（localhost/127.0.0.1 以外）からの接続は拒否します。

## ブリッジ → ブラウザ

| type | 内容 |
|---|---|
| `hello` | `protocol`(=1), `bridge`(版), `source`, `config` — 接続直後に1回 |
| `status` | `source`, `state`(idle/listening/receiving/stalled/error), `message`, `hint`, `framesTotal`, `bridgeFps`, `lastFrameAgeMs`, `clients`, `config` — 0.5秒ごと |
| `hierarchy` | `avatarName`, `joints:[{name, parent, rest?}]` — 親は必ず子より前（親 index < 子 index、ルートは -1）。`rest` は SDK の既定ローカル位置（任意） |
| `frame` | `seq`, `tBridgeMs`(ブリッジ生成時の epoch ms), `postureTime`([h,m,s,ms] または null), `source`(`mocapapi`/`simulated`), `pos`, `rot` |
| `error` | `message` — 不正な制御メッセージ等 |

`frame.pos` = `[x0,y0,z0, x1,y1,z1, …]` 各関節のローカル位置（SDK の単位・座標系のまま。変換はブラウザ側）。
`frame.rot` = `[x0,y0,z0,w0, …]` 各関節のローカル単位クォータニオン。**SDK ラッパーは (w,x,y,z) で返すが、ワイヤ上は (x,y,z,w)** に並べ替え済み。
配列の並びは直前の `hierarchy` の関節順。`source` は全フレームに付き、**`simulated` は実機データではない**。

## ブラウザ → ブリッジ

| type | 内容 |
|---|---|
| `configure` | `config`: `{source, transport, axis_ip, axis_port, bvh_rotation, …}`, `persist`(true で `bridge/config.local.json` に保存)。検証後に受信を再起動 |
| `connect` / `disconnect` | 受信の開始 / 停止 |
| `ping` | — |

## 研究用記録に向けた拡張点

`frame` は `seq` と `tBridgeMs`（および SDK の `postureTime`）を持つので、将来 Original / Modified の両データをこのキーで対応付けられます。
