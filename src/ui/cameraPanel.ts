import type { CameraController } from '../camera/controller';
import { type CameraMode, DEFAULT_SPEED, type OrbitDirection, PRESETS, shortestDelta } from '../camera/rig';

export interface CameraPanelState {
  mode: CameraMode;
  speed: number;
  direction: OrbitDirection;
}
export const DEFAULT_CAMERA_STATE: CameraPanelState = { mode: 'auto', speed: DEFAULT_SPEED, direction: 'cw' };

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

/** Binds the "Camera Control" section to a CameraController. Shows only the controls the mode needs. */
export function initCameraPanel(ctl: CameraController, init: CameraPanelState, onPersist: (s: CameraPanelState) => void) {
  const rig = ctl.rig;
  const mode = $('cam-mode') as HTMLSelectElement;
  const speed = $('cam-speed') as HTMLInputElement;
  const dir = $('cam-dir') as HTMLSelectElement;
  const pause = $('cam-pause') as HTMLButtonElement;
  const angle = $('cam-angle') as HTMLInputElement;
  const dist = $('cam-dist') as HTMLInputElement;
  const elev = $('cam-elev') as HTMLInputElement;
  const look = $('cam-look') as HTMLInputElement;
  const presets = $('cam-presets');

  const persist = () => onPersist({ mode: rig.mode, speed: rig.speedDegPerSec, direction: rig.direction });
  const sections = (): void => {
    const m = rig.mode;
    $('cam-auto').hidden = m !== 'auto';
    $('cam-fixed').hidden = m !== 'fixed';
    $('cam-az-row').hidden = m === 'manual';
    $('cam-framing').hidden = m === 'manual';
    $('cam-manual').hidden = m !== 'manual';
  };
  const setMode = (m: CameraMode) => { ctl.setMode(m); mode.value = rig.mode; sections(); persist(); };

  for (const p of PRESETS) {
    const b = document.createElement('button');
    b.textContent = `${p.label} ${p.deg}°`;
    b.dataset.deg = String(p.deg);
    b.onclick = () => rig.moveTo(p.deg);
    presets.appendChild(b);
  }

  rig.setSpeed(init.speed);
  rig.direction = init.direction;
  speed.value = String(rig.speedDegPerSec);
  dir.value = rig.direction;
  setMode(init.mode);

  mode.onchange = () => setMode(mode.value as CameraMode);
  speed.oninput = () => { rig.setSpeed(Number(speed.value)); persist(); };
  dir.onchange = () => { rig.direction = dir.value as OrbitDirection; persist(); };
  pause.onclick = () => rig.togglePause();
  angle.oninput = () => rig.setAzimuth(Number(angle.value));
  dist.oninput = () => { rig.setDistance(Number(dist.value)); ctl.applyRig(); };
  elev.oninput = () => { rig.setElevation(Number(elev.value)); ctl.applyRig(); };
  look.oninput = () => { rig.setLookAt(Number(look.value)); ctl.applyRig(); };
  $('cam-reset').onclick = () => {
    // framing only; the current azimuth / speed / direction are kept so the view does not jump around
    if (rig.mode === 'manual') ctl.resetManual();
    else { rig.resetFraming(); ctl.applyRig(); }
  };

  let lastText = 0;
  const idle = (el: HTMLElement) => document.activeElement !== el;
  return {
    toggleKey(): void { if (rig.mode === 'auto') rig.togglePause(); },
    /** call every frame; DOM text is refreshed at ~10 Hz */
    paint(nowMs: number): void {
      if (nowMs - lastText < 100) return;
      lastText = nowMs;
      const az = rig.azimuthDeg;
      pause.textContent = rig.paused ? 'Resume' : 'Pause';
      $('cam-speed-val').textContent = `${rig.speedDegPerSec} °/s`;
      const w = rig.angularVelocity;
      $('cam-period').textContent = rig.paused
        ? `一時停止中（再開すると ${rig.speedDegPerSec} °/s、一周 ${rig.periodSec.toFixed(1)} s）`
        : `現在の角速度: ${rig.direction === 'cw' ? '+' : '−'}${Math.abs(w).toFixed(1)} °/s ／ Rotation Period（360°）: ${rig.periodSec.toFixed(1)} s`;
      $('cam-az-row').textContent = `Current Azimuth: ${az.toFixed(1)}°${rig.moving ? '（移動中）' : ''}`;
      $('cam-angle-val').textContent = `${Math.round(az)}°`;
      if (idle(angle)) angle.value = String(Math.round(az) % 361);
      presets.querySelectorAll('button').forEach((b) => {
        b.classList.toggle('on', Math.abs(shortestDelta(az, Number(b.dataset.deg))) < 0.5);
      });
      $('cam-dist-val').textContent = `${rig.distance.toFixed(1)} m`;
      $('cam-elev-val').textContent = `${rig.elevationDeg.toFixed(0)}°`;
      $('cam-look-val').textContent = `${rig.lookAtHeight.toFixed(2)} m`;
      if (idle(dist)) dist.value = String(rig.distance);
      if (idle(elev)) elev.value = String(rig.elevationDeg);
      if (idle(look)) look.value = String(rig.lookAtHeight);
    },
  };
}
