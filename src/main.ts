import * as THREE from 'three';
import { RateCounter, RollingStat } from './debug/stats';
import { BridgeClient, type WsState } from './net/BridgeClient';
import type { BridgeConfig, FrameMsg, HierarchyMsg, StatusMsg } from './protocol/types';
import { SceneView, type ViewName } from './render/SceneView';
import { SkeletonView } from './render/SkeletonView';
import { type DisplayMode, layoutFor } from './render/layout';
import { type ModInfo, type ModMode, MotionPipeline } from './motion/pipeline';
import { initMotionPanel } from './ui/motionPanel';
import { CameraController } from './camera/controller';
import { CameraRig, defaultFraming } from './camera/rig';
import { DEFAULT_CAMERA_STATE, initCameraPanel, type CameraPanelState, type CameraTarget } from './ui/cameraPanel';
import { resolveMetricRig } from './analysis/metrics';
import { ParticipantScene } from './participant/ParticipantScene';
import { PoseConverter } from './record/frame';
import { RecordingSession } from './record/session';
import type { PresentationState } from './record/types';
import { HubLink } from './sync/hubLink';
import { DEFAULT_PARTICIPANT_STYLE, epochNow, type ParticipantContent, type ParticipantState } from './sync/protocol';
import { CONDITION_NAMES, EXPERIMENT_DEFAULTS, PHASE_LABELS, TEST_DEFAULTS, analysisWindows, evaluate, postPhase, schedule, targetOffset, totalMs, totalSec, validateConfig,
  type ConditionId, type ExperimentState, type ProtocolConfig } from './experiment/protocol';
import { ExperimentSession, ORDERS, orderLabel, suggestOrderIndex, type AttemptRecord } from './experiment/session';
import { type ProtocolEvent, TrialRunner } from './experiment/runner';
import { History, MovingAverage, WindowMean } from './experiment/monitor';
import { type CoordSettings, DEFAULT_COORDS } from './skeleton/coords';
import { SkeletonModel } from './skeleton/SkeletonModel';
import { type BvhHierarchy, matchRestToHierarchy, parseBvhHierarchy } from './skeleton/bvh';
import { axisStatusLabel, type Label, wsStatusLabel } from './ui/labels';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

// ---------------------------------------------------------------- persisted UI settings
interface Settings {
  wsUrl: string; rootLock: boolean; boneLock: boolean; grid: boolean; axes: boolean; coords: CoordSettings;
  /** persisted motion-panel choices (offset / gain are deliberately NOT persisted: always start at 0 / 1) */
  mod: { display: DisplayMode; mode: ModMode; seconds: number };
  /** persisted camera choices (mode / orbit speed / direction; paused and framing are not) */
  camera: CameraPanelState;
  /** Participant View look and behaviour (content is NOT persisted: it always starts as Modified) */
  pv: { style: typeof DEFAULT_PARTICIPANT_STYLE; fit: boolean; hideCursor: boolean; camera: CameraPanelState };
  /** last used recording fields */
  rec: { participant: string; session: string; trial: string; condition: string; notes: string; root: string };
  /** Phase 2.7: protocol configuration, one-time camera default, orbit start angle */
  exp: { cfg: Partial<ProtocolConfig>; cameraInit: boolean; orbitStartDeg: number };
}
const STORE_KEY = 'avatar-motion-lab/settings/v1';
const defaults: Settings = {
  wsUrl: 'ws://127.0.0.1:8765', rootLock: false, boneLock: true, grid: true, axes: true, coords: { ...DEFAULT_COORDS },
  mod: { display: 'original', mode: 'fixed', seconds: 5 },
  camera: { ...DEFAULT_CAMERA_STATE },
  pv: { style: { ...DEFAULT_PARTICIPANT_STYLE }, fit: true, hideCursor: true, camera: { ...DEFAULT_CAMERA_STATE } },
  rec: { participant: 'P001', session: 'Session01', trial: 'Trial01', condition: '', notes: '', root: '' },
  exp: { cfg: {}, cameraInit: false, orbitStartDeg: 90 },
};
function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) { const p = JSON.parse(raw); return { ...defaults, ...p, coords: { ...DEFAULT_COORDS, ...p.coords }, mod: { ...defaults.mod, ...p.mod }, camera: { ...defaults.camera, ...p.camera },
      pv: { ...defaults.pv, ...p.pv, style: { ...defaults.pv.style, ...p.pv?.style }, camera: { ...defaults.pv.camera, ...p.pv?.camera } }, rec: { ...defaults.rec, ...p.rec }, exp: { ...defaults.exp, ...p.exp } }; }
  } catch { /* storage unavailable: use defaults */ }
  return { ...defaults, coords: { ...DEFAULT_COORDS }, mod: { ...defaults.mod }, camera: { ...defaults.camera },
    pv: { ...defaults.pv, style: { ...defaults.pv.style }, camera: { ...defaults.pv.camera } }, rec: { ...defaults.rec }, exp: { ...defaults.exp } };
}
const settings = loadSettings();
const saveSettings = () => { try { localStorage.setItem(STORE_KEY, JSON.stringify(settings)); } catch { /* ignore */ } };

// ---------------------------------------------------------------- application state
const sceneView = new SceneView($('viewport'));
const cameraCtl = new CameraController(sceneView);

// ---- Phase 2.6 shared objects: ONE hub (this window) owns the bridge connection, the modification and the recording
const participantRig = new CameraRig(); // authoritative camera of the Participant View (the preview shares it)
const previewScene = new ParticipantScene($('pv-preview'), participantRig);
let converter: PoseConverter | null = null;
let latestArrivalEpoch = 0;
let viewsStale = false;
let participantFramingKey = '';
// Phase 2.7 state (declared early: used by functions defined above their section)
let expMode: 'manual' | 'auto' = 'manual';
let trial: TrialCtx | null = null;
let runner: TrialRunner | null = null;
const pvState: ParticipantState = {
  version: Date.now(), content: 'modified', style: { ...settings.pv.style }, coords: { ...settings.coords }, names: null, parents: null,
  framing: null, fitToWindow: settings.pv.fit, hideCursor: settings.pv.hideCursor,
};
let model: SkeletonModel | null = null;
let viewOrig: SkeletonView | null = null;
let viewMod: SkeletonView | null = null;
const pipeline = new MotionPipeline();
let modInfo: ModInfo | null = null;
let displayMode: DisplayMode = settings.mod.display;
let hierarchy: HierarchyMsg | null = null;
let latest: FrameMsg | null = null;
let latestArrivalMs = 0;
let appliedSeq = -1;
let dirty = false;
let fitted = false;
let selected = -1;
let frameError = '';
let bvhRest: { name: string; h: BvhHierarchy } | null = null;
let bvhNotes: string[] = [];
let wsState: WsState = 'closed';
let wsDetail = '';
let status: StatusMsg | null = null;
let configDirty = false;
const bridgeErrors: string[] = [];
let parseErrors = 0;
let framesReceived = 0;
let lastRxMs = 0;
let lastSource: string = '';
const rxRate = new RateCounter(1000);
const renderRate = new RateCounter(1000);
const transportLat = new RollingStat(120); // bridge build -> browser receive (same-PC clocks)
const renderLat = new RollingStat(120);    // browser receive -> drawn

// ---------------------------------------------------------------- bridge client
const client = new BridgeClient({
  onWsState(s, detail) {
    const was = wsState;
    wsState = s; wsDetail = detail;
    if (s !== 'open') status = null;
    if (was === 'open' && s !== 'open') { recorder.onLinkLost(); if (runner?.running) runner.fail('bridge connection lost', performance.now()); }
    if (s === 'open' && was !== 'open') logEvent('system', 'bridge_connected', 'Bridge connected', client.url);
    paintStatus();
  },
  onHello(m) { fillConfig(m.config, true); },
  onStatus(m) {
    const prev = status?.state;
    status = m; if (!configDirty) fillConfig(m.config, false); paintStatus();
    recorder.onBridgeStatus(m.recording);
    if (prev !== undefined && prev !== m.state) logEvent('system', 'axis_state_changed', `Axis Studio: ${prev} -> ${m.state}`, m.state, { from: prev, to: m.state, message: m.message });
  },
  onHierarchy(m) { setHierarchy(m); },
  onFrame(m) {
    // Everything per motion frame happens HERE (a WebSocket event), not in requestAnimationFrame:
    // rendering may be throttled in a background window, motion modification and recording must not be.
    const now = performance.now();
    framesReceived++; lastRxMs = now; rxRate.tick(now);
    if (m.source !== lastSource) { lastSource = m.source; updateBanner(); }
    transportLat.push(Date.now() - m.tBridgeMs);
    latest = m; latestArrivalMs = now; latestArrivalEpoch = epochNow(); // newest wins for DRAWING; every frame is processed
    processFrame(m, now, true);
  },
  onRecMessage(m) {
    if (m.type === 'rec_summary') { summaryNote = m.ok ? `summary.csv を生成しました（${String(m.rows)} 行）` : `summary.csv の生成に失敗: ${String(m.error ?? '')}`; return; }
    recorder.onBridgeMessage(m); if (m.type === 'rec_opened' && !m.ok) recUiError(`フォルダを開けません: ${m.error ?? ''}`); },
  onBridgeError(m) { bridgeErrors.push(m.message); if (bridgeErrors.length > 3) bridgeErrors.shift(); },
  onParseError(e) { parseErrors++; bridgeErrors.push(`protocol: ${e}`); if (bridgeErrors.length > 3) bridgeErrors.shift(); },
});

function setHierarchy(m: HierarchyMsg): void {
  hierarchy = m;
  viewOrig?.dispose(); viewMod?.dispose();
  pipeline.trunk.clearBaseline(); // a baseline belongs to one skeleton / session
  model = new SkeletonModel(m.names, m.parents, m.rest);
  applyBvhRest();
  viewOrig = new SkeletonView(model, sceneView.subject, 'original');
  viewMod = new SkeletonView(model, sceneView.subject, 'modified');
  setOrientation();
  applyLayout();
  selected = -1; appliedSeq = -1; fitted = false; dirty = true; frameError = '';
  converter = new PoseConverter(m.names.length);
  if (recorder.recording) logEvent('system', 'hierarchy_changed', 'New skeleton definition received', String(m.names.length));
  pvState.names = [...m.names]; pvState.parents = [...m.parents]; pushParticipantState();
  const ul = $('joint-list');
  ul.innerHTML = '';
  m.names.forEach((name, i) => {
    const li = document.createElement('li');
    li.textContent = `${i} ${name}`;
    li.onclick = () => select(i);
    ul.appendChild(li);
  });
  $('joint-count').textContent = `(${m.names.length})`;
}

/** Use BVH-file offsets (if loaded) as the bone-length reference of the current skeleton. */
function applyBvhRest(): void {
  bvhNotes = [];
  const label = $('bvh-state');
  if (!bvhRest) { label.textContent = '未読込'; return; }
  if (!model) { label.textContent = `${bvhRest.name}: ${bvhRest.h.names.length}関節（ブリッジ接続後に適用）`; return; }
  const m = matchRestToHierarchy(bvhRest.h, model.names, model.parents);
  model.setRestOffsets(m.rest, 'bvh-file');
  if (m.missing.length) bvhNotes.push(`BVHに無い関節(${m.missing.length}): ${m.missing.slice(0, 8).join(', ')}${m.missing.length > 8 ? ' …' : ''}`);
  if (m.parentMismatch.length) bvhNotes.push(`親子関係の不一致(${m.parentMismatch.length}): ${m.parentMismatch.slice(0, 3).join('; ')}`);
  label.textContent = `${bvhRest.name}: ${bvhRest.h.names.length}関節 → ストリーム${model.n}関節に適用` +
    (bvhNotes.length ? '\n' + bvhNotes.join('\n') : '（全関節一致）');
  dirty = true; fitted = false;
}
const BVH_KEY = 'avatar-motion-lab/bvh-rest/v1';
try {
  const raw = localStorage.getItem(BVH_KEY);
  if (raw) {
    const p = JSON.parse(raw);
    bvhRest = { name: p.name, h: { names: p.names, parents: p.parents, offsets: Float32Array.from(p.offsets) } };
  }
} catch { /* ignore */ }
($('bvh-file') as HTMLInputElement).onchange = async (ev) => {
  const f = (ev.target as HTMLInputElement).files?.[0];
  if (!f) return;
  try {
    const h = parseBvhHierarchy(await f.text());
    bvhRest = { name: f.name, h };
    try {
      localStorage.setItem(BVH_KEY, JSON.stringify({ name: f.name, names: h.names, parents: h.parents, offsets: Array.from(h.offsets) }));
    } catch { /* storage unavailable: not persisted */ }
    applyBvhRest();
  } catch (e) {
    $('bvh-state').textContent = `読込失敗: ${(e as Error).message}`;
  }
};
$('bvh-clear').onclick = () => {
  bvhRest = null;
  try { localStorage.removeItem(BVH_KEY); } catch { /* ignore */ }
  if (model) { model.setRestOffsets(hierarchy?.rest ?? null, 'sdk-default'); dirty = true; fitted = false; }
  applyBvhRest();
};

function setOrientation(): void {
  viewOrig?.setSubjectOrientation(settings.coords);
  viewMod?.setSubjectOrientation(settings.coords);
}
function applyLayout(): void {
  const l = layoutFor(displayMode);
  if (viewOrig) { viewOrig.group.visible = l.originalVisible; viewOrig.group.position.set(l.originalX, 0, 0); }
  if (viewMod) { viewMod.group.visible = l.modifiedVisible; viewMod.group.position.set(l.modifiedX, 0, 0); }
  dirty = true; fitted = false;
}

