import type { ModInfo, ModMode, TrunkLeanModifier } from '../motion/pipeline';
import { GAIN_RANGE, OFFSET_RANGE } from '../motion/pipeline';
import type { DisplayMode } from '../render/layout';

export interface PanelState {
  display: DisplayMode;
  mode: ModMode;
  /** baseline capture duration in seconds */
  seconds: number;
}

export interface PanelHooks {
  /** display mode changed (re-layout) */
  onDisplay(mode: DisplayMode): void;
  /** any modification parameter changed: re-run the pipeline on the current frame */
  onParams(): void;
  /** persistable state changed */
  onPersist(state: PanelState): void;
  /** the Modification Enabled switch changed */
  onEnabled?(enabled: boolean): void;
}

export interface MotionPanel {
  paint(info: ModInfo | null): void;
  /** re-read the pipeline parameters into the controls (after they were changed programmatically) */
  refresh(): void;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const FORMULA: Record<ModMode, string> = {
  fixed: 'output(t) = input(t) + offset',
  baseline: 'output(t) = baseline + gain × (input(t) − baseline) + offset',
};
const f1 = (v: number | null) => (v === null ? '-' : v.toFixed(1));

/** Binds the right-hand "motion modification" panel to a MotionPipeline. */
export function initMotionPanel(pipeline: TrunkLeanModifier, init: PanelState, hooks: PanelHooks): MotionPanel {
  const state: PanelState = { ...init };
  const display = $('mod-display') as HTMLSelectElement;
  const mode = $('mod-mode') as HTMLSelectElement;
  const range = $('lean-range') as HTMLInputElement;
  const num = $('lean-num') as HTMLInputElement;
  const gain = $('gain-range') as HTMLInputElement;
  const seconds = $('bl-seconds') as HTMLInputElement;

  for (const el of [range, num]) { el.min = String(OFFSET_RANGE.min); el.max = String(OFFSET_RANGE.max); el.step = String(OFFSET_RANGE.step); }
  gain.min = String(GAIN_RANGE.min); gain.max = String(GAIN_RANGE.max); gain.step = String(GAIN_RANGE.step);

  const sync = () => {
    range.value = num.value = String(pipeline.params.offsetDeg);
    gain.value = String(pipeline.params.gain);
    $('gain-val').textContent = pipeline.params.gain.toFixed(2);
    $('baseline-box').hidden = pipeline.params.mode !== 'baseline';
    $('mod-formula').textContent = FORMULA[pipeline.params.mode];
  };
  const persist = () => hooks.onPersist({ ...state });

  const enabled = $('mod-enabled') as HTMLInputElement;
  enabled.checked = pipeline.enabled;
  enabled.onchange = () => { pipeline.enabled = enabled.checked; hooks.onEnabled?.(enabled.checked); hooks.onParams(); };
  display.value = state.display;
  mode.value = state.mode;
  seconds.value = String(state.seconds);
  pipeline.params.mode = state.mode;
  sync();

  display.onchange = () => { state.display = display.value as DisplayMode; persist(); hooks.onDisplay(state.display); };
  mode.onchange = () => { state.mode = mode.value as ModMode; pipeline.params.mode = state.mode; sync(); persist(); hooks.onParams(); };
  range.oninput = () => { pipeline.setOffset(Number(range.value)); sync(); hooks.onParams(); };
  num.oninput = () => {
    if (num.value === '' || num.value === '-') return; // allow typing
    pipeline.setOffset(Number(num.value)); range.value = String(pipeline.params.offsetDeg); hooks.onParams();
  };
  num.onchange = () => { sync(); };
  $('lean-reset').onclick = () => { pipeline.reset(); sync(); hooks.onParams(); };
  gain.oninput = () => { pipeline.setGain(Number(gain.value)); sync(); hooks.onParams(); };
  seconds.onchange = () => {
    state.seconds = Math.min(60, Math.max(1, Number(seconds.value) || 5));
    seconds.value = String(state.seconds);
    persist();
  };
  $('bl-start').onclick = () => { pipeline.startBaseline(state.seconds * 1000, performance.now()); };
  $('bl-clear').onclick = () => { pipeline.clearBaseline(); hooks.onParams(); };

  return {
    refresh() { mode.value = pipeline.params.mode; state.mode = pipeline.params.mode; enabled.checked = pipeline.enabled; sync(); },
    paint(info) {
      const b = pipeline.baseline;
      const bl = $('bl-state');
      if (pipeline.capturing) {
        const pr = info?.captureProgress;
        bl.textContent = `計測中… ${pr === null || pr === undefined ? '' : Math.round(pr * 100) + '%'}（元の動作の体幹角を記録中。データ受信が必要）`;
      } else if (b) {
        bl.textContent = `基準 ${b.meanDeg.toFixed(1)}°（σ ${b.stdDeg.toFixed(1)}°、範囲 ${b.minDeg.toFixed(1)}〜${b.maxDeg.toFixed(1)}°、n=${b.samples}、${(b.durationMs / 1000).toFixed(1)}s）`;
      } else {
        bl.textContent = '未取得（走行などの基準動作中に取得）';
      }
      const out = $('mod-info');
      if (!info) { out.textContent = ''; return; }
      if (!info.ok) { out.textContent = `改変できません: ${info.error}`; return; }
      out.textContent =
        `体幹角(前傾+): 入力 ${f1(info.inputDeg)}° → 出力 ${f1(info.outputDeg)}°（Δ ${info.deltaDeg >= 0 ? '+' : ''}${info.deltaDeg.toFixed(1)}°）\n` +
        `脊椎: ${info.rigNames}` +
        (info.baselineMissing ? '\n※ ベースライン未取得: ゲインは効きません（入力+オフセット）' : '');
    },
  };
}
