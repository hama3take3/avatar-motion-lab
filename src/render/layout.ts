export type DisplayMode = 'original' | 'modified' | 'side-by-side' | 'overlay';

export const DISPLAY_LABELS: Record<DisplayMode, string> = {
  original: 'Original Motion Only',
  modified: 'Modified Motion Only',
  'side-by-side': 'Side-by-Side Comparison',
  overlay: 'Overlay Comparison',
};

export interface Layout {
  originalVisible: boolean;
  modifiedVisible: boolean;
  /** lateral offset (scene X, metres) of each skeleton */
  originalX: number;
  modifiedX: number;
  /** extra half-width the camera framing must include (metres) */
  extraHalfWidth: number;
}

/** Original on the left (-X), modified on the right (+X) in side-by-side mode. */
export function layoutFor(mode: DisplayMode, spacing = 0.9): Layout {
  switch (mode) {
    case 'original': return { originalVisible: true, modifiedVisible: false, originalX: 0, modifiedX: 0, extraHalfWidth: 0 };
    case 'modified': return { originalVisible: false, modifiedVisible: true, originalX: 0, modifiedX: 0, extraHalfWidth: 0 };
    case 'side-by-side': return { originalVisible: true, modifiedVisible: true, originalX: -spacing, modifiedX: spacing, extraHalfWidth: spacing };
    case 'overlay': return { originalVisible: true, modifiedVisible: true, originalX: 0, modifiedX: 0, extraHalfWidth: 0 };
  }
}