function select(i: number): void {
  selected = i;
  viewOrig?.setSelected(i); viewMod?.setSelected(i);
  document.querySelectorAll('#joint-list li').forEach((li, k) => li.classList.toggle('sel', k === i));
}

// ---------------------------------------------------------------- render loop
function fitView(view: ViewName = 'front'): void {
  if (!model) return;
  const e = model.extent(settings.coords.upAxis);
  const h = Math.max(0.5, e.max - e.min);
  const centerY = (e.min + e.max) / 2;
  const extra = layoutFor(displayMode).extraHalfWidth;
  // Camera framing defaults (whole body / both bodies in view). Measured once per fit, NOT per frame,
  // so the orbit centre and look-at never follow the pelvis or upper-body motion.
  cameraCtl.rig.setDefaults(defaultFraming(h, centerY, extra, sceneView.camera.fov, sceneView.camera.aspect));
  if (cameraCtl.mode === 'manual') sceneView.setView(view, h, centerY, extra);
  else cameraCtl.applyRig();
  // Participant camera: independent of the experimenter's display mode / preview; re-framed only when the skeleton or coordinates change.
  const key = `${model.n}|${settings.coords.upAxis}|${settings.coords.unit}|${settings.coords.handedness}`;
  pvState.framing = { bodyHeight: h, centerY };
  if (key !== participantFramingKey) {
    participantFramingKey = key;
    participantRig.setDefaults(defaultFraming(h, centerY, 0, 45, 16 / 9));
    pushParticipantCamera();
  }
  pushParticipantState();
}

/** Motion Input -> Modifier -> Output for one frame; feeds the previews, the Participant View and the recorder. */
function processFrame(m: FrameMsg, nowPerf: number, isNewFrame: boolean): void {
  if (!model || !viewOrig || !viewMod) return;
  if (runner?.running) { runner.update(nowPerf); expWatchdog(nowPerf); } // trial time -> commanded offset + display, BEFORE this frame is modified
  try {
    // Motion Input: measured pose (never modified below)
    model.prepare(m.pos, m.rot, { coords: settings.coords, rootLock: settings.rootLock, lockBoneLengths: settings.boneLock });
    model.solve(model.localQuat, model.worldPos, model.worldQuat);
    // Motion Modifier -> Motion Output: separate buffer, same root / offsets
    pipeline.process(model, nowPerf, isNewFrame);
    modInfo = pipeline.trunk.info;
    model.solve(pipeline.modifiedLocalQuat, model.modifiedPos, model.modifiedQuat);
    frameError = '';
    appliedSeq = m.seq;
    viewsStale = true;
    if (!fitted) { fitView('front'); fitted = true; }
    watchBaseline();
    publishPose(m);
    if (isNewFrame) {
      if (recorder.recording || expMode === 'auto') frameMetrics();
      if (recorder.recording) recordFrame(m);
      expMonitorFrame(nowPerf);
    }
  } catch (e) {
    frameError = (e as Error).message + ' (waiting for a matching hierarchy message)';
    appliedSeq = m.seq;
  }
}

function loop(now: number): void {
  requestAnimationFrame(loop);
  renderRate.tick(now);
  if (dirty && latest) { // a setting changed: recompute the newest frame with it (no new data needed)
    processFrame(latest, now, false);
    dirty = false;
  }
  if (viewsStale && model && viewOrig && viewMod) {
    if (viewOrig.group.visible) viewOrig.update();
    if (viewMod.group.visible) viewMod.update();
    renderLat.push(now - latestArrivalMs);
    viewsStale = false;
    $('empty').hidden = true;
  }
  cameraCtl.tick(now);   // camera only: independent of the motion data / pipeline above
  cameraPanel.paint(now);
  pvCameraPanel.paint(now);
  paintExperiment(now);
  sceneView.render();
  previewScene.frame(epochNow()); // what the participant sees (same code as the Participant View window)
}
requestAnimationFrame(loop);

// ---------------------------------------------------------------- UI: status / config
const cls = (l: Label) => `badge ${l.level}`;
function paintStatus(): void {
  const ws = wsStatusLabel(wsState, wsDetail);
  $('ws-state').className = cls(ws); $('ws-state').textContent = ws.text;
  const ax = axisStatusLabel(wsState, status);
  $('axis-state').className = cls(ax); $('axis-state').textContent = ax.text;
  $('axis-hint').textContent = status?.hint || (status?.state === 'error' ? status.message : '');
  updateBanner();
}
function updateBanner(): void {
  const b = $('banner');
  const sim = status?.source === 'simulated' || lastSource === 'simulated';
  b.hidden = !sim;
  b.textContent = 'SIMULATED DATA — シミュレーションのテストデータです（Axis Studioの実機データではありません）';
}
function fillConfig(c: BridgeConfig, force: boolean): void {
  if (!force && configDirty) return;
  ($('cfg-source') as HTMLSelectElement).value = c.source;
  ($('cfg-transport') as HTMLSelectElement).value = c.transport;
  ($('cfg-ip') as HTMLInputElement).value = c.axis_ip;
  ($('cfg-port') as HTMLInputElement).value = String(c.axis_port);
  ($('cfg-rot') as HTMLSelectElement).value = c.bvh_rotation;
  ($('cfg-trans') as HTMLSelectElement).value = c.bvh_transformation ?? 'default';
  configDirty = false;
}
function readConfig(): Partial<BridgeConfig> {
  return {
    source: ($('cfg-source') as HTMLSelectElement).value as BridgeConfig['source'],
    transport: ($('cfg-transport') as HTMLSelectElement).value as BridgeConfig['transport'],
    axis_ip: ($('cfg-ip') as HTMLInputElement).value.trim(),
    axis_port: Number(($('cfg-port') as HTMLInputElement).value),
    bvh_rotation: ($('cfg-rot') as HTMLSelectElement).value,
    bvh_transformation: ($('cfg-trans') as HTMLSelectElement).value as BridgeConfig['bvh_transformation'],
  };
}
for (const id of ['cfg-source', 'cfg-transport', 'cfg-ip', 'cfg-port', 'cfg-rot', 'cfg-trans']) {
  $(id).addEventListener('input', () => { configDirty = true; });
}
function applyConfig(persist: boolean): void {
  if (!client.configure(readConfig(), persist)) { bridgeErrors.push('bridge not connected'); return; }
  configDirty = false;
  latest = null; appliedSeq = -1; framesReceived = 0; rxRate.reset(); transportLat.reset(); renderLat.reset(); lastSource = '';
}
$('cfg-apply').onclick = () => applyConfig(false);
$('cfg-save').onclick = () => applyConfig(true);
$('cfg-stop').onclick = () => { client.send({ type: 'disconnect' }); };
$('ws-connect').onclick = () => { settings.wsUrl = ($('ws-url') as HTMLInputElement).value.trim(); saveSettings(); client.connect(settings.wsUrl); };
$('ws-disconnect').onclick = () => client.disconnect();

// ---------------------------------------------------------------- UI: display
const bind = (id: string, get: () => boolean, set: (v: boolean) => void) => {
  const el = $(id) as HTMLInputElement;
  el.checked = get();
  el.onchange = () => { set(el.checked); saveSettings(); dirty = true; applyHelpers(); };
};
const applyHelpers = () => sceneView.setHelpers(settings.grid, settings.axes);
bind('opt-rootlock', () => settings.rootLock, (v) => { settings.rootLock = v; logEvent('auto', 'root_lock_changed', 'Root Lock', v ? '1' : '0'); });
bind('opt-bonelock', () => settings.boneLock, (v) => { settings.boneLock = v; });
bind('opt-grid', () => settings.grid, (v) => { settings.grid = v; });
bind('opt-axes', () => settings.axes, (v) => { settings.axes = v; });
applyHelpers();
// Existing view buttons: in Manual mode they place the OrbitControls camera as before; in the other
// modes they select the matching fixed azimuth (smooth move), so they stay useful everywhere.
const VIEW_AZIMUTH: Record<ViewName, number> = { front: 0, right: 90, back: 180, left: 270, oblique: 321 };
document.querySelectorAll<HTMLButtonElement>('button[data-view]').forEach((b) => {
  b.onclick = () => {
    const v = b.dataset.view as ViewName;
    if (cameraCtl.mode === 'manual') { fitView(v); return; }
    cameraPanelSetMode('fixed');
    cameraCtl.rig.moveTo(VIEW_AZIMUTH[v]);
  };
});
$('view-fit').onclick = () => {
  if (cameraCtl.mode === 'manual') fitView('front');
  else { cameraCtl.rig.resetFraming(); cameraCtl.applyRig(); }
};

const coordInputs: [string, (v: string) => void, string][] = [
  ['co-up', (v) => { settings.coords.upAxis = v as 'y' | 'z'; }, settings.coords.upAxis],
  ['co-hand', (v) => { settings.coords.handedness = v as 'right' | 'left'; }, settings.coords.handedness],
  ['co-yaw', (v) => { settings.coords.yawDeg = Number(v); }, String(settings.coords.yawDeg)],
  ['co-unit', (v) => { settings.coords.unit = v as 'cm' | 'm'; }, settings.coords.unit],
];
for (const [id, set, init] of coordInputs) {
  const el = $(id) as HTMLSelectElement;
  el.value = init;
  el.onchange = () => {
    set(el.value); saveSettings(); setOrientation(); dirty = true; fitted = false;
  };
}
$('rest-reset').onclick = () => { model?.resetRest(); dirty = true; };
($('ws-url') as HTMLInputElement).value = settings.wsUrl;

// ---------------------------------------------------------------- UI: motion modification (Phase 2)
const motionPanel = initMotionPanel(pipeline.trunk, { display: settings.mod.display, mode: settings.mod.mode, seconds: settings.mod.seconds }, {
  onDisplay(m) { const from = displayMode; displayMode = m; applyLayout(); logEvent('auto', 'experimenter_display_mode_changed', 'Experimenter display mode', m, { from, to: m }); },
  onParams() { onModParams(); },
  onEnabled(v) { onModEnabled(v); },
  onPersist(p) { settings.mod = { ...p }; saveSettings(); },
});

// ---------------------------------------------------------------- Phase 2.6: events, Participant View, recording
const recorder = new RecordingSession({ send: (o) => client.send(o), bufferedAmount: () => client.bufferedAmount });
function logEvent(source: 'user' | 'auto' | 'system', type: string, label = '', value = '', details?: unknown) {
  return recorder.addEvent({ source, type, label, value, details });
}
const debTimers = new Map<string, ReturnType<typeof setTimeout>>();
function debounced(key: string, ms: number, fn: () => void): void {
  const t = debTimers.get(key); if (t) clearTimeout(t);
  debTimers.set(key, setTimeout(() => { debTimers.delete(key); fn(); }, ms));
}

// ---- automatic events: motion modification
let lastParams = { ...pipeline.trunk.params };
function onModParams(): void {
  dirty = true;
  debounced('mod-params', 250, () => { // slider drags are logged when they settle; the per-frame mod_* columns hold the exact time course
    const p = pipeline.trunk.params, o = lastParams;
    if (p.mode !== o.mode) logEvent('auto', 'modification_mode_changed', 'Modification mode', p.mode, { from: o.mode, to: p.mode });
    if (p.offsetDeg !== o.offsetDeg) logEvent('auto', 'modification_param_changed', 'trunk lean offset [deg]', String(p.offsetDeg), { param: 'offset_deg', from: o.offsetDeg, to: p.offsetDeg });
    if (p.gain !== o.gain) logEvent('auto', 'modification_param_changed', 'gain', String(p.gain), { param: 'gain', from: o.gain, to: p.gain });
    lastParams = { ...p };
  });
  watchBaseline();
}
function onModEnabled(on: boolean): void {
  logEvent('auto', on ? 'modification_enabled' : 'modification_disabled', on ? 'Modification enabled' : 'Modification disabled', on ? '1' : '0');
}
let blWasCapturing = false;
let blLast: unknown = null;
function watchBaseline(): void {
  const t = pipeline.trunk;
  if (t.capturing && !blWasCapturing) logEvent('auto', 'baseline_capture_started', 'Baseline capture started', String(settings.mod.seconds), { duration_s: settings.mod.seconds });
  if (t.baseline && t.baseline !== blLast) {
    const b = t.baseline;
    logEvent('auto', 'baseline_captured', 'Baseline captured', b.meanDeg.toFixed(4), { mean_deg: b.meanDeg, std_deg: b.stdDeg, min_deg: b.minDeg, max_deg: b.maxDeg, samples: b.samples, duration_ms: b.durationMs });
  } else if (!t.baseline && blLast) logEvent('auto', 'baseline_cleared', 'Baseline cleared');
  blWasCapturing = t.capturing;
  blLast = t.baseline;
}

