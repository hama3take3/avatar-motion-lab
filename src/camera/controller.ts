import type { SceneView } from '../render/SceneView';
import { type CameraMode, CameraRig } from './rig';

/**
 * Glue between the pure CameraRig and the SceneView. It only ever touches the camera (never the
 * subject group, the skeleton or the motion pipeline), and arbitrates between the automatic rig
 * and OrbitControls so the two never fight: exactly one of them drives the camera at a time.
 */
export class CameraController {
  readonly rig = new CameraRig();
  private lastMs = -1;

  constructor(private view: SceneView) {
    this.view.controls.enabled = false; // Auto Orbit is the default mode
    this.applyRig();
  }

  get mode(): CameraMode { return this.rig.mode; }

  setMode(mode: CameraMode): void {
    const prev = this.rig.mode;
    if (mode === prev) return;
    if (prev === 'manual') {
      // continue from wherever the user left the camera (including panning)
      const c = this.view.camera.position, t = this.view.controls.target;
      this.rig.adoptPose([c.x, c.y, c.z], [t.x, t.y, t.z]);
    }
    if (mode === 'manual') this.applyRig(); // make sure the camera sits exactly on the rig's pose first
    this.rig.setMode(mode);
    this.view.controls.enabled = mode === 'manual';
    if (mode === 'manual') this.view.controls.update(); // OrbitControls takes over from this pose
  }

  /** Per-frame update from the rAF timestamp (ms). Independent of motion data and frame rate. */
  tick(nowMs: number): void {
    const dt = this.lastMs < 0 ? 0 : (nowMs - this.lastMs) / 1000;
    this.lastMs = nowMs;
    if (this.rig.mode === 'manual') return;
    this.rig.update(dt);
    this.applyRig();
  }

  /** Reset Camera while in Manual mode: framing defaults, keeping the current azimuth. */
  resetManual(): void {
    const c = this.view.camera.position, t = this.view.controls.target;
    this.rig.adoptPose([c.x, c.y, c.z], [t.x, t.y, t.z]); // keep the azimuth the user chose
    this.rig.resetFraming();
    const p = this.rig.pose();
    this.view.applyPose(p.pos, p.target);
    this.view.controls.update();
  }

  /** Apply the rig's pose right now (after changing distance / elevation / look-at). */
  applyRig(): void {
    if (this.rig.mode === 'manual') return;
    const p = this.rig.pose();
    this.view.applyPose(p.pos, p.target);
  }
}
