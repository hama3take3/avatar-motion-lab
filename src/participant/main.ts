import { RateCounter } from '../debug/stats';
import type { RenderReport } from '../record/columns';
import { type Heartbeat, type HubMessage, CHANNEL_NAME, epochNow } from '../sync/protocol';
import { ParticipantScene } from './ParticipantScene';

/**
 * Participant View window: no GUI, no mouse camera. It renders what the experimenter window sends
 * (state, camera snapshots, the latest pose) and reports its health and every rendered frame back.
 */
const id = `pv-${Math.random().toString(36).slice(2, 10)}`;
const stage = document.getElementById('stage') as HTMLElement;
const hint = document.getElementById('hint') as HTMLElement;
const scene = new ParticipantScene(stage);
const channel = new BroadcastChannel(CHANNEL_NAME);
const fps = new RateCounter(1000);
let stateVersion = -1;
let lastStateRequest = 0;
let haveState = false;

channel.onmessage = (ev: MessageEvent<HubMessage>) => {
  const m = ev.data;
  if (!m || typeof m !== 'object') return;
  switch (m.t) {
    case 'state':
      if (m.state.version >= stateVersion) {
        stateVersion = m.state.version; haveState = true;
        scene.applyState(m.state);
        document.body.classList.toggle('nocursor', m.state.hideCursor);
      }
      break;
    case 'camera': scene.applyCamera(m.cam); break;
    case 'pose': scene.setPose(m.frameId, epochNow(), m.pos); break; // newest wins; older ones are overwritten
    case 'close': window.close(); break;
  }
};

const hello = () => channel.postMessage({ t: 'hello', id, epochMs: epochNow() });
hello();

// ---- fullscreen / hint ------------------------------------------------------------------------
const toggleFullscreen = () => {
  if (document.fullscreenElement) void document.exitFullscreen();
  else void document.documentElement.requestFullscreen().catch(() => { /* needs a user gesture */ });
};
const hideHint = () => hint.classList.add('gone');
window.addEventListener('dblclick', () => { toggleFullscreen(); hideHint(); });
window.addEventListener('keydown', (e) => {
  if (e.key === 'f' || e.key === 'F' || e.key === 'F11') { if (e.key !== 'F11') toggleFullscreen(); hideHint(); }
  if (e.key === 'c' || e.key === 'C') document.body.classList.toggle('nocursor');
});
window.addEventListener('click', hideHint, { once: true });
setTimeout(hideHint, 8000);
document.addEventListener('fullscreenchange', () => { hint.classList.toggle('gone', !!document.fullscreenElement); scene.resize(); });
window.addEventListener('resize', () => scene.resize());
window.addEventListener('pagehide', () => channel.postMessage({ t: 'bye', id }));

// ---- render loop + reports ----------------------------------------------------------------------
let rows: RenderReport[] = [];
let renderIndex = 0;
let lastRender = 0;
let lastReportAt = 0;
let lastBeat = 0;
let lastInfo = scene.frame();
(window as unknown as { __participant?: unknown }).__participant = { get info() { return lastInfo; } }; // read by automated tests

function loop(): void {
  requestAnimationFrame(loop);
  const now = epochNow();
  const info = scene.frame(now);
  lastInfo = info;
  fps.tick(performance.now());
  rows.push({
    index: ++renderIndex, epochMs: now, frameId: info.frameId, newFrame: info.newFrame, frameAgeMs: info.frameAgeMs,
    intervalMs: lastRender ? now - lastRender : null, content: info.content, skeletonVisible: info.skeletonVisible, cameraMode: info.cameraMode,
    azimuthDeg: info.azimuthDeg, elevationDeg: info.elevationDeg, distanceM: info.distanceM, lookAtHeightM: info.lookAtHeightM,
    width: info.width, height: info.height, fullscreen: !!document.fullscreenElement,
  });
  lastRender = now;
  if (now - lastReportAt >= 250 || rows.length > 120) flushReports(now);
  if (now - lastBeat >= 500) heartbeat(now);
}
function flushReports(now: number): void {
  lastReportAt = now;
  if (rows.length) { channel.postMessage({ t: 'renders', id, rows }); rows = []; }
}
function heartbeat(now: number): void {
  lastBeat = now;
  const hb: Heartbeat = {
    t: 'hb', id, epochMs: now, fps: fps.rate(performance.now()) ?? 0, width: lastInfo.width, height: lastInfo.height,
    fullscreen: !!document.fullscreenElement, visibility: document.visibilityState === 'hidden' ? 'hidden' : 'visible',
    lastFrameId: lastInfo.frameId, content: lastInfo.content, azimuthDeg: lastInfo.azimuthDeg, stateVersion,
  };
  channel.postMessage(hb);
  // no state yet (the experimenter window was closed / reloaded): keep asking
  if (!haveState && now - lastStateRequest > 1000) { lastStateRequest = now; hello(); }
}
// A hidden window's rAF stops; a slow timer keeps the heartbeat alive so the experimenter sees "hidden", not "lost".
setInterval(() => { if (document.visibilityState === 'hidden') heartbeat(epochNow()); }, 1000);
requestAnimationFrame(loop);