// ---- Participant View: link, state, camera
const hubLink = new HubLink({
  onHello() { pushParticipantState(); pushParticipantCamera(); if (latest) publishPose(latest); },
  onConnectionChange(connected, why) {
    logEvent('system', connected ? 'participant_view_connected' : 'participant_view_disconnected', connected ? 'Participant View connected' : 'Participant View disconnected', why);
    paintParticipant();
  },
  onRenders(rows) { recorder.addRenderReports(rows); confirmRenders(rows); },
  onHeartbeat(hb) {
    if (hb.stateVersion !== pvState.version && performance.now() - lastStateResend > 500) { lastStateResend = performance.now(); pushParticipantState(); pushParticipantCamera(); }
  },
});
let lastStateResend = 0;
function pushParticipantState(): void {
  pvState.version = Math.max(pvState.version + 1, Date.now());
  pvState.coords = { ...settings.coords };
  hubLink.send({ t: 'state', state: pvState });
  previewScene.applyState(pvState);
}
function pushParticipantCamera(): void {
  participantRig.advanceTo(epochNow());
  hubLink.send({ t: 'camera', cam: participantRig.snapshot() });
}
setInterval(() => { hubLink.poll(); if (hubLink.status.connected) pushParticipantCamera(); }, 2000); // light re-sync; both windows evolve identically in between
function publishPose(m: FrameMsg): void {
  if (!model) return;
  const c = pvState.content;
  const pos = c === 'original' ? model.worldPos : c === 'modified' ? model.modifiedPos : null;
  const t = epochNow();
  previewScene.setPose(m.seq, t, pos);
  if (pos && hubLink.status.connected) hubLink.send({ t: 'pose', frameId: m.seq, epochMs: t, pos }); // structured clone = a copy; the receiver keeps only the newest
}

const pvTarget: CameraTarget = { rig: participantRig, setMode: (m) => participantRig.setMode(m === 'manual' ? 'auto' : m), applyRig: () => undefined };
{
  // The Participant Camera panel is a copy of the experimenter camera panel (same controls, ids prefixed "pcam-"), minus Manual mode.
  const clone = $('cam-panel').cloneNode(true) as HTMLElement;
  clone.querySelectorAll('[id]').forEach((el) => { el.id = el.id.replace(/^cam-/, 'pcam-'); });
  clone.id = 'pcam-panel';
  clone.querySelector('h2')!.innerHTML = 'Participant Camera Control <small>被験者ビューのカメラ</small>';
  clone.querySelector('option[value="manual"]')?.remove();
  const last = clone.lastElementChild;
  if (last?.classList.contains('hint')) last.remove(); // the "O key" hint belongs to the experimenter camera
  $('pcam-host').replaceWith(clone);
}
const pvCameraPanel = initCameraPanel(pvTarget, { ...settings.pv.camera, mode: settings.pv.camera.mode === 'manual' ? 'auto' : settings.pv.camera.mode }, (c) => { settings.pv.camera = { ...c }; saveSettings(); }, {
  prefix: 'pcam-',
  before: () => participantRig.advanceTo(epochNow()),
  onChange(what, value) {
    pushParticipantCamera();
    if (what === 'mode') logEvent('auto', 'camera_mode_changed', 'Participant camera mode', String(value), { camera: 'participant', mode: value });
    else debounced(`pcam-${what}`, 250, () => logEvent('auto', 'participant_camera_changed', what, String(value ?? ''), { camera: 'participant', what, value, azimuth_deg: participantRig.azimuthDeg }));
  },
});

// ---- Participant View control UI
let pvWindow: Window | null = null;
const pvEl = {
  content: $('pv-content') as HTMLSelectElement, bg: $('pv-bg') as HTMLInputElement, joint: $('pv-joint') as HTMLInputElement, bone: $('pv-bone') as HTMLInputElement,
  js: $('pv-joint-scale') as HTMLInputElement, bs: $('pv-bone-scale') as HTMLInputElement, fit: $('pv-fit') as HTMLInputElement, cursor: $('pv-hidecursor') as HTMLInputElement,
};
let blankPrev: ParticipantContent = 'modified';
function setContent(c: ParticipantContent, by: 'user' | 'protocol' = 'user'): void {
  if (c === pvState.content) return;
  if (by === 'user' && trialBusy) return; // locked during a trial
  const from = pvState.content;
  if (c !== 'blank') blankPrev = c; else if (from !== 'blank') blankPrev = from;
  pvState.content = c;
  pvEl.content.value = c;
  $('qb-blank').textContent = c === 'blank' ? 'Blank 解除' : 'Blank Screen';
  pushParticipantState();
  if (latest) publishPose(latest);
  logEvent('auto', 'participant_content_changed', 'Participant View content', c, { from, to: c, by });
}
pvEl.content.value = pvState.content;
pvEl.content.onchange = () => setContent(pvEl.content.value as ParticipantContent);
$('qb-blank').onclick = () => setContent(pvState.content === 'blank' ? blankPrev : 'blank');
const styleChanged = () => {
  settings.pv.style = { ...pvState.style }; saveSettings(); pushParticipantState();
  $('pv-joint-scale-val').textContent = `×${pvState.style.jointScale.toFixed(1)}`; $('pv-bone-scale-val').textContent = `×${pvState.style.boneScale.toFixed(1)}`;
  debounced('pv-style', 400, () => logEvent('auto', 'participant_style_changed', 'Participant View style', '', { ...pvState.style }));
};
pvEl.bg.value = pvState.style.background; pvEl.joint.value = pvState.style.jointColor; pvEl.bone.value = pvState.style.boneColor;
pvEl.js.value = String(pvState.style.jointScale); pvEl.bs.value = String(pvState.style.boneScale);
pvEl.fit.checked = pvState.fitToWindow; pvEl.cursor.checked = pvState.hideCursor;
$('pv-joint-scale-val').textContent = `×${pvState.style.jointScale.toFixed(1)}`; $('pv-bone-scale-val').textContent = `×${pvState.style.boneScale.toFixed(1)}`;
pvEl.bg.oninput = () => { pvState.style.background = pvEl.bg.value; styleChanged(); };
pvEl.joint.oninput = () => { pvState.style.jointColor = pvEl.joint.value; styleChanged(); };
pvEl.bone.oninput = () => { pvState.style.boneColor = pvEl.bone.value; styleChanged(); };
pvEl.js.oninput = () => { pvState.style.jointScale = Number(pvEl.js.value); styleChanged(); };
pvEl.bs.oninput = () => { pvState.style.boneScale = Number(pvEl.bs.value); styleChanged(); };
pvEl.fit.onchange = () => { pvState.fitToWindow = pvEl.fit.checked; settings.pv.fit = pvEl.fit.checked; saveSettings(); pushParticipantState(); };
pvEl.cursor.onchange = () => { pvState.hideCursor = pvEl.cursor.checked; settings.pv.hideCursor = pvEl.cursor.checked; saveSettings(); pushParticipantState(); };

async function openParticipantView(secondary: boolean): Promise<void> {
  const url = new URL('participant.html', location.href).toString();
  let features = 'popup=yes,width=1280,height=720';
  if (secondary) {
    try { // Window Management API: needs the user's permission; fall back to manual placement otherwise
      const d = await (window as unknown as { getScreenDetails(): Promise<{ screens: { isPrimary: boolean; availLeft: number; availTop: number; availWidth: number; availHeight: number }[] }> }).getScreenDetails();
      const other = d.screens.find((x) => !x.isPrimary);
      if (other) features = `popup=yes,left=${other.availLeft},top=${other.availTop},width=${other.availWidth},height=${other.availHeight}`;
      else $('pv-info').textContent = '拡張ディスプレイが見つかりません（通常のウィンドウで開きます）。';
    } catch { $('pv-info').textContent = 'ディスプレイ配置の許可が得られませんでした。ウィンドウを手動で拡張ディスプレイへ移動してください。'; }
  }
  pvWindow = window.open(url, 'avatar-motion-lab-participant', features); // a named window: pressing again focuses the same window
  if (!pvWindow) $('pv-info').textContent = 'ポップアップがブロックされました。ブラウザのポップアップ許可を有効にして再度押してください。';
}
$('pv-open').onclick = () => { void openParticipantView(false); };
$('pv-open-secondary').onclick = () => { void openParticipantView(true); };

function paintParticipant(): void {
  const st = hubLink.status, now = epochNow();
  const badge = $('pv-state');
  if (st.connected) {
    const age = st.lastResponseEpochMs ? (now - st.lastResponseEpochMs) / 1000 : null;
    badge.className = 'badge ok';
    badge.textContent = `接続中${st.visibility === 'hidden' ? '（ウィンドウ非表示・描画停止中）' : ''}${st.windowCount > 1 ? ` ※${st.windowCount}ウィンドウ` : ''}`;
    $('pv-info').textContent = `描画FPS ${st.fps === null ? '-' : st.fps.toFixed(0)} / ${st.width ?? '-'}×${st.height ?? '-'} / 全画面: ${st.fullscreen ? 'はい' : 'いいえ'}\n最終応答: ${age === null ? '-' : age.toFixed(1)} 秒前 / 表示中フレームID: ${st.lastFrameId ?? '-'}`;
    if (st.width && st.height) ($('pv-preview') as HTMLElement).style.aspectRatio = `${st.width} / ${st.height}`;
  } else {
    badge.className = 'badge warn';
    badge.textContent = st.lastResponseEpochMs ? '切断（被験者ウィンドウからの応答なし）' : '未接続';
    if (!$('pv-info').textContent?.startsWith('ポップアップ') && !$('pv-info').textContent?.startsWith('ディスプレイ')) {
      $('pv-info').textContent = st.lastResponseEpochMs ? `最終応答: ${((now - st.lastResponseEpochMs) / 1000).toFixed(0)} 秒前（記録・動作改変は継続）` : 'Open Participant View で被験者ウィンドウを開きます。';
    }
  }
}

// ---- recording
const R = {
  participant: $('rec-participant') as HTMLInputElement, session: $('rec-session') as HTMLInputElement, trial: $('rec-trial') as HTMLInputElement,
  condition: $('rec-condition') as HTMLInputElement, notes: $('rec-notes') as HTMLTextAreaElement, root: $('rec-root') as HTMLInputElement,
  start: $('rec-start') as HTMLButtonElement, stop: $('rec-stop') as HTMLButtonElement, qbRec: $('qb-rec') as HTMLButtonElement,
};
for (const k of ['participant', 'session', 'trial', 'condition', 'notes', 'root'] as const) {
  R[k].value = settings.rec[k];
  R[k].addEventListener('input', () => { settings.rec[k] = R[k].value; saveSettings(); });
}
function recUiError(msg: string): void {
  const el = $('rec-error');
  el.hidden = !msg; el.textContent = msg; el.style.color = 'var(--bad)';
}
let wakeLock: { release(): Promise<void> } | null = null;
async function acquireWakeLock(): Promise<void> {
  try { wakeLock = await (navigator as unknown as { wakeLock?: { request(t: string): Promise<{ release(): Promise<void> }> } }).wakeLock?.request('screen') ?? null; } catch { wakeLock = null; }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && recorder.recording) void acquireWakeLock(); });

const presentationState = (): PresentationState => ({
  participantConnected: hubLink.status.connected, content: pvState.content, skeletonVisible: pvState.content !== 'blank', rootLock: settings.rootLock,
  cameraMode: participantRig.mode, azimuthDeg: participantRig.azimuthDeg, elevationDeg: participantRig.elevationDeg, distanceM: participantRig.distance,
  lookAtHeightM: participantRig.lookAtHeight, orbitSpeedDps: participantRig.speedDegPerSec, orbitDirection: participantRig.direction, orbitPaused: participantRig.paused,
});

/** Scene-frame poses, anatomical metrics and per-joint modification deltas of the current frame (recording + experiment monitor). */
function frameMetrics(): void {
  if (!model || !converter || converter.n !== model.n) return;
  const rig = resolveMetricRig(model.names, model.parents, model.usedPos);
  converter.update(model, pipeline.modifiedLocalQuat, settings.coords, rig.ok ? rig.rig : null);
}
let recNamesKey = '';
let skeletonChangeLogged = false;
function recordFrame(m: FrameMsg): void {
  if (!recorder.recording || !model || !converter || converter.n !== model.n) return;
  if (model.names.join('|') !== recNamesKey) { // the skeleton changed during the recording: the CSV columns would not match
    if (!skeletonChangeLogged) { skeletonChangeLogged = true; logEvent('system', 'skeleton_changed', 'Skeleton differs from the one recorded: frames are NOT written until it matches again'); }
    return;
  }
  skeletonChangeLogged = false;
  const obs = recorder.observeFrame(m.seq);
  if (!obs.accept) return;
  participantRig.advanceTo(epochNow()); // camera angle at the moment this frame is processed
  const info = pipeline.trunk.info, prm = pipeline.trunk.params;
  recorder.addFrame({
    frameId: m.seq, tBridgeMs: m.tBridgeMs, receivedEpochMs: latestArrivalEpoch, elapsedMs: m.tBridgeMs - recorder.startEpochMs, postureTime: m.postureTime,
    missedBefore: obs.missedBefore, presentation: presentationState(), original: converter.original(model), modified: converter.modified(pipeline.modifiedLocalQuat),
    mod: { enabled: info.enabled, mode: prm.mode, gain: prm.gain, baselineDeg: info.baselineDeg, targetOffsetDeg: prm.offsetDeg, targetDeltaDeg: info.targetDeltaDeg,
      appliedDeltaDeg: info.deltaDeg, clamped: info.clamped, phase: 'static', ok: info.ok },
    modDeltaDeg: converter.modDelta,
    experiment: experimentColumns(info, prm),
  });
}

