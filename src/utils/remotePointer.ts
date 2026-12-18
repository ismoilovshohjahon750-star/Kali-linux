export interface Point2D {
  x: number;
  y: number;
}

export const MIN_REMOTE_ZOOM = 1;
export const MAX_REMOTE_ZOOM = 4;

export function clampZoom(
  zoom: number,
  min: number = MIN_REMOTE_ZOOM,
  max: number = MAX_REMOTE_ZOOM,
): number {
  if (!Number.isFinite(zoom)) return min;
  return Math.max(min, Math.min(max, Math.round(zoom * 100) / 100));
}

export function clampScreenPoint(
  x: number,
  y: number,
  screenWidth: number,
  screenHeight: number,
): Point2D {
  const maxX = Math.max(0, screenWidth - 1);
  const maxY = Math.max(0, screenHeight - 1);
  return {
    x: Math.max(0, Math.min(maxX, Math.round(x))),
    y: Math.max(0, Math.min(maxY, Math.round(y))),
  };
}

/**
 * Clamps CSS pan translation so the zoomed remote screen cannot be dragged off
 * into empty space beyond its edges.
 */
export function clampPanOffset(
  panX: number,
  panY: number,
  fitW: number,
  fitH: number,
  containerW: number,
  containerH: number,
  zoom: number,
  rotated: boolean,
): Point2D {
  const safeZoom = clampZoom(zoom);
  if (safeZoom <= 1.001) {
    return { x: 0, y: 0 };
  }
  const visualW = (rotated ? fitH : fitW) * safeZoom;
  const visualH = (rotated ? fitW : fitH) * safeZoom;
  const maxPanX = Math.max(0, (visualW - containerW) / 2);
  const maxPanY = Math.max(0, (visualH - containerH) / 2);
  return {
    x: Math.max(-maxPanX, Math.min(maxPanX, Math.round(panX * 10) / 10)),
    y: Math.max(-maxPanY, Math.min(maxPanY, Math.round(panY * 10) / 10)),
  };
}

/**
 * Computes the pan translation that keeps the screen point under `(anchorX, anchorY)`
 * visually pinned when zooming from `prevZoom` to `nextZoom`.
 * Anchor coordinates are relative to the container center `(0, 0)`.
 */
export function computeZoomedPanForAnchor(params: {
  anchorX: number;
  anchorY: number;
  prevZoom: number;
  nextZoom: number;
  prevPanX: number;
  prevPanY: number;
  fitW: number;
  fitH: number;
  containerW: number;
  containerH: number;
  rotated: boolean;
}): Point2D {
  const safePrev = clampZoom(params.prevZoom);
  const safeNext = clampZoom(params.nextZoom);
  if (safeNext <= 1.001) {
    return { x: 0, y: 0 };
  }
  const ratio = safeNext / safePrev;
  const rawPanX = params.anchorX - (params.anchorX - params.prevPanX) * ratio;
  const rawPanY = params.anchorY - (params.anchorY - params.prevPanY) * ratio;
  return clampPanOffset(
    rawPanX,
    rawPanY,
    params.fitW,
    params.fitH,
    params.containerW,
    params.containerH,
    safeNext,
    params.rotated,
  );
}

/**
 * Maps a finger/mouse drag delta in viewport CSS pixels to a relative guest cursor delta,
 * accounting for 90-degree clockwise portrait rotation so moving a thumb right/up always
 * moves the Kali Linux cursor visually right/up.
 */
export function computeTouchpadDelta(params: {
  dx: number;
  dy: number;
  fitW: number;
  fitH: number;
  screenWidth: number;
  screenHeight: number;
  zoom: number;
  rotated: boolean;
  sensitivity?: number;
}): Point2D {
  const sens = params.sensitivity ?? 1.25;
  const safeZoom = Math.max(1, params.zoom || 1);
  const scaleX = params.screenWidth / Math.max(1, params.fitW * safeZoom);
  const scaleY = params.screenHeight / Math.max(1, params.fitH * safeZoom);

  // When rendered with `rotate(90deg)`:
  //   screen +u (guest +X) aligns with viewport +Y
  //   screen +v (guest +Y) aligns with viewport -X
  const rawGuestDx = params.rotated ? params.dy * scaleX : params.dx * scaleX;
  const rawGuestDy = params.rotated ? -params.dx * scaleY : params.dy * scaleY;

  return {
    x: rawGuestDx * sens,
    y: rawGuestDy * sens,
  };
}

export function computePinchDistance(p1: Point2D, p2: Point2D): number {
  return Math.hypot(p2.x - p1.x, p2.y - p1.y);
}

export function computeMidpoint(p1: Point2D, p2: Point2D): Point2D {
  return {
    x: (p1.x + p2.x) / 2,
    y: (p1.y + p2.y) / 2,
  };
}
