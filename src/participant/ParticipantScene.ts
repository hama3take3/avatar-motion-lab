import { CameraRig, defaultFraming, type RigSnapshot } from '../camera/rig';
import { SceneView } from '../render/SceneView';
import { SkeletonView } from '../render/SkeletonView';
import { SkeletonModel } from '../skeleton/SkeletonModel';
import { type ParticipantContent, type ParticipantState, DEFAULT_PARTICIPANT_STYLE, epochNow } from '../sync/protocol';

export interface RenderInfo {
  frameId: number | null;
  newFrame: boolean;
  /** render time minus the arrival time of the displayed motion frame (ms) */
  frameAgeMs: number | null;
  content: ParticipantContent;
  skeletonVisible: boolean;
  cameraMode: string;
  azimuthDeg: number;
  elevationDeg: number;
  /** distance actually used (after the fit-to-window floor) */
  distanceM: number;
  lookAtHeightM: number;
  width: number;
  height: number;
}

/**
 * Everything the subject sees: plain background, ONE skeleton, no grid / axes / GUI, no mouse camera.
 * The same class draws the real Participant View window and the experimenter's preview, so the two
 * cannot drift apart. The camera is a CameraRig that is advanced with absolute time (epoch ms).
 */
export class ParticipantScene {
  readonly view: SceneView;
  readonly rig: CameraRig;
  state: ParticipantState = {
    version: 0, content: 'modified', style: { ...DEFAULT_PARTICIPANT_STYLE }, coords: { upAxis: 'y', handedness: 'right', yawDeg: 0, unit: 'cm' },
    names: null, parents: null, framing: null, fitToWindow: true, hideCursor: true,
  };
  private model: SkeletonModel | null = null;
  private skeleton: SkeletonView | null = null;
  private poseFrameId: number | null = null;
  private poseEpoch = 0;
  private reportedFrameId: number | null = null;
  private haveData = false;
  private skeletonKey = '';

  /** @param rig share an existing rig (the experimenter's authoritative participant camera) or create a private one */
  constructor(container: HTMLElement, rig?: CameraRig) {
    this.view = new SceneView(container, { helpers: false, interactive: false, background: 0x0b0d10 });
    this.rig = rig ?? new CameraRig();
    this.rig.setMode('auto');
    this.applyState(this.state);
  }

  /** Apply a (possibly newer) state. Rebuilds the skeleton only when the joint structure changes. */
  applyState(s: ParticipantState): void {
    this.state = s;
    this.view.setBackground(s.style.background);
    const key = s.names && s.parents ? `${s.names.join('|')}#${s.parents.join(',')}` : '';
    if (key !== this.skeletonKey) {
      this.skeletonKey = key;
      this.skeleton?.dispose();
      this.skeleton = null; this.model = null; this.haveData = false;
      if (s.names && s.parents) {
        this.model = new SkeletonModel(s.names, s.parents);
        this.skeleton = new SkeletonView(this.model, this.view.subject, 'original');
      }
    }
    if (this.skeleton) {
      this.skeleton.setSubjectOrientation(s.coords);
      this.skeleton.setStyle({ jointColor: s.style.jointColor, boneColor: s.style.boneColor, jointScale: s.style.jointScale, boneScale: s.style.boneScale });
    }
    this.dirty = true;
  }

  applyCamera(snap: RigSnapshot): void {
    this.rig.restore(snap);
  }

  private dirty = true;

  /** Latest pose wins: the previous one is simply overwritten (no queue). */
  setPose(frameId: number, receivedEpochMs: number, pos: Float32Array | null): void {
    if (!this.model || !pos || pos.length !== this.model.worldPos.length) { this.haveData = false; return; }
    this.model.worldPos.set(pos);
    this.poseFrameId = frameId; this.poseEpoch = receivedEpochMs; this.haveData = true; this.dirty = true;
  }

  /** Minimal distance that keeps the whole body in view for the current aspect ratio. */
  fitDistance(): number | null {
    const f = this.state.framing;
    if (!f) return null;
    const { width, height } = this.view.size;
    return defaultFraming(f.bodyHeight, f.centerY, 0, this.view.camera.fov, Math.max(0.1, width / Math.max(1, height))).distance;
  }

  /** Advance the camera, update the skeleton and draw. Returns what was drawn (for the presentation log). */
  frame(nowEpochMs: number = epochNow()): RenderInfo {
    this.rig.advanceTo(nowEpochMs);
    const fit = this.state.fitToWindow ? this.fitDistance() : null;
    const distance = fit === null ? this.rig.distance : Math.max(this.rig.distance, fit);
    const p = this.rig.pose(distance);
    this.view.applyPose(p.pos, p.target);
    const visible = this.state.content !== 'blank' && this.haveData && !!this.skeleton;
    if (this.skeleton) {
      this.skeleton.group.visible = visible;
      if (visible && this.dirty) { this.skeleton.update(); }
    }
    this.dirty = false;
    this.view.render();
    const newFrame = visible && this.poseFrameId !== this.reportedFrameId;
    if (visible) this.reportedFrameId = this.poseFrameId;
    const { width, height } = this.view.size;
    return {
      frameId: visible ? this.poseFrameId : null, newFrame, frameAgeMs: visible ? nowEpochMs - this.poseEpoch : null,
      content: this.state.content, skeletonVisible: visible, cameraMode: this.rig.mode,
      azimuthDeg: this.rig.azimuthDeg, elevationDeg: this.rig.elevationDeg, distanceM: distance, lookAtHeightM: this.rig.lookAtHeight, width, height,
    };
  }

  resize(): void {
    this.view.resize();
  }

  dispose(): void {
    this.skeleton?.dispose();
    this.view.dispose();
  }
}