/** The experiment block of a motion row (trial time / phase / offsets / visibility), evaluated at this frame's processing time. */
function experimentColumns(info: typeof pipeline.trunk.info, prm: typeof pipeline.trunk.params) {
  const base = { appliedOffsetDeg: info.enabled ? prm.offsetDeg : 0, modificationMode: prm.mode, modificationEnabled: info.enabled,
    baselineReferenceDeg: prm.mode === 'baseline' ? info.baselineDeg : null, avatarVisible: pvState.content !== 'blank', participantDisplayMode: pvState.content };
  const c = trial;
  if (!c) return { ...base, conditionId: null, trialElapsedMs: null, phase: null, phaseElapsedMs: null, phaseRemainingMs: null, targetOffsetDeg: null, postHoldMode: null };
  const el = performance.now() - c.t0Perf;
  const st = evaluate(c.cfg, c.cond, el);
  return { ...base, conditionId: c.cond, trialElapsedMs: el, phase: String(st.phase), phaseElapsedMs: st.phaseElapsedMs, phaseRemainingMs: st.phaseRemainingMs, targetOffsetDeg: c.target, postHoldMode: c.cfg.postHoldMode };
}

async function startRecording(): Promise<void> {
  if (recorder.state !== 'idle') return;
  recUiError('');
  if (!model || !hierarchy) { recUiError('骨格データをまだ受信していません（Axis Studio / ブリッジの接続を確認）'); return; }
  if (wsState !== 'open') { recUiError('ブリッジに接続されていません'); return; }
  const f = { participant: R.participant.value.trim(), session: R.session.value.trim(), trial: R.trial.value.trim(), condition: R.condition.value.trim(), notes: R.notes.value.trim(), root: R.root.value.trim() };
  if (!f.participant) { recUiError('Participant ID を入力してください（氏名ではなく匿名ID）'); return; }
  const metadata = {
    data_source: status?.source ?? lastSource ?? 'unknown', simulated: (status?.source ?? lastSource) === 'simulated',
    skeleton: { avatar_name: hierarchy.avatarName, joint_names: hierarchy.names, parents: hierarchy.parents, rest_offset_source: model.restSource },
    coordinate_system: { recorded_frame: 'scene frame: right-handed, +Y up, metres; configured up-axis fix and yaw correction applied', input_up_axis: settings.coords.upAxis, input_handedness: settings.coords.handedness, input_unit: settings.coords.unit, yaw_correction_deg: settings.coords.yawDeg },
    modification_at_start: { ...pipeline.snapshot(), experimenter_display_mode: displayMode },
    camera_at_start: { participant: participantRig.snapshot(), experimenter: cameraCtl.rig.snapshot() },
    participant_view_at_start: { content: pvState.content, style: pvState.style, fit_to_window: pvState.fitToWindow, hide_cursor: pvState.hideCursor, connected: hubLink.status.connected },
    root_lock: settings.rootLock, bone_length_lock: settings.boneLock,
    bridge: { version: status?.bridge, config: status?.config, axis_state: status?.state },
    browser: { user_agent: navigator.userAgent, time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone },
  };
  R.start.disabled = R.qbRec.disabled = true;
  const r = await recorder.start({ ...f, names: hierarchy.names, metadata });
  if (!r.ok) { recUiError(`記録を開始できません: ${r.error ?? ''}`); R.start.disabled = R.qbRec.disabled = false; return; }
  for (const k of ['participant', 'session', 'trial', 'condition', 'root'] as const) R[k].disabled = true;
  void acquireWakeLock();
  recNamesKey = hierarchy.names.join('|'); skeletonChangeLogged = false;
  lastParams = { ...pipeline.trunk.params }; blLast = pipeline.trunk.baseline; blWasCapturing = pipeline.trunk.capturing;
  logEvent('system', 'recording_start', 'Recording started', f.trial, { participant: f.participant, session: f.session, trial: f.trial, condition: f.condition,
    modification: pipeline.snapshot(), participant_content: pvState.content, participant_camera: participantRig.snapshot(), root_lock: settings.rootLock });
  paintRecording();
}
async function stopRecording(): Promise<void> {
  if (!recorder.recording) return;
  R.stop.disabled = true; R.qbRec.disabled = true;
  const r = await recorder.stop('stopped_by_user');
  for (const k of ['participant', 'session', 'trial', 'condition', 'root'] as const) R[k].disabled = false;
  void wakeLock?.release(); wakeLock = null;
  if (!r.ok || !r.completed) recUiError(`記録は終了しましたが問題があります: ${r.error ?? '正常終了を確認できません'}`);
  else recUiError('');
  paintRecording();
}
R.start.onclick = () => { void startRecording(); };
R.stop.onclick = () => { void stopRecording(); };
R.qbRec.onclick = () => { void (recorder.recording ? stopRecording() : startRecording()); };
$('rec-open').onclick = () => { if (!client.send({ type: 'rec_open' })) recUiError('ブリッジに接続されていません'); };

const fmtBytes = (n: number) => (n > 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${(n / 1e3).toFixed(0)} KB`);
const fmtElapsed = (ms: number) => { const s = ms / 1000; return `${String(Math.floor(s / 60)).padStart(2, '0')}:${(s % 60).toFixed(1).padStart(4, '0')}`; };
function paintRecording(): void {
  const on = recorder.recording;
  for (const id of ['rec-ind', 'qb-ind']) { const el = $(id); el.className = on ? 'ind on' : 'ind'; el.textContent = on ? '● REC' : recorder.state === 'idle' ? '■ STOPPED' : `… ${recorder.state}`; }
  for (const id of ['rec-elapsed', 'qb-elapsed']) $(id).textContent = fmtElapsed(recorder.elapsedMs);
  R.start.disabled = recorder.state !== 'idle' || trialBusy; R.stop.disabled = !on || trialBusy;
  R.qbRec.textContent = on ? 'Stop Recording' : 'Start Recording'; R.qbRec.disabled = recorder.state === 'starting' || recorder.state === 'stopping' || trialBusy;
  if (recorder.error && !on) recUiError(recorder.error);
  const b = recorder.bridge;
  let write = '-';
  if (on) write = b ? (b.error ? `ERROR: ${b.error}` : recorder.backlog ? 'WARNING: 書き込みが追いついていません' : b.warnings.length ? `OK（注意: ${b.warnings.join(', ')}）` : 'OK') : '待機中';
  const fpsNow = on ? recorder.fps.rate(epochNow()) : 0;
  $('rec-stats').textContent = on || recorder.frames > 0 ?
    `記録フレーム: ${recorder.frames}   記録FPS: ${fpsNow.toFixed(1)}   描画FPS: ${renderRate.rate(performance.now()).toFixed(0)}\n` +
    `データ欠損: ${recorder.seq.missed} フレーム（重複 ${recorder.seq.duplicates} / ID巻戻り ${recorder.seq.resets}）\n` +
    `イベント: ${recorder.events}   被験者描画行: ${recorder.presentationRows}\n` +
    `保存先: ${recorder.path || '-'}\n` +
    `書込み状態: ${write}` + (b ? `\n  実書込 original ${b.rows['original_motion.csv'] ?? 0} 行 / ${fmtBytes(b.bytes['original_motion.csv'] ?? 0)}、modified ${b.rows['modified_motion.csv'] ?? 0} 行、キュー ${fmtBytes(b.queued)}、空き ${b.freeBytes === null ? '-' : fmtBytes(b.freeBytes)}、破棄 ${b.dropped} 行` : '') +
    (on && document.visibilityState === 'hidden' ? '\n実験者ウィンドウは非表示: 描画は停止中ですが、改変・記録はデータ受信イベントで継続しています。' : '') : '（未記録）';
  $('ev-recent').textContent = recorder.recent.length ? recorder.recent.map((e) => `${fmtElapsed(e.elapsedMs)} #${e.frameId ?? '-'} [${e.source}] ${e.type}${e.label ? ' – ' + e.label : ''}${e.value ? ' = ' + e.value : ''}`).join('\n') : '（記録中のみ保存されます）';
}
window.addEventListener('beforeunload', (e) => { if (recorder.recording) { e.preventDefault(); e.returnValue = ''; } });

// ---- event markers
const MARKERS = ['Baseline Start', 'Baseline End', 'Modification Start', 'Ramp Start', 'Ramp End', 'Hold Start', 'Hold End', 'Recovery Start', 'Recovery End', 'Participant Noticed Modification', 'Trial End'];
function addMarker(label: string, custom = ''): void {
  const type = label === 'Custom Marker' ? 'custom_marker' : label === 'Participant Noticed Modification' ? 'PARTICIPANT_NOTICED_MODIFICATION' : 'marker';
  const ev = logEvent('user', type, label, custom, type === 'PARTICIPANT_NOTICED_MODIFICATION' ? { note: 'time the EXPERIMENTER recognised / entered it, not necessarily when the participant noticed' } : undefined);
  if (!ev) recUiError('記録中ではないため、マーカーは保存されません（Start Recording を押してください）');
  paintRecording();
}
{
  const box = $('ev-presets');
  const sel = $('qb-marker') as HTMLSelectElement;
  for (const label of MARKERS) {
    const b = document.createElement('button'); b.textContent = label; b.onclick = () => addMarker(label); box.appendChild(b);
    const o = document.createElement('option'); o.value = label; o.textContent = label; sel.appendChild(o);
  }
  const co = document.createElement('option'); co.value = 'Custom Marker'; co.textContent = 'Custom Marker'; sel.appendChild(co);
  $('qb-marker-add').onclick = () => addMarker(sel.value, sel.value === 'Custom Marker' ? ($('ev-custom') as HTMLInputElement).value : '');
  const add = () => { const i = $('ev-custom') as HTMLInputElement; addMarker('Custom Marker', i.value.trim()); i.value = ''; };
  $('ev-custom-add').onclick = add;
  $('ev-custom').addEventListener('keydown', (e) => { if ((e as KeyboardEvent).key === 'Enter') add(); });
}
setInterval(paintRecording, 250);
setInterval(paintParticipant, 500);
// background flush for leftovers; the normal path is driven by incoming frames (see RecordingSession)

// ---------------------------------------------------------------- UI: camera control (Phase 2.5)
const cameraPanel = initCameraPanel(cameraCtl, settings.camera, (c) => { settings.camera = { ...c }; saveSettings(); }, {
  prefix: 'cam-',
  onChange(what, value) {
    if (what === 'mode') logEvent('auto', 'camera_mode_changed', 'Experimenter camera mode', String(value), { camera: 'experimenter', mode: value });
  },
});
function cameraPanelSetMode(m: 'auto' | 'fixed' | 'manual'): void {
  const sel = $('cam-mode') as HTMLSelectElement;
  sel.value = m; sel.dispatchEvent(new Event('change'));
}

// ---------------------------------------------------------------- Phase 2.7: automated experiment protocol
// The protocol is a pure function of the trial time (src/experiment/protocol.ts) evaluated by TrialRunner. It is driven by
// (1) every motion frame (a WebSocket event) and (2) a timer as a fallback; it uses performance.now() (monotonic) only.
const X = {
  mode: $('exp-mode') as HTMLSelectElement, box: $('exp-auto-box'), participant: $('exp-participant') as HTMLInputElement, session: $('exp-session') as HTMLInputElement,
  order: $('exp-order') as HTMLSelectElement, kind: $('exp-kind') as HTMLSelectElement, method: $('exp-method') as HTMLSelectElement, gain: $('exp-gain') as HTMLInputElement,
  fwd: $('exp-fwd') as HTMLInputElement, bwd: $('exp-bwd') as HTMLInputElement, pre: $('exp-d-pre') as HTMLInputElement, base: $('exp-d-base') as HTMLInputElement,
  ramp: $('exp-d-ramp') as HTMLInputElement, hold: $('exp-d-hold') as HTMLInputElement, post: $('exp-d-post') as HTMLInputElement, postMode: $('exp-post') as HTMLSelectElement,
  refsec: $('exp-refsec') as HTMLInputElement, ma: $('exp-ma') as HTMLInputElement, calibrated: $('exp-calibrated') as HTMLInputElement,
  start: $('exp-start') as HTMLButtonElement, abort: $('exp-abort') as HTMLButtonElement, next: $('exp-next') as HTMLButtonElement, reset: $('exp-reset') as HTMLButtonElement,
};
const STALL_FAIL_MS = 2000; // no motion frame for this long = continuous failure (shorter gaps are temporary frame loss: warning only)
let expCfg: ProtocolConfig = { ...EXPERIMENT_DEFAULTS, ...settings.exp.cfg };
let expSession = new ExperimentSession('', '', 0);
let manualSnap: { offset: number; enabled: boolean; mode: ModMode; gain: number; content: ParticipantContent } | null = null;
let trialBusy = false; // starting, running or closing
let expNotice = '';
const SESSION_KEY = (p: string, s: string) => `avatar-motion-lab/experiment-session/v1/${p}|${s}`;
const LOOK_KEY = (p: string, s: string) => `avatar-motion-lab/experiment-look/v1/${p}|${s}`;

function expMsg(msg: string, kind: 'bad' | 'ok' | '' = 'bad'): void {
  const el = $('exp-msg'); el.hidden = !msg; el.textContent = msg; el.className = `hint ${kind}`; el.style.color = kind === 'ok' ? 'var(--ok)' : kind === 'bad' ? 'var(--bad)' : '';
}

