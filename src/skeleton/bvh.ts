/**
 * Minimal BVH HIERARCHY reader (standard BVH text format; MOTION data is ignored).
 * Used only to obtain per-joint bone OFFSETs when the live stream does not provide them.
 */
export interface BvhHierarchy {
  names: string[];
  parents: number[];
  /** local offset per joint, 3 floats each, in the file's units */
  offsets: Float32Array;
}

export function parseBvhHierarchy(text: string): BvhHierarchy {
  const tok = text.replace(/\r/g, '').split(/\s+/).filter((t) => t.length > 0);
  const names: string[] = [];
  const parents: number[] = [];
  const offs: number[] = [];
  let i = 0;
  const peek = () => tok[i];
  const next = () => {
    if (i >= tok.length) throw new Error('unexpected end of BVH file');
    return tok[i++];
  };
  const expect = (t: string) => {
    const v = next();
    if (v !== t) throw new Error(`BVH parse error: expected "${t}" but found "${v}" (token ${i})`);
  };
  const num = () => {
    const v = Number(next());
    if (!Number.isFinite(v)) throw new Error(`BVH parse error: expected a number at token ${i}`);
    return v;
  };

  const block = (parent: number, isEndSite: boolean): void => {
    expect('{');
    expect('OFFSET');
    const o = [num(), num(), num()];
    const idx = isEndSite ? -1 : names.length - 1; // joint already pushed by caller
    if (!isEndSite) offs.push(...o);
    while (peek() !== '}') {
      const t = next();
      if (t === 'CHANNELS') {
        const n = num();
        for (let k = 0; k < n; k++) next();
      } else if (t === 'JOINT') {
        const name = next();
        names.push(name); parents.push(idx);
        block(idx, false);
      } else if (t === 'End') {
        expect('Site');
        block(idx, true);
      } else {
        throw new Error(`BVH parse error: unexpected token "${t}"`);
      }
    }
    expect('}');
    void parent;
  };

  expect('HIERARCHY');
  expect('ROOT');
  names.push(next()); parents.push(-1);
  block(-1, false);
  if (names.length === 0) throw new Error('BVH has no joints');
  if (names.length * 3 !== offs.length) throw new Error('BVH parse error: offset count mismatch');
  return { names, parents, offsets: Float32Array.from(offs) };
}

export interface RestMatch {
  /** rest offsets in the order of `names` (joints missing from the BVH get 0,0,0) */
  rest: Float32Array;
  /** skeleton joints that do not exist in the BVH file */
  missing: string[];
  /** joints whose parent differs between the stream skeleton and the BVH file */
  parentMismatch: string[];
}

/** Map BVH offsets onto the stream skeleton by joint NAME. */
export function matchRestToHierarchy(bvh: BvhHierarchy, names: string[], parents: number[]): RestMatch {
  const byName = new Map(bvh.names.map((n, k) => [n, k]));
  const rest = new Float32Array(names.length * 3);
  const missing: string[] = [];
  const parentMismatch: string[] = [];
  names.forEach((n, i) => {
    const k = byName.get(n);
    if (k === undefined) { missing.push(n); return; }
    rest.set(bvh.offsets.subarray(3 * k, 3 * k + 3), 3 * i);
    const bp = bvh.parents[k] >= 0 ? bvh.names[bvh.parents[k]] : null;
    const sp = parents[i] >= 0 ? names[parents[i]] : null;
    if (bp !== sp) parentMismatch.push(`${n} (stream parent ${sp ?? 'none'}, BVH parent ${bp ?? 'none'})`);
  });
  return { rest, missing, parentMismatch };
}
