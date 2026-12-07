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
| `rec_started` | `ok`, `path`（作成した記録フォルダ）または `error`（既に記録中・フォルダ既存＝上書き拒否・空き容量不足など） |
| `rec_stopped` | `ok`, `path`, `completed`, `rows`（ファイルごとの書き込み行数）, `error` |
| `rec_opened` | `ok`, `path`, `error` |
| `rec_summary` | 試行終了後（`metadata.experiment.analysis_windows` がある記録のみ）に別スレッドで `summary.csv` を生成した結果: `ok`, `rows`, `path`/`error`。`metadata.json` に `summary_file` / `summary_rows` / `summary_error` を追記 |

`status` には `recording` が加わります: 記録中は `{active, path, root, files:{名前:{rows,bytes}}, queued_bytes, dropped_rows, error, warnings, free_bytes, elapsed_s, last_write_age_s}`、停止中は `{active:false, root, last_path}`。

`frame.pos` = `[x0,y0,z0, x1,y1,z1, …]` 各関節のローカル位置（SDK の単位・座標系のまま。変換はブラウザ側）。
`frame.rot` = `[x0,y0,z0,w0, …]` 各関節のローカル単位クォータニオン。**SDK ラッパーは (w,x,y,z) で返すが、ワイヤ上は (x,y,z,w)** に並べ替え済み。
配列の並びは直前の `hierarchy` の関節順。`source` は全フレームに付き、**`simulated` は実機データではない**。

## ブラウザ → ブリッジ

| type | 内容 |
|---|---|
| `configure` | `config`: `{source, transport, axis_ip, axis_port, bvh_rotation, …}`, `persist`(true で `bridge/config.local.json` に保存)。検証後に受信を再起動 |
| `connect` / `disconnect` | 受信の開始 / 停止 |
| `ping` | — |
| `rec_start` | 記録開始（Phase 2.6）。`root`(保存先、空=既定 `recordings_dir`), `participant`, `session`, `trial`, `condition`, `notes`, `files`: `{ファイル名: CSVヘッダ行}`（許可名: `original_motion.csv` / `modified_motion.csv` / `events.csv` / `presentation_frames.csv`）, `metadata`(任意の JSON オブジェクト、`metadata.json` に統合) |
| `rec_data` | `file`, `text`（追記する CSV 行。末尾は `\n`）。1 メッセージ最大 16 MB。記録を開始したクライアントからのみ受理 |
| `rec_stop` | `final`(最終メタデータ), `completed`(bool), `reason` |
| `rec_open` | 記録フォルダ（記録中/直近、なければ既定の保存先）を OS のファイルマネージャーで開く（ブリッジが動く PC 上） |

## 研究用記録（Phase 2.6）

`frame.seq` が記録の `frame_id`、`tBridgeMs` が `timestamp_utc` になり、Original / Modified の両 CSV はこのキーで対応付けられます（詳細は README「Phase 2.6」）。ブリッジは受け取った CSV テキストを専用スレッドで追記し（ファイルは排他的作成で上書き不可、0.5 秒ごとに flush・2 秒ごとに fsync）、記録を開始したクライアントが切断／ブリッジが停止した場合は `metadata.json` を `completed:false`・`status:"interrupted"` で確定します。