// ---- configuration <-> UI
function writeCfg(c: ProtocolConfig): void {
  X.kind.value = c.kind; X.method.value = c.modMethod; X.gain.value = String(c.gain); X.fwd.value = String(c.forwardOffsetDeg); X.bwd.value = String(c.backwardOffsetDeg);
  X.pre.value = String(c.preBaselineSec); X.base.value = String(c.baselineSec); X.ramp.value = String(c.rampSec); X.hold.value = String(c.holdSec); X.post.value = String(c.postHoldSec);
  X.postMode.value = c.postHoldMode; X.refsec.value = String(c.baselineRefSec); X.ma.value = String(c.movingAverageSec);
}
function readCfg(): ProtocolConfig {
  const n = (e: HTMLInputElement) => Number(e.value);
  return { ...expCfg, kind: X.kind.value as ProtocolConfig['kind'], modMethod: X.method.value as ProtocolConfig['modMethod'], gain: n(X.gain), forwardOffsetDeg: n(X.fwd), backwardOffsetDeg: n(X.bwd),
    preBaselineSec: n(X.pre), baselineSec: n(X.base), rampSec: n(X.ramp), holdSec: n(X.hold), postHoldSec: n(X.post), postHoldMode: X.postMode.value as ProtocolConfig['postHoldMode'],
    baselineRefSec: n(X.refsec), movingAverageSec: n(X.ma) };
}
function cfgChanged(): void {
  expCfg = readCfg();
  settings.exp.cfg = { ...expCfg }; saveSettings();
  refreshExpUi();
}
for (const e of [X.method, X.gain, X.fwd, X.bwd, X.pre, X.base, X.ramp, X.hold, X.post, X.postMode, X.refsec, X.ma]) e.addEventListener('input', cfgChanged);
X.kind.onchange = () => { // the test preset replaces the durations; the experiment preset restores the specified defaults
  const keep = { modMethod: expCfg.modMethod, gain: expCfg.gain, postHoldMode: expCfg.postHoldMode };
  expCfg = { ...(X.kind.value === 'test' ? TEST_DEFAULTS : EXPERIMENT_DEFAULTS), ...keep };
  writeCfg(expCfg); settings.exp.cfg = { ...expCfg }; saveSettings(); refreshExpUi();
};
for (const o of ORDERS.map((_, i) => i)) { const op = document.createElement('option'); op.value = String(o); op.textContent = `${o + 1}. ${orderLabel(o)}`; X.order.appendChild(op); }

// ---- session (condition order, completed / remaining)
function loadSession(): void {
  const p = settings.rec.participant.trim(), s = settings.rec.session.trim();
  let loaded: ExperimentSession | null = null;
  try { const raw = localStorage.getItem(SESSION_KEY(p, s)); if (raw) loaded = ExperimentSession.fromJSON(JSON.parse(raw)); } catch { /* ignore */ }
  expSession = loaded ?? new ExperimentSession(p, s, Number(X.order.value) || 0);
  expSession.participantId = p; expSession.sessionId = s;
  X.order.value = String(expSession.orderIndex);
}
function saveSession(): void {
  try { localStorage.setItem(SESSION_KEY(expSession.participantId, expSession.sessionId), JSON.stringify(expSession)); } catch { /* ignore */ }
}
function ids(): void { X.participant.value = R.participant.value; X.session.value = R.session.value; }
function idsChanged(src: HTMLInputElement, dst: HTMLInputElement): void { dst.value = src.value; dst.dispatchEvent(new Event('input')); loadSession(); refreshExpUi(); }
X.participant.addEventListener('input', () => idsChanged(X.participant, R.participant));
X.session.addEventListener('input', () => idsChanged(X.session, R.session));
R.participant.addEventListener('input', () => { X.participant.value = R.participant.value; loadSession(); refreshExpUi(); });
R.session.addEventListener('input', () => { X.session.value = R.session.value; loadSession(); refreshExpUi(); });
X.order.onchange = () => { if (!expSession.setOrder(Number(X.order.value))) X.order.value = String(expSession.orderIndex); saveSession(); refreshExpUi(); };
$('exp-order-suggest').onclick = () => { const i = suggestOrderIndex(X.participant.value); if (i !== null && expSession.setOrder(i)) { X.order.value = String(i); saveSession(); refreshExpUi(); } };
X.next.onclick = () => { expSession.selectNext(); saveSession(); refreshExpUi(); };
X.reset.onclick = () => {
  if (trialBusy) return;
  if (!window.confirm('この参加者・セッションの進行状況（完了した条件）をリセットします。記録済みのデータは削除されません。よろしいですか？')) return;
  expSession.reset(); saveSession(); try { localStorage.removeItem(LOOK_KEY(expSession.participantId, expSession.sessionId)); } catch { /* ignore */ }
  expMsg('セッションをリセットしました', 'ok'); refreshExpUi();
};

// ---- locks (Automated mode owns the modification; a running trial freezes everything that could change the stimulus)
const MOD_LOCK = ['mod-enabled', 'mod-mode', 'lean-range', 'lean-num', 'lean-reset', 'gain-range', 'bl-seconds', 'bl-start', 'bl-clear'];
const TRIAL_LOCK = ['pv-content', 'qb-blank', 'pv-bg', 'pv-joint', 'pv-bone', 'pv-joint-scale', 'pv-bone-scale', 'pv-fit', 'pv-hidecursor', 'rec-participant', 'rec-session', 'rec-trial',
  'rec-condition', 'rec-root', 'exp-mode', 'exp-order', 'exp-order-suggest', 'exp-participant', 'exp-session', 'exp-start', 'exp-next', 'exp-reset', 'exp-cam-default', 'exp-calibrated'];
const SETTING_IDS = ['exp-kind', 'exp-target', 'exp-method', 'exp-gain', 'exp-fwd', 'exp-bwd', 'exp-d-pre', 'exp-d-base', 'exp-d-ramp', 'exp-d-hold', 'exp-d-post', 'exp-ramp', 'exp-post', 'exp-refsec', 'exp-ma'];
function applyLocks(): void {
  const auto = expMode === 'auto';
  const dis = (id: string, v: boolean) => { const e = document.getElementById(id) as HTMLInputElement | null; if (e) e.disabled = v; };
  for (const id of MOD_LOCK) dis(id, auto);
  for (const id of TRIAL_LOCK) dis(id, trialBusy);
  const frozen = trialBusy || expSession.locked; // protocol settings are fixed for the whole session once a trial has been completed
  for (const id of SETTING_IDS) dis(id, frozen);
  dis('exp-order', trialBusy || expSession.locked); dis('exp-order-suggest', trialBusy || expSession.locked);
  document.querySelectorAll<HTMLInputElement>('#pcam-panel input, #pcam-panel select, #pcam-panel button').forEach((e) => { e.disabled = trialBusy; });
  X.abort.disabled = !(trial && runner?.running);
}

// ---- mode switch
function setMode(m: 'manual' | 'auto'): void {
  if (trialBusy || m === expMode) { X.mode.value = expMode; return; }
  const t = pipeline.trunk;
  if (m === 'auto') {
    manualSnap = { offset: t.params.offsetDeg, enabled: t.enabled, mode: t.params.mode, gain: t.params.gain, content: pvState.content === 'blank' ? blankPrev : pvState.content };
    expMode = 'auto';
    t.setOffsetExact(0); t.enabled = false; t.clearBaseline();
    setContent('blank', 'protocol');
    if (!settings.exp.cameraInit) { settings.exp.cameraInit = true; saveSettings(); applyExperimentCamera(); }
    loadSession();
  } else {
    expMode = 'manual';
    if (manualSnap) { t.params.mode = manualSnap.mode; t.params.gain = manualSnap.gain; t.setOffsetExact(manualSnap.offset); t.enabled = manualSnap.enabled; }
    setContent(manualSnap?.content ?? 'modified', 'protocol');
    motionPanel.refresh();
  }
  dirty = true; X.mode.value = expMode; refreshExpUi();
  logEvent('auto', 'experiment_mode_changed', expMode === 'auto' ? 'Automated Experiment Mode' : 'Manual Mode', expMode);
}
X.mode.onchange = () => setMode(X.mode.value as 'manual' | 'auto');

/** Default experiment camera: Fixed View, subject's right side (a side view shows the trunk lean best). */
function applyExperimentCamera(): void {
  participantRig.advanceTo(epochNow());
  participantRig.setMode('fixed'); participantRig.setAzimuth(90);
  const sel = $('pcam-mode') as HTMLSelectElement; sel.value = 'fixed'; sel.dispatchEvent(new Event('change'));
  participantRig.setAzimuth(90); pushParticipantCamera();
}
$('exp-cam-default').onclick = () => applyExperimentCamera();

// ---- session consistency: camera + appearance are captured at the first trial and restored for the others
interface Look { cam: { mode: string; distance: number; elevation: number; lookAt: number; speed: number; direction: string; azimuth: number }; style: typeof pvState.style }
const captureLook = (): Look => ({ cam: { mode: participantRig.mode, distance: participantRig.distance, elevation: participantRig.elevationDeg, lookAt: participantRig.lookAtHeight,
  speed: participantRig.speedDegPerSec, direction: participantRig.direction, azimuth: participantRig.azimuthDeg }, style: { ...pvState.style } });
function sessionLook(): { restored: boolean; look: Look } {
  const key = LOOK_KEY(expSession.participantId, expSession.sessionId);
  let saved: Look | null = null;
  try { const raw = localStorage.getItem(key); if (raw) saved = JSON.parse(raw) as Look; } catch { /* ignore */ }
  if (!saved) { const l = captureLook(); try { localStorage.setItem(key, JSON.stringify(l)); } catch { /* ignore */ } return { restored: false, look: l }; }
  const cur = JSON.stringify(captureLook().cam) + JSON.stringify(pvState.style);
  participantRig.advanceTo(epochNow());
  participantRig.setMode(saved.cam.mode as 'auto' | 'fixed'); participantRig.setDistance(saved.cam.distance); participantRig.setElevation(saved.cam.elevation); participantRig.setLookAt(saved.cam.lookAt);
  participantRig.setSpeed(saved.cam.speed); participantRig.direction = saved.cam.direction as 'cw' | 'ccw';
  if (saved.cam.mode === 'fixed') participantRig.setAzimuth(saved.cam.azimuth);
  Object.assign(pvState.style, saved.style);
  pvEl.bg.value = pvState.style.background; pvEl.joint.value = pvState.style.jointColor; pvEl.bone.value = pvState.style.boneColor; pvEl.js.value = String(pvState.style.jointScale); pvEl.bs.value = String(pvState.style.boneScale);
  ($('pcam-mode') as HTMLSelectElement).value = participantRig.mode; ($('pcam-dir') as HTMLSelectElement).value = participantRig.direction; ($('pcam-speed') as HTMLInputElement).value = String(participantRig.speedDegPerSec);
  pushParticipantState(); pushParticipantCamera();
  const changed = cur !== JSON.stringify(captureLook().cam) + JSON.stringify(pvState.style);
  return { restored: changed, look: saved };
}

// ---- trial context
interface TrialCtx {
  attempt: AttemptRecord; cond: ConditionId; cfg: ProtocolConfig; target: number; t0Perf: number; t0Epoch: number;
  windows: ReturnType<typeof analysisWindows>; preRefMs: [number, number]; baseRefMs: [number, number];
  preRef: WindowMean; baseRef: WindowMean; preMon: WindowMean; baseMon: WindowMean; maO: MovingAverage; maM: MovingAverage; hist: History;
  lastO: number | null; lastM: number | null; lastT: number | null; maxGapMs: number; frames: number;
  cmd: { to: ParticipantContent; epoch: number } | null;
  hide: { scheduledMs: number; cmdEpoch: number; pending: boolean; renderedEpoch: number | null; warned: boolean } | null;
  show: { scheduledMs: number; cmdEpoch: number; pending: boolean; renderedEpoch: number | null } | null;
  meta: Record<string, unknown>; orbitStart: number | null; closing: boolean; warnings: string[]; look: Look;
}
const phaseName = (c: ProtocolConfig, st: ExperimentState) => PHASE_LABELS[st.phase] ?? st.phase;
const expCtxAt = (epochMs: number) => {
  const c = trial; if (!c) return null;
  const st = evaluate(c.cfg, c.cond, epochMs - c.t0Epoch);
  return { phase: String(st.phase), conditionId: c.cond, targetOffsetDeg: c.target, appliedOffsetDeg: st.modEnabled ? st.offsetDeg : 0, avatarVisible: pvState.content !== 'blank', actualMs: epochMs - c.t0Epoch };
};

/** Apply the commanded state: modification and Participant View content change TOGETHER (before the frame is processed or published). */
function applyExpState(st: ExperimentState): void {
  const t = pipeline.trunk;
  t.setOffsetExact(st.offsetDeg);
  t.enabled = st.modEnabled;
  if (st.display !== pvState.content) {
    if (trial) trial.cmd = { to: st.display, epoch: epochNow() };
    setContent(st.display, 'protocol'); // pushes the state to the Participant View BEFORE the next pose is published
  }
}

