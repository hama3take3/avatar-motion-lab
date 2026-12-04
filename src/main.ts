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
import { defaultFraming } from './camera/rig';
import { DEFAULT_CAMERA_STATE, initCameraPanel, type CameraPanelState } from './ui/cameraPanel';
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
}
const STORE_KEY = 'avatar-motion-lab/settings/v1';
const defaults: Settings = {
  wsUrl: 'ws://127.0.0.1:8765', rootLock: false, boneLock: true, grid: true, axes: true, coords: { ...DEFAULT_COORDS },
  mod: { display: 'original', mode: 'fixed', seconds: 5 },
  camera: { ...DEFAULT_CAMERA_STATE },
};
function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) { const p = JSON.parse(raw); return { ...defaults, ...p, coords: { ...DEFAULT_COORDS, ...p.coords }, mod: { ...defaults.mod, ...p.mod }, camera: { ...defaults.camera, ...p.camera } }; }
  } catch { /* storage unavailable: use defaults */ }
  return { ...defaults, coords: { ...DEFAULT_COORDS }, mod: { ...defaults.mod }, camera: { ...defaults.camera } };
}
const settings = loadSettings();
const saveSettings = () => { try { localStorage.setItem(STORE_KEY, JSON.stringify(settings)); } catch { /* ignore */ } };

// ---------------------------------------------------------------- application state
const sceneView = new SceneView($('viewport'));
const cameraCtl = new CameraController(sceneView);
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
    wsState = s; wsDetail = detail;
    if (s !== 'open') status = null;
    paintStatus();
  },
  onHello(m) { fillConfig(m.config, true); },
  onStatus(m) { status = m; if (!configDirty) fillConfig(m.config, false); paintStatus(); },
  onHierarchy(m) { setHierarchy(m); },
  onFrame(m) {
    const now = performance.now();
    framesReceived++; lastRxMs = now; rxRate.tick(now);
    if (m.source !== lastSource) { lastSource = m.source; updateBanner(); }
    transportLat.push(Date.now() - m.tBridgeMs);
    latest = m; latestArrivalMs = now; // newest wins: older unrendered frames are simply replaced
  },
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
}

function loop(now: number): void {
  requestAnimationFrame(loop);
  renderRate.tick(now);
  if (model && viewOrig && viewMod && latest && (latest.seq !== appliedSeq || dirty)) {
    const isNewFrame = latest.seq !== appliedSeq;
    try {
      // Motion Input: measured pose (never modified below)
      model.prepare(latest.pos, latest.rot, {
        coords: settings.coords, rootLock: settings.rootLock, lockBoneLengths: settings.boneLock,
      });
      model.solve(model.localQuat, model.worldPos, model.worldQuat);
      // Motion Modifier -> Motion Output: separate buffer, same root / offsets
      pipeline.process(model, now, isNewFrame);
      modInfo = pipeline.trunk.info;
      model.solve(pipeline.modifiedLocalQuat, model.modifiedPos, model.modifiedQuat);
      if (viewOrig.group.visible) viewOrig.update();
      if (viewMod.group.visible) viewMod.update();
      frameError = '';
      if (isNewFrame) renderLat.push(now - latestArrivalMs);
      appliedSeq = latest.seq;
      if (!fitted) { fitView('front'); fitted = true; }
    } catch (e) {
      frameError = (e as Error).message + ' (waiting for a matching hierarchy message)';
      appliedSeq = latest.seq;
    }
    dirty = false;
    $('empty').hidden = true;
  }
  cameraCtl.tick(now);   // camera only: independent of the motion data / pipeline above
  cameraPanel.paint(now);
  sceneView.render();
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
bind('opt-rootlock', () => settings.rootLock, (v) => { settings.rootLock = v; });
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
  onDisplay(m) { displayMode = m; applyLayout(); },
  onParams() { dirty = true; },
  onPersist(p) { settings.mod = { ...p }; saveSettings(); },
});

// ---------------------------------------------------------------- UI: camera control (Phase 2.5)
const cameraPanel = initCameraPanel(cameraCtl, settings.camera, (c) => { settings.camera = { ...c }; saveSettings(); });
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
