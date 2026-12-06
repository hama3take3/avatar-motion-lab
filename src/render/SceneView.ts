import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

export type ViewName = 'front' | 'back' | 'left' | 'right' | 'oblique';

/**
 * Scene conventions (after input conversion): Y up, right-handed, metres, floor = XZ plane.
 * The subject is expected to face +Z. "left"/"right" refer to the SUBJECT's left/right:
 * facing +Z, the subject's left hand is on the +X side.
 */
export class SceneView {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(45, 1, 0.05, 100);
  readonly renderer: THREE.WebGLRenderer;
  readonly controls: OrbitControls;
  readonly subject = new THREE.Group();
  private grid = new THREE.GridHelper(10, 20, 0x5a6270, 0x333a45);
  private axes = new THREE.AxesHelper(0.6);
  private ro: ResizeObserver;

  /**
   * @param opts.helpers     show the floor grid and axes (false for the Participant View)
   * @param opts.interactive let the mouse move the camera through OrbitControls (false: never)
   * @param opts.background  scene background colour
   */
  constructor(private container: HTMLElement, opts: { helpers?: boolean; interactive?: boolean; background?: number } = {}) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    container.appendChild(this.renderer.domElement);
    this.scene.background = new THREE.Color(opts.background ?? 0x14171c);
    this.scene.add(new THREE.AmbientLight(0xffffff, 0.8));
    const sun = new THREE.DirectionalLight(0xffffff, 1.2);
    sun.position.set(2, 4, 3);
    this.scene.add(sun, this.grid, this.axes, this.subject);
    this.camera.position.set(0, 1, 3);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = false; // damping adds perceived lag
    this.controls.target.set(0, 0.9, 0);
    // keep Manual mode inside the range the camera rig can represent (no jump when switching modes)
    if (opts.helpers === false) { this.grid.visible = false; this.axes.visible = false; }
    if (opts.interactive === false) { this.controls.enabled = false; this.controls.dispose(); } // no listeners at all
    this.controls.minDistance = 0.5;
    this.controls.maxDistance = 10;
    this.controls.minPolarAngle = THREE.MathUtils.degToRad(10);  // elevation +80 deg
    this.controls.maxPolarAngle = THREE.MathUtils.degToRad(100); // elevation -10 deg
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(container);
    this.resize();
  }

  resize(): void {
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  setBackground(color: string | number): void {
    this.scene.background = new THREE.Color(color);
  }

  setHelpers(grid: boolean, axes: boolean): void {
    this.grid.visible = grid;
    this.axes.visible = axes;
  }

  /** Place the camera so a body of the given height (m) fits entirely in the viewport. */
  setView(view: ViewName, height: number, centerY: number, extraHalfWidth = 0): void {
    const vFov = THREE.MathUtils.degToRad(this.camera.fov);
    const hFovHalf = Math.atan(Math.tan(vFov / 2) * this.camera.aspect);
    const halfV = Math.max(height, 0.5) * 0.65;                  // margin; arms can extend beyond height/2 laterally
    const halfH = Math.max(halfV, 0.9 + extraHalfWidth);         // side-by-side needs more width
    const dist = Math.max(halfV / Math.tan(vFov / 2), halfH / Math.tan(hFovHalf)) + 0.5;
    const dir: Record<ViewName, [number, number, number]> = {
      front: [0, 0, 1], back: [0, 0, -1], left: [1, 0, 0], right: [-1, 0, 0],
      oblique: [0.6, 0.25, 0.75],
    };
    const d = new THREE.Vector3(...dir[view]).normalize();
    this.controls.target.set(0, centerY, 0);
    this.camera.position.copy(d.multiplyScalar(dist)).add(this.controls.target);
    this.camera.up.set(0, 1, 0);
    this.controls.update();
  }

  /** Set the camera from the camera rig (Auto / Fixed). OrbitControls must be disabled meanwhile. */
  applyPose(pos: [number, number, number], target: [number, number, number]): void {
    this.camera.position.set(pos[0], pos[1], pos[2]);
    this.controls.target.set(target[0], target[1], target[2]);
    this.camera.up.set(0, 1, 0);
    this.camera.lookAt(this.controls.target);
  }

  render(): void {
    this.renderer.render(this.scene, this.camera);
  }

  /** Pixel size of the drawing surface (CSS px). */
  get size(): { width: number; height: number } {
    return { width: this.container.clientWidth, height: this.container.clientHeight };
  }

  dispose(): void {
    this.ro.disconnect();
    this.controls.dispose();
    this.renderer.dispose();
  }
}