function onProtocolEvent(ev: ProtocolEvent): void {
  const c = trial; if (!c) return;
  const st = ev.state;
  const applied = st.modEnabled ? st.offsetDeg : 0;
  recorder.addEvent({
    source: 'auto', type: ev.type, label: ev.type, value: ev.reason ?? '',
    details: { scheduled_trial_ms: ev.scheduledMs, actual_trial_ms: ev.actualMs, phase: ev.phase, condition: c.cond, post_hold_mode: c.cfg.postHoldMode, protocol_kind: c.cfg.kind,
      ...(ev.type === 'AVATAR_HIDE' || ev.type === 'AVATAR_SHOW' ? { command_epoch_ms: c.cmd?.epoch ?? epochNow(), note: 'command issued; the render confirmation is a separate event' } : {}) },
    exp: { scheduledMs: ev.scheduledMs, actualMs: ev.actualMs, phase: ev.phase, conditionId: c.cond, targetOffsetDeg: c.target, appliedOffsetDeg: applied, avatarVisible: st.avatarVisible },
  });
  switch (ev.type) {
    case 'AVATAR_HIDE': c.hide = { scheduledMs: ev.scheduledMs ?? 0, cmdEpoch: c.cmd?.epoch ?? epochNow(), pending: true, renderedEpoch: null, warned: false }; break;
    case 'AVATAR_SHOW':
      c.show = { scheduledMs: ev.scheduledMs ?? 0, cmdEpoch: c.cmd?.epoch ?? epochNow(), pending: true, renderedEpoch: null };
      if (participantRig.mode === 'auto') { // same orbit start angle / direction / speed in every trial
        participantRig.advanceTo(epochNow()); participantRig.setAzimuth(settings.exp.orbitStartDeg); participantRig.paused = false; c.orbitStart = settings.exp.orbitStartDeg; pushParticipantCamera();
      }
      break;
    case 'BASELINE_REFERENCE_START': pipeline.trunk.startBaseline(Math.round(c.baseRefMs[1] - c.baseRefMs[0]), performance.now()); break;
  }
}

/** Participant View render reports: confirm when the hidden / shown state was actually drawn (browser render time, not display time). */
function confirmRenders(rows: { epochMs: number; skeletonVisible: boolean }[]): void {
  const c = trial; if (!c) return;
  for (const r of rows) {
    if (c.hide?.pending && r.epochMs >= c.hide.cmdEpoch && !r.skeletonVisible) {
      c.hide.pending = false; c.hide.renderedEpoch = r.epochMs;
      recorder.addEvent({ source: 'auto', type: 'AVATAR_HIDE_RENDERED', label: 'Participant View rendered the hidden state', epochMs: r.epochMs,
        details: { command_epoch_ms: c.hide.cmdEpoch, command_to_render_ms: r.epochMs - c.hide.cmdEpoch, note: 'browser render time; not the physical display time' },
        exp: { scheduledMs: c.hide.scheduledMs, actualMs: r.epochMs - c.t0Epoch, phase: String(postPhase(c.cfg)), conditionId: c.cond, targetOffsetDeg: c.target, appliedOffsetDeg: 0, avatarVisible: false } });
    }
    if (c.show?.pending && r.epochMs >= c.show.cmdEpoch && r.skeletonVisible) {
      c.show.pending = false; c.show.renderedEpoch = r.epochMs;
      recorder.addEvent({ source: 'auto', type: 'AVATAR_SHOW_RENDERED', label: 'Participant View rendered the avatar', epochMs: r.epochMs,
        details: { command_epoch_ms: c.show.cmdEpoch, command_to_render_ms: r.epochMs - c.show.cmdEpoch, note: 'browser render time; not the physical display time' },
        exp: { scheduledMs: c.show.scheduledMs, actualMs: r.epochMs - c.t0Epoch, phase: 'BASELINE', conditionId: c.cond, targetOffsetDeg: c.target, appliedOffsetDeg: 0, avatarVisible: true } });
    }
  }
}

// ---- starting a trial
const waitFor = async (cond: () => boolean, ms: number): Promise<boolean> => {
  const end = performance.now() + ms;
  while (performance.now() < end) { if (cond()) return true; await new Promise((r) => setTimeout(r, 50)); }
  return cond();
};

async function startTrial(): Promise<void> {
  if (trialBusy || expMode !== 'auto') return;
  expMsg(''); summaryNote = '';
  const cfg = readCfg(); expCfg = cfg;
  loadSession(); // the participant / session fields may have changed
  const errs: string[] = [];
  trialBusy = true; applyLocks();
  try {
    // bring the stimulus into the safe state first (the checks look at it)
    pipeline.trunk.setOffsetExact(0); pipeline.trunk.enabled = false; setContent('blank', 'protocol');
    errs.push(...validateConfig(cfg));
    if (!settings.rec.participant.trim()) errs.push('Participant ID が入力されていません');
    if (!settings.rec.session.trim()) errs.push('Session ID が入力されていません');
    if (expSession.finished) errs.push('この参加者の3条件はすべて完了しています（Reset Session で最初から）');
    if (recorder.state !== 'idle') errs.push('別の記録処理が実行中です（手動記録を停止してください）');
    if (wsState !== 'open') errs.push('ブリッジに接続されていません');
    if (!model || !hierarchy) errs.push('骨格データを受信していません');
    else {
      if (performance.now() - lastRxMs > 500 || status?.state !== 'receiving') errs.push('Axis Studio からモーションデータを正常に受信していません');
      if (model.degenerateOffsets) errs.push('骨オフセットが取得できていません（骨格が崩れる可能性）');
      if (!resolveMetricRig(model.names, model.parents, model.usedPos).ok) errs.push('体幹リグ（Hips/UpLeg/Spine/Neck）を骨格から解決できません');
    }
    if (!hubLink.status.connected) errs.push('Participant View が接続されていません（Open Participant View）');
    else if (!(await waitFor(() => hubLink.status.content === 'blank', 1500))) errs.push('Participant View が Blank Screen になっていません');
    if (pipeline.trunk.enabled || pipeline.trunk.params.offsetDeg !== 0) errs.push('動作改変が解除されていません');
    if (!X.calibrated.checked) errs.push('Axis Studio のキャリブレーション完了の確認（チェック）が必要です');
    if (errs.length) { expMsg('試行を開始できません:\n・' + errs.join('\n・')); trialBusy = false; applyLocks(); return; }

    const att = expSession.beginAttempt()!;
    const cond = att.condition;
    const look = sessionLook();
    const [pre, base, ramp, hold, post] = schedule(cfg);
    const clampWin = (s: number, e: number): [number, number] => [Math.max(base.startMs, s), e];
    const baseRef: [number, number] = [Math.max(base.startMs, base.endMs - Math.round(cfg.baselineRefSec * 1000)), base.endMs];
    const preRef: [number, number] = [Math.max(pre.startMs, pre.endMs - Math.round(cfg.preBaselineRefSec * 1000)), pre.endMs];
    void clampWin; void ramp; void hold; void post;
    const windows = analysisWindows(cfg);
    const target = targetOffset(cfg, cond);
    const meta = {
      protocol_version: '2.7', protocol_kind: cfg.kind, is_test_protocol: cfg.kind === 'test', participant_id: settings.rec.participant.trim(), session_id: settings.rec.session.trim(),
      trial_id: att.trialId, attempt_id: att.attemptId, condition_id: cond, condition_name: CONDITION_NAMES[cond], condition_order: [...expSession.order], condition_order_index: expSession.orderIndex,
      trial_number: att.trialNumber, target_offset_deg: target, forward_offset_deg: cfg.forwardOffsetDeg, backward_offset_deg: cfg.backwardOffsetDeg, modification_target: cfg.target,
      modification_mode: cfg.modMethod, gain: cfg.gain, pre_baseline_duration_s: cfg.preBaselineSec, baseline_duration_s: cfg.baselineSec, ramp_duration_s: cfg.rampSec,
      hold_duration_s: cfg.holdSec, post_hold_duration_s: cfg.postHoldSec, total_planned_duration_s: totalSec(cfg), total_planned_ms: totalMs(cfg), ramp_profile: cfg.rampProfile,
      post_hold_mode: cfg.postHoldMode, post_hold_phase_name: cfg.postHoldMode === 'blank' ? 'Aftereffect' : 'Recovery',
      baseline_reference_calculation_window_ms: { start_ms: baseRef[0], end_ms: baseRef[1], basis: 'last baselineRefSec of Baseline' },
      pre_baseline_reference_calculation_window_ms: { start_ms: preRef[0], end_ms: preRef[1] },
      analysis_windows: windows.map((w) => ({ id: w.id, label: w.label, phase: w.phase, start_ms: w.startMs, end_ms: w.endMs, truncated: w.truncated, ...(w.hideAnchor ? { hideAnchor: w.hideAnchor } : {}) })),
      reference_window_ids: { pre_baseline: 'pre_baseline_last_20s', baseline: 'baseline_last_30s' },
      participant_camera: participantRig.snapshot(), participant_display: { content_default: 'blank/modified by phase', ...pvState.style, fit_to_window: pvState.fitToWindow, hide_cursor: pvState.hideCursor },
      session_look_restored: look.restored, orbit_start_azimuth_deg: participantRig.mode === 'auto' ? settings.exp.orbitStartDeg : null,
      moving_average_window_s: cfg.movingAverageSec, stall_abort_ms: STALL_FAIL_MS,
      trial_status: 'Unfinished', abort_reason: null,
    };
    const ctx: TrialCtx = {
      attempt: att, cond, cfg, target, t0Perf: 0, t0Epoch: 0, windows, preRefMs: preRef, baseRefMs: baseRef,
      preRef: new WindowMean(preRef[0], preRef[1]), baseRef: new WindowMean(baseRef[0], baseRef[1]), preMon: new WindowMean(preRef[0], preRef[1]), baseMon: new WindowMean(baseRef[0], baseRef[1]),
      maO: new MovingAverage(cfg.movingAverageSec * 1000), maM: new MovingAverage(cfg.movingAverageSec * 1000), hist: new History(100),
      lastO: null, lastM: null, lastT: null, maxGapMs: 0, frames: 0, cmd: null, hide: null, show: null, meta, orbitStart: null, closing: false, warnings: [], look: look.look,
    };
    const r = await recorder.start({
      participant: settings.rec.participant.trim(), session: settings.rec.session.trim(), trial: att.trialId, condition: cond, notes: settings.rec.notes, root: settings.rec.root.trim(),
      names: hierarchy!.names, metadata: { data_source: status?.source ?? lastSource ?? 'unknown', simulated: (status?.source ?? lastSource) === 'simulated', experiment: meta,
        skeleton: { avatar_name: hierarchy!.avatarName, joint_names: hierarchy!.names, parents: hierarchy!.parents, rest_offset_source: model!.restSource },
        coordinate_system: { recorded_frame: 'scene frame: right-handed, +Y up, metres', input_up_axis: settings.coords.upAxis, input_handedness: settings.coords.handedness, yaw_correction_deg: settings.coords.yawDeg },
        camera_at_start: { participant: participantRig.snapshot() }, participant_view_at_start: { content: pvState.content, style: pvState.style, connected: hubLink.status.connected },
        root_lock: settings.rootLock, bone_length_lock: settings.boneLock, bridge: { version: status?.bridge, config: status?.config } },
    });
    if (!r.ok) {
      expSession.discard(att.trialId);
      expMsg(`記録を開始できません（試行は開始されていません）: ${r.error ?? ''}`); trialBusy = false; applyLocks(); return;
    }
    // ---- the trial clock starts here, after the recording service and the Participant View are ready
    recNamesKey = hierarchy!.names.join('|'); skeletonChangeLogged = false;
    void acquireWakeLock();
    ctx.t0Perf = performance.now(); ctx.t0Epoch = performance.timeOrigin + ctx.t0Perf;
    trial = ctx;
    saveSession();
    const t = pipeline.trunk;
    t.clearBaseline(); t.params.mode = cfg.modMethod; t.params.gain = cfg.gain; t.setOffsetExact(0); t.enabled = false;
    lastParams = { ...t.params }; blLast = null; blWasCapturing = false;
    recorder.eventContext = expCtxAt; recorder.renderContext = (ms) => { const st = trial ? evaluate(trial.cfg, trial.cond, ms - trial.t0Epoch) : null; return { trialElapsedMs: trial ? ms - trial.t0Epoch : null, phase: st && st.phase !== 'IDLE' ? String(st.phase) : '' }; };
    recorder.addEvent({ source: 'system', type: 'recording_start', label: 'Recording started (trial)', value: att.trialId, details: { experiment: meta } });
    if (look.restored) recorder.addEvent({ source: 'system', type: 'session_look_restored', label: 'Camera / appearance restored to the first trial of this session' });
    runner = new TrialRunner(cfg, cond, { apply: applyExpState, emit: onProtocolEvent, finished: (s, why, ms) => { void finishTrial(s, why, ms); } });
    buildProgress(cfg);
    runner.start(ctx.t0Perf);
    refreshExpUi();
  } catch (e) {
    expMsg(`試行を開始できません: ${(e as Error).message}`); trialBusy = false; applyLocks();
  }
}
X.start.onclick = () => { void startTrial(); };
$('exp-noticed').onclick = () => addMarker('Participant Noticed Modification');
X.abort.onclick = () => { if (runner?.running) runner.abort('experimenter_abort', performance.now()); };

