import * as THREE from 'three';
import { type CoordSettings, subjectQuaternion } from '../skeleton/coords';
import type { SkeletonModel } from '../skeleton/SkeletonModel';

const FINGER = /(Thumb|Index|Middle|Ring|Pinky)/;
const COLORS = { joint: 0x4cc2ff, finger: 0x8ad8ff, bone: 0xdfe6ee, selected: 0xff9f1a };

/** Spheres for joints, cylinders for bones. Instanced: 2 draw calls regardless of joint count. */
export class SkeletonView {
  private joints: THREE.InstancedMesh;
  private bones: THREE.InstancedMesh;
  private boneChild: number[] = [];
  private radius: number[];
  private selected = -1;
  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly v = new THREE.Vector3();
  private readonly s = new THREE.Vector3();
  private readonly up = new THREE.Vector3(0, 1, 0);
  readonly group = new THREE.Group();

  constructor(private model: SkeletonModel, private parent: THREE.Object3D) {
    const n = model.n;
    this.radius = model.names.map((name) => (FINGER.test(name) ? 0.007 : 0.02));
    this.joints = new THREE.InstancedMesh(new THREE.SphereGeometry(1, 14, 10),
      new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.5 }), n);
    for (let i = 0; i < n; i++) {
      if (model.parents[i] >= 0) this.boneChild.push(i);
      this.joints.setColorAt(i, new THREE.Color(FINGER.test(model.names[i]) ? COLORS.finger : COLORS.joint));
    }
    this.bones = new THREE.InstancedMesh(new THREE.CylinderGeometry(1, 1, 1, 8, 1, false),
      new THREE.MeshStandardMaterial({ color: COLORS.bone, roughness: 0.7 }), Math.max(1, this.boneChild.length));
    this.bones.count = this.boneChild.length;
    for (const mesh of [this.joints, this.bones]) {
      mesh.frustumCulled = false;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      this.group.add(mesh);
    }
    parent.add(this.group);
  }

  setSubjectOrientation(c: CoordSettings): void {
    const [x, y, z, w] = subjectQuaternion(c);
    this.group.quaternion.set(x, y, z, w);
  }

  setSelected(idx: number): void {
    const col = (i: number) => new THREE.Color(i === this.selected ? COLORS.selected
      : FINGER.test(this.model.names[i]) ? COLORS.finger : COLORS.joint);
    const old = this.selected;
    this.selected = idx;
    if (old >= 0) this.joints.setColorAt(old, col(old));
    if (idx >= 0) this.joints.setColorAt(idx, col(idx));
    if (this.joints.instanceColor) this.joints.instanceColor.needsUpdate = true;
  }

  /** Pick the nearest joint under a ray in *scene* space; returns joint index or -1. */
  pick(raycaster: THREE.Raycaster): number {
    this.group.updateMatrixWorld(true);
    const hit = raycaster.intersectObject(this.joints, false)[0];
    return hit?.instanceId ?? -1;
  }

  update(): void {
    const wp = this.model.worldPos;
    for (let i = 0; i < this.model.n; i++) {
      const r = this.radius[i] * (i === this.selected ? 1.5 : 1);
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
      this.m.compose(this.v, this.q, this.s.set(0.008, len, 0.008));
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
