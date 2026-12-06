import * as THREE from 'three';
import { type CoordSettings, subjectQuaternion } from '../skeleton/coords';
import type { SkeletonModel } from '../skeleton/SkeletonModel';

const FINGER = /(Thumb|Index|Middle|Ring|Pinky)/;
export type PoseKind = 'original' | 'modified';
/** Original = blue/grey, Modified = magenta/pink, selected joint = yellow (same in both). */
const PALETTE = {
  original: { joint: 0x4cc2ff, finger: 0x8ad8ff, bone: 0xdfe6ee },
  modified: { joint: 0xff5fa8, finger: 0xff9cc8, bone: 0xffd2e6 },
  selected: 0xffe14d,
};

/** Custom look (Participant View). Colours are CSS hex strings; scales multiply the default sizes. */
export interface SkeletonStyle {
  jointColor: string;
  boneColor: string;
  jointScale: number;
  boneScale: number;
}

/** Spheres for joints, cylinders for bones. Instanced: 2 draw calls regardless of joint count. */
export class SkeletonView {
  private joints: THREE.InstancedMesh;
  private bones: THREE.InstancedMesh;
  private boneChild: number[] = [];
  private radius: number[];
  private selected = -1;
  private style: SkeletonStyle | null = null;
  private boneRadius = 0.008;
  private jointScale = 1;
  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly v = new THREE.Vector3();
  private readonly s = new THREE.Vector3();
  private readonly up = new THREE.Vector3(0, 1, 0);
  readonly group = new THREE.Group();

  constructor(private model: SkeletonModel, private parent: THREE.Object3D, readonly kind: PoseKind = 'original') {
    const n = model.n;
    this.radius = model.names.map((name) => (FINGER.test(name) ? 0.007 : 0.02));
    this.joints = new THREE.InstancedMesh(new THREE.SphereGeometry(1, 14, 10),
      new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.5 }), n);
    for (let i = 0; i < n; i++) {
      if (model.parents[i] >= 0) this.boneChild.push(i);
      this.joints.setColorAt(i, new THREE.Color(FINGER.test(model.names[i]) ? PALETTE[kind].finger : PALETTE[kind].joint));
    }
    this.bones = new THREE.InstancedMesh(new THREE.CylinderGeometry(1, 1, 1, 8, 1, false),
      new THREE.MeshStandardMaterial({ color: PALETTE[kind].bone, roughness: 0.7 }), Math.max(1, this.boneChild.length));
    this.bones.count = this.boneChild.length;
    for (const mesh of [this.joints, this.bones]) {
      mesh.frustumCulled = false;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      this.group.add(mesh);
    }
    parent.add(this.group);
  }

  /** Override the palette (null = default palette). Selection highlighting is unaffected. */
  setStyle(style: SkeletonStyle | null): void {
    this.style = style;
    this.jointScale = style ? style.jointScale : 1;
    this.boneRadius = 0.008 * (style ? style.boneScale : 1);
    (this.bones.material as THREE.MeshStandardMaterial).color.set(style ? style.boneColor : PALETTE[this.kind].bone);
    for (let i = 0; i < this.model.n; i++) this.joints.setColorAt(i, this.jointColor(i));
    if (this.joints.instanceColor) this.joints.instanceColor.needsUpdate = true;
  }

  private jointColor(i: number): THREE.Color {
    if (i === this.selected) return new THREE.Color(PALETTE.selected);
    if (this.style) return new THREE.Color(this.style.jointColor);
    return new THREE.Color(FINGER.test(this.model.names[i]) ? PALETTE[this.kind].finger : PALETTE[this.kind].joint);
  }

  setSubjectOrientation(c: CoordSettings): void {
    const [x, y, z, w] = subjectQuaternion(c);
    this.group.quaternion.set(x, y, z, w);
  }

  setSelected(idx: number): void {
    const old = this.selected;
    this.selected = idx;
    if (old >= 0) this.joints.setColorAt(old, this.jointColor(old));
    if (idx >= 0) this.joints.setColorAt(idx, this.jointColor(idx));
    if (this.joints.instanceColor) this.joints.instanceColor.needsUpdate = true;
  }

  /** Pick the nearest joint under a ray in *scene* space (null when nothing is hit). */
  pick(raycaster: THREE.Raycaster): { index: number; distance: number } | null {
    this.group.updateMatrixWorld(true);
    const hit = raycaster.intersectObject(this.joints, false)[0];
    return hit?.instanceId === undefined ? null : { index: hit.instanceId, distance: hit.distance };
  }

  update(): void {
    const wp = this.kind === 'original' ? this.model.worldPos : this.model.modifiedPos;
    for (let i = 0; i < this.model.n; i++) {
      const r = this.radius[i] * this.jointScale * (i === this.selected ? 1.5 : 1);
      this.m.compose(this.v.set(wp[3 * i], wp[3 * i + 1], wp[3 * i + 2]), this.q.identity(), this.s.set(r, r, r));
      this.joints.setMatrixAt(i, this.m);
    }
    this.joints.instanceMatrix.needsUpdate = true;
    const a = new THREE.Vector3(), b = new THREE.Vector3();
    this.boneChild.forEach((c, k) => {
      const p = this.model.parents[c];
      a.set(wp[3 * p], wp[3 * p + 1], wp[3 * p + 2]);
      b.set(wp[3 * c], wp[3 * c + 1], wp[3 * c + 2]);
      const len = a.distanceTo(b);
      if (len < 1e-6) { this.m.makeScale(0, 0, 0); this.bones.setMatrixAt(k, this.m); return; }
      this.v.copy(a).add(b).multiplyScalar(0.5);
      this.q.setFromUnitVectors(this.up, b.sub(a).normalize());
      this.m.compose(this.v, this.q, this.s.set(this.boneRadius, len, this.boneRadius));
      this.bones.setMatrixAt(k, this.m);
    });
    this.bones.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    this.parent.remove(this.group);
    for (const mesh of [this.joints, this.bones]) {
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
      mesh.dispose();
    }
  }
}
