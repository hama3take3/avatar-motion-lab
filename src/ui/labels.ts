import type { StatusMsg } from '../protocol/types';
import type { WsState } from '../net/BridgeClient';

export type Level = 'ok' | 'warn' | 'bad' | 'info';
export interface Label { text: string; level: Level }

/**
 * Text for the "Axis Studio" connection indicator.
 * Rules: real "receiving" is only ever shown when the bridge reports state=receiving for the
 * mocapapi source. Simulated data is never presented as an Axis Studio connection.
 */
export function axisStatusLabel(ws: WsState, st: StatusMsg | null): Label {
  if (ws !== 'open') return { text: 'ブリッジ未接続のため不明', level: 'bad' };
  if (!st) return { text: '状態待ち…', level: 'info' };
  if (st.source === 'simulated') {
    return st.state === 'receiving'
      ? { text: 'N/A — シミュレーションデータ表示中（Axis Studioには未接続）', level: 'warn' }
      : { text: 'N/A — シミュレーション（開始待ち）', level: 'warn' };
  }
  switch (st.state) {
    case 'idle': return { text: '停止中', level: 'info' };
    case 'listening': return { text: '待受中 — Axis Studioからのデータ未受信', level: 'warn' };
    case 'receiving': return { text: '実機データ受信中', level: 'ok' };
    case 'stalled': return { text: 'データ途絶', level: 'bad' };
    case 'error': return { text: `エラー: ${st.message}`, level: 'bad' };
  }
}

export function wsStatusLabel(ws: WsState, detail: string): Label {
  switch (ws) {
    case 'open': return { text: `接続済み (${detail})`, level: 'ok' };
    case 'connecting': return { text: `接続中… (${detail})`, level: 'info' };
    case 'closed':
      return { text: `未接続 — ${detail}\nブリッジが起動しているか確認: npm run bridge`, level: 'bad' };
  }
}