// ---- finishing
async function finishTrial(status: 'Completed' | 'Aborted' | 'Failed', reason: string, actualMs: number): Promise<void> {
  const c = trial; if (!c || c.closing) return;
  c.closing = true;
  const t = pipeline.trunk;
  t.setOffsetExact(0); t.enabled = false; t.clearBaseline(); setContent('blank', 'protocol'); // safe state, whatever happened
  const pre = c.preRef.mean, base = c.baseRef.mean;
  const exp = {
    ...c.meta, trial_status: status, abort_reason: status === 'Completed' ? null : reason, actual_trial_duration_ms: actualMs,
    pre_baseline_reference_value_deg: pre, pre_baseline_reference_value_trunk_forward_lean_deg: c.preMon.mean, pre_baseline_reference_coverage: c.preRef.coverage,
    baseline_reference_value_deg: base, baseline_reference_value_trunk_forward_lean_deg: c.baseMon.mean, baseline_reference_coverage: c.baseRef.coverage,
    baseline_reference_used_by_modification_deg: c.cfg.modMethod === 'baseline' ? (pipeline.trunk.baseline?.meanDeg ?? base) : null,
    reference_value_note: 'deg values are the trunk angle measured by the modifier (pelvis-relative pitch); *_trunk_forward_lean_deg are gravity-referenced',
    avatar_hide_scheduled_ms: c.hide?.scheduledMs ?? null, avatar_hide_command_trial_ms: c.hide ? c.hide.cmdEpoch - c.t0Epoch : null,
    avatar_hide_rendered_trial_ms: c.hide?.renderedEpoch != null ? c.hide.renderedEpoch - c.t0Epoch : null,
    avatar_show_rendered_trial_ms: c.show?.renderedEpoch != null ? c.show.renderedEpoch - c.t0Epoch : null,
    frames_processed_in_trial: c.frames, max_frame_gap_ms: c.maxGapMs, warnings: c.warnings,
  };
  let note = '';
  if (recorder.recording) {
    const r = await recorder.stop(`trial_${status.toLowerCase()}`, { trial_status: status, abort_reason: exp.abort_reason, condition_id: c.cond, trial_id: c.attempt.trialId, attempt_id: c.attempt.attemptId, trial_number: c.attempt.trialNumber, experiment: exp });
    if (!r.ok) note = `（記録の確定に問題: ${r.error ?? ''}）`;
  } else note = '（記録サービスとの接続が失われているため、メタデータは確定できていません）';
  expSession.finish(c.attempt.trialId, status, status === 'Completed' ? undefined : reason); saveSession();
  recorder.eventContext = null; recorder.renderContext = null;
  void wakeLock?.release(); wakeLock = null;
  lastTrialText = `${c.attempt.trialId} (${CONDITION_NAMES[c.cond]}): ${status}${status === 'Completed' ? '' : ' – ' + reason}`;
  trial = null; runner = null; trialBusy = false;
  expMsg(status === 'Completed' ? `試行完了: ${lastTrialText}${note}\n次の条件は自動では開始されません（休憩・機材確認後に Start Trial）。` : `試行は${status === 'Aborted' ? '中断' : '失敗'}しました: ${reason}${note}\n同じ条件を新しい Attempt として再試行できます。トレッドミルは停止していません。`, status === 'Completed' ? 'ok' : 'bad');
  refreshExpUi();
}
let lastTrialText = '';
let summaryNote = '';

// ---- per-frame monitoring + watchdog (motion frames and the timer)
function expMonitorFrame(nowPerf: number): void {
  const c = trial; if (!c || !runner?.running || !converter) return;
  const t = nowPerf - c.t0Perf;
  const o = converter.origMetrics[0], m = converter.modMetrics[0], rel = converter.origMetrics[1];
  if (c.lastT !== null) c.maxGapMs = Math.max(c.maxGapMs, t - c.lastT);
  c.lastT = t; c.frames++;
  c.maO.push(t, o); c.maM.push(t, m);
  c.preMon.add(t, o); c.baseMon.add(t, o); c.preRef.add(t, rel); c.baseRef.add(t, rel);
  c.lastO = o; c.lastM = m;
  const st = runner.last;
  c.hist.push({ t, orig: o, mod: m, origAvg: c.maO.value, modAvg: c.maM.value, applied: st && st.modEnabled ? st.offsetDeg : 0 });
}
function expWatchdog(nowPerf: number): void {
  const c = trial; if (!c || !runner?.running) return;
  if (lastRxMs && nowPerf - lastRxMs > STALL_FAIL_MS) runner.fail(`motion capture data stalled for ${(nowPerf - lastRxMs).toFixed(0)} ms (> ${STALL_FAIL_MS} ms)`, nowPerf);
  else if (status?.state === 'error') runner.fail(`Axis Studio / bridge error: ${status.message}`, nowPerf);
  else if (!hubLink.status.connected) runner.fail('Participant View disconnected', nowPerf);
  else if (recorder.error || recorder.bridge?.error) runner.fail(`recording error: ${recorder.error || recorder.bridge?.error}`, nowPerf);
  else if (recorder.state !== 'recording') runner.fail('recording service is not recording', nowPerf);
  if (c.hide?.pending && !c.hide.warned && epochNow() - c.hide.cmdEpoch > 2000) {
    c.hide.warned = true; c.warnings.push('Participant View did not confirm rendering the hidden state within 2 s');
    recorder.addEvent({ source: 'system', type: 'AVATAR_HIDE_RENDER_UNCONFIRMED', label: 'no render confirmation from the Participant View within 2 s' });
  }
}
function expTick(): void { // timer fallback: keeps phases / display switching alive when no frames arrive
  const now = performance.now();
  if (runner?.running) { runner.update(now); expWatchdog(now); }
  applyLocks();
}
setInterval(expTick, 100);

// ---- UI: session state, status, progress bar, charts
const fmtS = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const f1x = (v: number | null | undefined, d = 2) => (v === null || v === undefined || !Number.isFinite(v) ? '-' : v.toFixed(d));
function refreshExpUi(): void {
  const auto = expMode === 'auto';
  X.box.hidden = !auto;
  if (X.participant !== document.activeElement) X.participant.value = settings.rec.participant;
  if (X.session !== document.activeElement) X.session.value = settings.rec.session;
  writeCfgIfIdle();
  const errs = validateConfig(expCfg);
  $('exp-total').textContent = `Total Trial Duration: ${totalSec(expCfg)} s（${schedule(expCfg).map((s) => PHASE_LABELS[s.id]).join(' → ')}）`;
  $('exp-post-label').textContent = expCfg.postHoldMode === 'blank' ? 'Aftereffect' : 'Recovery';
  ($('exp-gain-row') as HTMLElement).hidden = expCfg.modMethod !== 'baseline';
  $('exp-method-note').textContent = expCfg.modMethod === 'fixed'
    ? 'Fixed Offset: 出力 = 入力 + offset。目標値 = Ramp/Hold の offset [°]。'
    : 'Baseline Reference: 出力 = b + gain×(入力−b) + offset。目標値は offset 項 [°]、b = Baseline 終盤の平均、gain = 設定値。Pre-baseline/Baseline/Aftereffect/Recovery と Control 条件では gain に関わらず改変は完全に無効（身体動作を忠実に再現）。';
  $('exp-settings').querySelectorAll('input').forEach((i) => { (i as HTMLInputElement).classList.toggle('bad', false); });
  const s = expSession;
  $('exp-session-state').textContent =
    `Condition Order: ${orderLabel(s.orderIndex)}${s.locked ? '（固定）' : ''}\n` +
    `Current Trial: ${s.finished ? '（全条件完了）' : `#${s.trialNumber}`}   Current Condition: ${s.finished ? '-' : `${s.selected} (${CONDITION_NAMES[s.selected]}, ${f1x(targetOffset(expCfg, s.selected), 1)}°)`}\n` +
    `Completed: ${s.completedConditions.join(', ') || '-'}   Remaining: ${s.remaining.join(', ') || '-'}\n` +
    `Next Condition: ${s.finished ? '-' : s.following ?? '（これが最後）'}   Attempts: ${s.attempts.length}` +
    (s.attempts.some((a) => a.status !== 'Completed' && a.status !== 'Running') ? `（中断/失敗 ${s.attempts.filter((a) => a.status === 'Aborted' || a.status === 'Failed').length}）` : '');
  X.start.disabled = trialBusy || s.finished || errs.length > 0 || !auto;
  X.start.title = errs.join('\n');
  X.next.disabled = trialBusy || s.following === null;
  buildProgress(trial?.cfg ?? expCfg);
  applyLocks();
}
let writtenCfgOnce = false;
function writeCfgIfIdle(): void { if (!writtenCfgOnce) { writtenCfgOnce = true; writeCfg(expCfg); } }

let progressKey = '';
function buildProgress(cfg: ProtocolConfig): void {
  const key = JSON.stringify(schedule(cfg));
  if (key === progressKey) return;
  progressKey = key;
  const bar = $('exp-progress'); bar.innerHTML = '';
  const total = totalMs(cfg);
  for (const sp of schedule(cfg)) {
    const d = document.createElement('div');
    d.className = `seg ${sp.id === 'RAMP' ? 'ramp' : sp.avatarVisible ? 'shown' : 'hidden-av'}`;
    d.style.width = `${((sp.endMs - sp.startMs) / total) * 100}%`;
    d.dataset.start = String(sp.startMs); d.dataset.end = String(sp.endMs);
    d.title = `${PHASE_LABELS[sp.id]} ${sp.startMs / 1000}–${sp.endMs / 1000} s / avatar ${sp.avatarVisible ? 'visible' : 'hidden'}`;
    d.innerHTML = `<div class="fill"></div><span>${PHASE_LABELS[sp.id]}</span>`;
    bar.appendChild(d);
  }
}

function paintExperiment(nowPerf: number): void {
  if (expMode !== 'auto') return;
  const c = trial;
  const cfg = c?.cfg ?? expCfg;
  const total = totalMs(cfg);
  const el = c && runner?.running ? nowPerf - c.t0Perf : c ? total : 0;
  const st = c ? evaluate(cfg, c.cond, Math.min(el, total - 1)) : null;
  const cond = c?.cond ?? expSession.selected;
  const t = pipeline.trunk;
  const conn = `${status ? status.state : '-'}（WS ${wsState}）`;
  $('exp-status').textContent =
    `Participant ID: ${settings.rec.participant || '-'}   Trial: ${c ? '#' + c.attempt.trialNumber + ' ' + c.attempt.trialId : '-'}\n` +
    `Condition: ${c ? c.cond : '-'}   Phase: ${st ? PHASE_LABELS[st.phase] : '-'}${c && !runner?.running ? '（終了）' : ''}\n` +
    `Total: ${fmtS(el)} / ${fmtS(total)}（残り ${fmtS(Math.max(0, total - el))}）\n` +
    `Phase: ${st ? fmtS(st.phaseElapsedMs) : '-'} / 残り ${st ? fmtS(st.phaseRemainingMs) : '-'}\n` +
    `Target Offset: ${c ? f1x(c.target, 1) + '°' : f1x(targetOffset(cfg, cond), 1) + '°'}   Applied Offset: ${f1x(t.enabled ? t.params.offsetDeg : 0, 2)}°\n` +
    `Avatar Visibility: ${pvState.content === 'blank' ? '非表示 (Blank)' : '表示 (' + pvState.content + ')'}   Recording: ${recorder.recording ? 'REC ' + recorder.frames + ' frames（欠損 ' + recorder.seq.missed + '）' : recorder.state}\n` +
    `Motion Capture: ${conn}${c && c.maxGapMs > 100 ? `   最大フレーム間隔 ${c.maxGapMs.toFixed(0)} ms` : ''}\n` +
    `Participant View: ${hubLink.status.connected ? '接続中 ' + f1x(hubLink.status.fps, 0) + 'fps' : '未接続'}`;
  // progress
  const bar = $('exp-progress');
  bar.querySelectorAll<HTMLElement>('.seg').forEach((seg) => {
    const a = Number(seg.dataset.start), b = Number(seg.dataset.end);
    const f = Math.min(1, Math.max(0, (el - a) / (b - a)));
    (seg.firstElementChild as HTMLElement).style.width = c ? `${f * 100}%` : '0%';
    seg.classList.toggle('on', !!c && runner?.running === true && el >= a && el < b);
  });
  // monitor
  if (c) {
    const maO = c.maO.value, maM = c.maM.value, pm = c.preMon.mean, bm = c.baseMon.mean;
    $('exp-metrics').textContent =
      `Original Trunk Forward Lean   瞬間 ${f1x(c.lastO, 1)}°  移動平均(${cfg.movingAverageSec}s) ${f1x(maO, 1)}°\n` +
      `Modified Trunk Forward Lean   瞬間 ${f1x(c.lastM, 1)}°  移動平均 ${f1x(maM, 1)}°\n` +
      `Actual Angular Difference     瞬間 ${f1x(c.lastM !== null && c.lastO !== null ? c.lastM - c.lastO : null, 2)}°  （改変後 − 原動作）\n` +
      `Pre-baseline Mean (最後${cfg.preBaselineRefSec}s)   ${f1x(pm, 1)}°   Baseline Mean (最後${cfg.baselineRefSec}s)   ${f1x(bm, 1)}°\n` +
      `Change from Pre-baseline      ${f1x(maO !== null && pm !== null ? maO - pm : null, 1)}°   Change from Baseline   ${f1x(maO !== null && bm !== null ? maO - bm : null, 1)}°\n` +
      `（移動平均はモニタ表示のみ。CSV の計測値は加工されません）`;
  } else $('exp-metrics').textContent = lastTrialText ? `前回: ${lastTrialText}${summaryNote ? '\n' + summaryNote : ''}` : '';
  drawProfile(cfg, cond, c ? el : null);
  drawLean(c);
}

