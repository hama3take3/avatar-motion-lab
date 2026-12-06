import { type CameraMode, type CameraRig, DEFAULT_SPEED, type OrbitDirection, PRESETS, shortestDelta } from '../camera/rig';

/** What a camera panel drives: the experimenter's CameraController, or the participant's shared rig. */
export interface CameraTarget {
  rig: CameraRig;
  setMode(mode: CameraMode): void;
  /** push the rig's pose to the camera (not needed when the owner renders every frame anyway) */
  applyRig(): void;
  resetManual?(): void;
}
export interface CameraPanelOptions {
  /** element id prefix of the panel ("cam-" or "pcam-") */
  prefix: string;
  /** called just before the user changes something (e.g. to advance a time-based rig to "now") */
  before?(): void;
  /** called after every user change, with a short name of what changed */
  onChange?(what: string, value?: unknown): void;
}

export interface CameraPanelState {
  mode: CameraMode;
  speed: number;
  direction: OrbitDirection;
}
export const DEFAULT_CAMERA_STATE: CameraPanelState = { mode: 'auto', speed: DEFAULT_SPEED, direction: 'cw' };


/** Binds the "Camera Control" section to a CameraController. Shows only the controls the mode needs. */
export function initCameraPanel(ctl: CameraTarget, init: CameraPanelState, onPersist: (s: CameraPanelState) => void, opts: CameraPanelOptions = { prefix: 'cam-' }) {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(opts.prefix + id) as T;
  const before = () => opts.before?.();
  const changed = (what: string, v?: unknown) => opts.onChange?.(what, v);
  const rig = ctl.rig;
  const mode = $('mode') as HTMLSelectElement;
  const speed = $('speed') as HTMLInputElement;
  const dir = $('dir') as HTMLSelectElement;
  const pause = $('pause') as HTMLButtonElement;
  const angle = $('angle') as HTMLInputElement;
  const dist = $('dist') as HTMLInputElement;
  const elev = $('elev') as HTMLInputElement;
  const look = $('look') as HTMLInputElement;
  const presets = $('presets');

  const persist = () => onPersist({ mode: rig.mode, speed: rig.speedDegPerSec, direction: rig.direction });
  const sections = (): void => {
    const m = rig.mode;
    $('auto').hidden = m !== 'auto';
    $('fixed').hidden = m !== 'fixed';
    $('az-row').hidden = m === 'manual';
    $('framing').hidden = m === 'manual';
    $('manual').hidden = m !== 'manual';
  };
  const setMode = (m: CameraMode) => { before(); ctl.setMode(m); mode.value = rig.mode; sections(); persist(); changed('mode', rig.mode); };

  for (const p of PRESETS) {
    const b = document.createElement('button');
    b.textContent = `${p.label} ${p.deg}°`;
    b.dataset.deg = String(p.deg);
    b.onclick = () => { before(); rig.moveTo(p.deg); changed('preset', p.label); };
    presets.appendChild(b);
  }

  rig.setSpeed(init.speed);
  rig.direction = init.direction;
  speed.value = String(rig.speedDegPerSec);
  dir.value = rig.direction;
  setMode(init.mode);

  mode.onchange = () => setMode(mode.value as CameraMode);
  speed.oninput = () => { before(); rig.setSpeed(Number(speed.value)); persist(); changed('orbit_speed', rig.speedDegPerSec); };
  dir.onchange = () => { before(); rig.direction = dir.value as OrbitDirection; persist(); changed('direction', rig.direction); };
  pause.onclick = () => { before(); rig.togglePause(); changed('paused', rig.paused); };
  angle.oninput = () => { before(); rig.setAzimuth(Number(angle.value)); changed('view_angle', rig.azimuthDeg); };
  dist.oninput = () => { before(); rig.setDistance(Number(dist.value)); ctl.applyRig(); changed('distance', rig.distance); };
  elev.oninput = () => { before(); rig.setElevation(Number(elev.value)); ctl.applyRig(); changed('elevation', rig.elevationDeg); };
  look.oninput = () => { before(); rig.setLookAt(Number(look.value)); ctl.applyRig(); changed('lookat_height', rig.lookAtHeight); };
  $('reset').onclick = () => {
    // framing only; the current azimuth / speed / direction are kept so the view does not jump around
    before();
    if (rig.mode === 'manual') ctl.resetManual?.();
    else { rig.resetFraming(); ctl.applyRig(); }
    changed('reset');
  };

  let lastText = 0;
  const idle = (el: HTMLElement) => document.activeElement !== el;
  return {
    toggleKey(): void { if (rig.mode === 'auto') { before(); rig.togglePause(); changed('paused', rig.paused); } },
    /** call every frame; DOM text is refreshed at ~10 Hz */
    paint(nowMs: number): void {
      if (nowMs - lastText < 100) return;
      lastText = nowMs;
      const az = rig.azimuthDeg;
      pause.textContent = rig.paused ? 'Resume' : 'Pause';
      $('speed-val').textContent = `${rig.speedDegPerSec} °/s`;
      const w = rig.angularVelocity;
      $('period').textContent = rig.paused
        ? `一時停止中（再開すると ${rig.speedDegPerSec} °/s、一周 ${rig.periodSec.toFixed(1)} s）`
        : `現在の角速度: ${rig.direction === 'cw' ? '+' : '−'}${Math.abs(w).toFixed(1)} °/s ／ Rotation Period（360°）: ${rig.periodSec.toFixed(1)} s`;
      $('az-row').textContent = `Current Azimuth: ${az.toFixed(1)}°${rig.moving ? '（移動中）' : ''}`;
      $('angle-val').textContent = `${Math.round(az)}°`;
      if (idle(angle)) angle.value = String(Math.round(az) % 361);
      presets.querySelectorAll('button').forEach((b) => {
        b.classList.toggle('on', Math.abs(shortestDelta(az, Number(b.dataset.deg))) < 0.5);
      });
      $('dist-val').textContent = `${rig.distance.toFixed(1)} m`;
      $('elev-val').textContent = `${rig.elevationDeg.toFixed(0)}°`;
      $('look-val').textContent = `${rig.lookAtHeight.toFixed(2)} m`;
      if (idle(dist)) dist.value = String(rig.distance);
      if (idle(elev)) elev.value = String(rig.elevationDeg);
      if (idle(look)) look.value = String(rig.lookAtHeight);
    },
  };
}
