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
}
const STORE_KEY = 'avatar-motion-lab/settings/v1';
const defaults: Settings = {
  wsUrl: 'ws://127.0.0.1:8765', rootLock: false, boneLock: true, grid: true, axes: true, coords: { ...DEFAULT_COORDS },
  mod: { display: 'original', mode: 'fixed', seconds: 5 },
  camera: { ...DEFAULT_CAMERA_STATE },
  pv: { style: { ...DEFAULT_PARTICIPANT_STYLE }, fit: true, hideCursor: true, camera: { ...DEFAULT_CAMERA_STATE } },
  rec: { participant: 'P001', session: 'Session01', trial: 'Trial01', condition: '', notes: '', root: '' },
};
function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) { const p = JSON.parse(raw); return { ...defaults, ...p, coords: { ...DEFAULT_COORDS, ...p.coords }, mod: { ...defaults.mod, ...p.mod }, camera: { ...defaults.camera, ...p.camera },
      pv: { ...defaults.pv, ...p.pv, style: { ...defaults.pv.style, ...p.pv?.style }, camera: { ...defaults.pv.camera, ...p.pv?.camera } }, rec: { ...defaults.rec, ...p.rec } }; }
  } catch { /* storage unavailable: use defaults */ }
  return { ...defaults, coords: { ...DEFAULT_COORDS }, mod: { ...defaults.mod }, camera: { ...defaults.camera },
    pv: { ...defaults.pv, style: { ...defaults.pv.style }, camera: { ...defaults.pv.camera } }, rec: { ...defaults.rec } };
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
    if (was === 'open' && s !== 'open') recorder.onLinkLost();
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
  onRecMessage(m) { recorder.onBridgeMessage(m); if (m.type === 'rec_opened' && !m.ok) recUiError(`フォルダを開けません: ${m.error ?? ''}`); },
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
    if (isNewFrame) recordFrame(m);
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
  onRenders(rows) { recorder.addRenderReports(rows); },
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
function setContent(c: ParticipantContent): void {
  if (c === pvState.content) return;
  const from = pvState.content;
  if (c !== 'blank') blankPrev = c; else if (from !== 'blank') blankPrev = from;
  pvState.content = c;
  pvEl.content.value = c;
  $('qb-blank').textContent = c === 'blank' ? 'Blank 解除' : 'Blank Screen';
  pushParticipantState();
  if (latest) publishPose(latest);
  logEvent('auto', 'participant_content_changed', 'Participant View content', c, { from, to: c });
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
  const rig = resolveMetricRig(model.names, model.parents, model.usedPos);
  converter.update(model, pipeline.modifiedLocalQuat, settings.coords, rig.ok ? rig.rig : null);
  participantRig.advanceTo(epochNow()); // camera angle at the moment this frame is processed
  const info = pipeline.trunk.info, prm = pipeline.trunk.params;
  recorder.addFrame({
    frameId: m.seq, tBridgeMs: m.tBridgeMs, receivedEpochMs: latestArrivalEpoch, elapsedMs: m.tBridgeMs - recorder.startEpochMs, postureTime: m.postureTime,
    missedBefore: obs.missedBefore, presentation: presentationState(), original: converter.original(model), modified: converter.modified(pipeline.modifiedLocalQuat),
    mod: { enabled: info.enabled, mode: prm.mode, gain: prm.gain, baselineDeg: info.baselineDeg, targetOffsetDeg: prm.offsetDeg, targetDeltaDeg: info.targetDeltaDeg,
      appliedDeltaDeg: info.deltaDeg, clamped: info.clamped, phase: 'static', ok: info.ok },
    modDeltaDeg: converter.modDelta,
  });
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
  R.start.disabled = recorder.state !== 'idle'; R.stop.disabled = !on;
  R.qbRec.textContent = on ? 'Stop Recording' : 'Start Recording'; R.qbRec.disabled = recorder.state === 'starting' || recorder.state === 'stopping';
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
  const ev = logEvent('user', label === 'Custom Marker' ? 'custom_marker' : 'marker', label, custom);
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