function sizeCanvas(cv: HTMLCanvasElement): CanvasRenderingContext2D {
  const w = Math.max(50, Math.floor(cv.clientWidth)), h = Number(cv.getAttribute('height') ?? 110);
  if (cv.width !== w) cv.width = w;
  const g = cv.getContext('2d')!;
  g.clearRect(0, 0, cv.width, h);
  return g;
}
function drawProfile(cfg: ProtocolConfig, cond: ConditionId, el: number | null): void {
  const cv = $('exp-profile') as HTMLCanvasElement, g = sizeCanvas(cv), W = cv.width, H = Number(cv.getAttribute('height')), L = 30, B = 14, T = 8;
  const total = totalMs(cfg), tg = targetOffset(cfg, cond), lim = Math.max(2, Math.abs(tg) * 1.3), yv = (v: number) => T + ((lim - v) / (2 * lim)) * (H - T - B), xv = (ms: number) => L + (ms / total) * (W - L - 4);
  for (const sp of schedule(cfg)) { // avatar visible = tinted band; hidden = grey hatch
    g.fillStyle = sp.avatarVisible ? 'rgba(56,193,114,.13)' : 'rgba(150,150,150,.20)'; g.fillRect(xv(sp.startMs), T, xv(sp.endMs) - xv(sp.startMs), H - T - B);
    g.strokeStyle = '#555'; g.setLineDash([3, 3]); g.beginPath(); g.moveTo(xv(sp.startMs), T); g.lineTo(xv(sp.startMs), H - B); g.stroke(); g.setLineDash([]);
    g.fillStyle = '#8a94a3'; g.font = '9px sans-serif'; g.fillText(`${sp.startMs / 1000}`, xv(sp.startMs) + 1, H - 3);
    g.fillStyle = sp.avatarVisible ? '#38c172' : '#8a94a3'; g.fillText(sp.avatarVisible ? 'avatar' : 'hidden', xv(sp.startMs) + 2, T + 9);
  }
  g.strokeStyle = '#444'; g.beginPath(); g.moveTo(L, yv(0)); g.lineTo(W - 4, yv(0)); g.stroke();
  g.fillStyle = '#8a94a3'; g.fillText(`${lim.toFixed(0)}°`, 2, T + 8); g.fillText(`${(-lim).toFixed(0)}°`, 2, H - B); g.fillText('0', 14, yv(0) + 3);
  g.strokeStyle = '#4cc2ff'; g.lineWidth = 1.5; g.beginPath(); // planned profile
  for (let ms = 0; ms <= total; ms += Math.max(250, total / 400)) { const s = evaluate(cfg, cond, Math.min(ms, total - 1)); const y = yv(s.modEnabled ? s.offsetDeg : 0); ms === 0 ? g.moveTo(xv(ms), y) : g.lineTo(xv(ms), y); }
  g.stroke();
  const c = trial;
  if (c) { g.strokeStyle = '#ff5fa8'; g.beginPath(); c.hist.points.forEach((p, i) => { const x = xv(p.t), y = yv(p.applied); i === 0 ? g.moveTo(x, y) : g.lineTo(x, y); }); g.stroke(); } // applied history
  if (el !== null) { g.strokeStyle = '#ffe14d'; g.lineWidth = 1; g.beginPath(); g.moveTo(xv(Math.min(el, total)), T); g.lineTo(xv(Math.min(el, total)), H - B); g.stroke(); }
  g.lineWidth = 1; g.fillStyle = '#4cc2ff'; g.fillText('planned', W - 80, T + 9); g.fillStyle = '#ff5fa8'; g.fillText('applied', W - 40, T + 9);
}
function drawLean(c: TrialCtx | null): void {
  const cv = $('exp-lean') as HTMLCanvasElement, g = sizeCanvas(cv), W = cv.width, H = Number(cv.getAttribute('height')), L = 30, B = 14, T = 8;
  const cfg = c?.cfg ?? expCfg, total = totalMs(cfg), xv = (ms: number) => L + (ms / total) * (W - L - 4);
  const pts = c?.hist.points ?? [];
  let lo = Infinity, hi = -Infinity;
  for (const p of pts) for (const v of [p.orig, p.mod]) if (Number.isFinite(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
  if (!Number.isFinite(lo)) { lo = -5; hi = 15; }
  const pad = Math.max(1, (hi - lo) * 0.1); lo -= pad; hi += pad;
  const yv = (v: number) => T + ((hi - v) / (hi - lo)) * (H - T - B);
  for (const sp of schedule(cfg)) { g.strokeStyle = '#555'; g.setLineDash([3, 3]); g.beginPath(); g.moveTo(xv(sp.startMs), T); g.lineTo(xv(sp.startMs), H - B); g.stroke(); g.setLineDash([]); if (!sp.avatarVisible) { g.fillStyle = 'rgba(150,150,150,.14)'; g.fillRect(xv(sp.startMs), T, xv(sp.endMs) - xv(sp.startMs), H - T - B); } }
  g.fillStyle = '#8a94a3'; g.font = '9px sans-serif'; g.fillText(`${hi.toFixed(0)}°`, 2, T + 8); g.fillText(`${lo.toFixed(0)}°`, 2, H - B); g.fillText('trunk forward lean [°]（淡色=瞬間 / 濃色=移動平均）', L + 4, H - 3);
  const line = (key: 'orig' | 'mod' | 'origAvg' | 'modAvg', color: string, w: number) => {
    g.strokeStyle = color; g.lineWidth = w; g.beginPath(); let first = true;
    for (const p of pts) { const v = p[key]; if (v === null || !Number.isFinite(v)) continue; const x = xv(p.t), y = yv(v); if (first) { g.moveTo(x, y); first = false; } else g.lineTo(x, y); }
    g.stroke();
  };
  line('orig', 'rgba(76,194,255,.35)', 1); line('mod', 'rgba(255,95,168,.35)', 1); line('origAvg', '#4cc2ff', 1.8); line('modAvg', '#ff5fa8', 1.8);
  g.lineWidth = 1;
}

settings.exp.orbitStartDeg = settings.exp.orbitStartDeg ?? 90;
ids();
loadSession();
refreshExpUi();
// the experimenter must see the abort button state immediately
applyLocks();

// ---------------------------------------------------------------- UI: presentation / fullscreen
const togglePresentation = () => { document.body.classList.toggle('presentation'); requestAnimationFrame(() => sceneView.resize()); };
const toggleFullscreen = () => {
  if (document.fullscreenElement) void document.exitFullscreen();
  else void document.documentElement.requestFullscreen().catch(() => { /* denied by browser */ });
};
$('btn-present').onclick = togglePresentation;
$('btn-fullscreen').onclick = toggleFullscreen;
window.addEventListener('keydown', (e) => {
  const t = e.target as HTMLElement;
  if (t.tagName === 'INPUT' || t.tagName === 'SELECT') return;
  if (e.key === 'p' || e.key === 'P') togglePresentation();
  else if (e.key === 'f' || e.key === 'F') toggleFullscreen();
  else if (e.key === 'o' || e.key === 'O') cameraPanel.toggleKey();
  else if (e.key === 'Escape' && document.body.classList.contains('presentation')) togglePresentation();
});
document.addEventListener('fullscreenchange', () => requestAnimationFrame(() => sceneView.resize()));

// ---------------------------------------------------------------- picking
{
  const ray = new THREE.Raycaster();
  const el = sceneView.renderer.domElement;
  let down: [number, number] | null = null;
  el.addEventListener('pointerdown', (e) => { down = [e.clientX, e.clientY]; });
  el.addEventListener('pointerup', (e) => {
    if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 4) return;
    const r = el.getBoundingClientRect();
    ray.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), sceneView.camera);
    const hits = [viewOrig, viewMod]
      .filter((v): v is SkeletonView => !!v && v.group.visible)
      .map((v) => v.pick(ray)).filter((h): h is { index: number; distance: number } => h !== null)
      .sort((a, b) => a.distance - b.distance);
    if (hits.length) select(hits[0].index);
  });
}

// ---------------------------------------------------------------- debug panel (4 Hz)
const f = (v: number | null, d = 1, unit = '') => (v === null || !Number.isFinite(v) ? '-' : `${v.toFixed(d)}${unit}`);
const row = (k: string, v: string, c = '') => `<div><span class="k">${k}</span> <span class="${c}">${v}</span></div>`;
function paintDebug(): void {
  const now = performance.now();
  const ax = axisStatusLabel(wsState, status);
  const age = lastRxMs ? now - lastRxMs : null;
  const stale = age !== null && age > 1000;
  const parts = [
    row('Axis Studio', ax.text, ax.level === 'ok' ? 'ok-t' : ax.level === 'bad' ? 'bad-t' : 'warn-t'),
    row('WebSocket', wsState, wsState === 'open' ? 'ok-t' : 'bad-t'),
    row('被験者ビュー', hubLink.status.connected ? `接続中 ${f(hubLink.status.fps, 0)}fps` : '未接続', hubLink.status.connected ? 'ok-t' : 'warn-t'),
    row('記録', recorder.recording ? `REC ${recorder.frames}f 欠損${recorder.seq.missed}` : '停止', recorder.recording ? 'bad-t' : ''),
    row('実験者ウィンドウ', document.visibilityState, document.visibilityState === 'visible' ? '' : 'warn-t'),
    row('受信FPS(ブラウザ)', f(rxRate.rate(now), 0)),
    row('受信FPS(ブリッジ/SDK)', f(status?.bridgeFps ?? null, 0)),
    row('描画FPS', f(renderRate.rate(now), 0)),
    row('最終受信から', age === null ? '-' : f(age, 0, ' ms'), stale ? 'bad-t' : ''),
    row('受信フレーム数', String(framesReceived)),
    row('受信関節数', String(hierarchy?.names.length ?? 0)),
    row('SDK姿勢時刻', latest?.postureTime ? latest.postureTime.join(':') : '-'),
    row('遅延 ブリッジ→ブラウザ', `${f(transportLat.mean, 1)} / max ${f(transportLat.max, 1)} ms`),
    row('遅延 受信→描画', `${f(renderLat.mean, 1)} / max ${f(renderLat.max, 1)} ms`),
  ];
  if (model) {
    const e = model.extent(settings.coords.upAxis);
    parts.push(row('推定身長(上下extent)', `${f(e.max - e.min, 2, ' m')}`));
    parts.push(row('骨オフセット基準', model.restSource));
    parts.push(row('骨長ドリフト(ストリーム/基準)', f(model.boneLengthDrift * 1000, 2, ' mm')));
  }
  if (modInfo) {
    parts.push(modInfo.ok
      ? row('体幹角 入力→出力', `${f(modInfo.inputDeg, 1)}° → ${f(modInfo.outputDeg, 1)}° (Δ${f(modInfo.deltaDeg, 1)}°)`)
      : row('動作改変', `不可: ${modInfo.error}`, 'bad-t'));
  }
  let msgs = '';
  if (model?.degenerateOffsets && model.restSource === 'bvh-file') msgs += '情報: ストリームの非ルート位置は0のため、BVHファイルの骨オフセットで骨格を構成しています。 ';
  else if (model?.degenerateOffsets) msgs += '警告: 非ルート関節のローカル位置がほぼ0で、骨オフセットを取得できません。左パネル「骨オフセット（BVHファイル）」で同じ骨格の .bvh を読み込んでください。 ';
  for (const n of status?.notes ?? []) msgs += `SDK診断: ${n} `;
  for (const n of bvhNotes) msgs += `BVH: ${n} `;
  if (frameError) msgs += `フレームエラー: ${frameError} `;
  if (parseErrors) msgs += `プロトコルエラー ${parseErrors}件 `;
  if (bridgeErrors.length) msgs += `ブリッジ: ${bridgeErrors[bridgeErrors.length - 1]} `;
  $('debug').innerHTML = parts.join('') +
    `<div class="wide" style="color:var(--muted)">遅延はソフトウェア内部で計測できる区間のみ（センサー計測→画面表示のエンドツーエンド遅延ではありません。ブリッジとブラウザが同一PCで時計を共有している前提）。</div>` +
    (msgs ? `<div class="wide">${msgs.replace(/</g, '&lt;')}</div>` : '');
  paintSelected();
  motionPanel.paint(modInfo);
}
function paintSelected(): void {
  const el = $('joint-info');
  if (!model || selected < 0 || !latest || latest.pos.length !== 3 * model.n) { return; }
  const i = selected;
  const v = (a: ArrayLike<number>, o: number, n: number) => Array.from({ length: n }, (_, k) => a[o + k].toFixed(3)).join(', ');
  const qL = new THREE.Quaternion(model.localQuat[4 * i], model.localQuat[4 * i + 1], model.localQuat[4 * i + 2], model.localQuat[4 * i + 3]);
  const eL = new THREE.Euler().setFromQuaternion(qL, 'XYZ');
  const d = (r: number) => THREE.MathUtils.radToDeg(r).toFixed(1);
  const par = model.parents[i];
  el.textContent =
    `name:   ${model.names[i]} (#${i})\nparent: ${par >= 0 ? model.names[par] : '(root)'}\n\n` +
    `[生データ(SDK値)]\n local pos: ${v(latest.pos, 3 * i, 3)}\n local quat(xyzw): ${v(latest.rot, 4 * i, 4)}\n\n` +
    `[変換後(右手系/m)]\n local pos: ${v(model.localPos, 3 * i, 3)}\n local euler XYZ(deg): ${d(eL.x)}, ${d(eL.y)}, ${d(eL.z)}\n` +
    ` world pos: ${v(model.worldPos, 3 * i, 3)}\n world quat(xyzw): ${v(model.worldQuat, 4 * i, 4)}\n\n` +
    `[改変後(Modified)]\n world pos: ${v(model.modifiedPos, 3 * i, 3)}\n world quat(xyzw): ${v(model.modifiedQuat, 4 * i, 4)}`;
}
setInterval(paintDebug, 250);

applyBvhRest();
paintStatus();
client.connect(settings.wsUrl);
