import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clampPanOffset,
  clampScreenPoint,
  clampZoom,
  computeMidpoint,
  computePinchDistance,
  computeTouchpadDelta,
  computeZoomedPanForAnchor,
} from './remotePointer.ts';

test('clampZoom and clampScreenPoint enforce safe bounds', () => {
  assert.equal(clampZoom(0.2), 1);
  assert.equal(clampZoom(2.345), 2.35);
  assert.equal(clampZoom(8), 4);
  assert.equal(clampZoom(Number.NaN), 1);

  assert.deepEqual(clampScreenPoint(-10, 5000, 1280, 720), { x: 0, y: 719 });
  assert.deepEqual(clampScreenPoint(640.4, 359.6, 1280, 720), { x: 640, y: 360 });
});

test('clampPanOffset resets pan at 1x zoom and clamps to screen edges when zoomed', () => {
  assert.deepEqual(clampPanOffset(120, -90, 1280, 720, 1280, 720, 1, false), { x: 0, y: 0 });
  // At 2x zoom inside a 1280x720 box, max pan is ±640 horizontally and ±360 vertically
  assert.deepEqual(clampPanOffset(900, -500, 1280, 720, 1280, 720, 2, false), { x: 640, y: -360 });
  // When rotated 90deg CW, fitW/fitH swap in viewport space
  const rotated = clampPanOffset(500, 500, 693, 390, 390, 693, 2, true);
  assert.deepEqual(rotated, { x: 195, y: 346.5 });
});

test('computeZoomedPanForAnchor keeps the zoomed anchor point pinned', () => {
  // Zooming in 1x -> 2x anchored 100px right of center should shift pan left (-100px)
  const p = computeZoomedPanForAnchor({
    anchorX: 100,
    anchorY: 0,
    prevZoom: 1,
    nextZoom: 2,
    prevPanX: 0,
    prevPanY: 0,
    fitW: 1280,
    fitH: 720,
    containerW: 1280,
    containerH: 720,
    rotated: false,
  });
  assert.deepEqual(p, { x: -100, y: 0 });

  // Zooming back to 1x resets pan to origin
  const reset = computeZoomedPanForAnchor({
    anchorX: 120,
    anchorY: 60,
    prevZoom: 2,
    nextZoom: 1,
    prevPanX: -120,
    prevPanY: -60,
    fitW: 1280,
    fitH: 720,
    containerW: 1280,
    containerH: 720,
    rotated: false,
  });
  assert.deepEqual(reset, { x: 0, y: 0 });
});

test('computeTouchpadDelta maps landscape and 90deg rotated portrait drags visually', () => {
  // Landscape 1:1 with sensitivity 1 -> +10px right moves guest X +10
  const land = computeTouchpadDelta({
    dx: 10,
    dy: -5,
    fitW: 1280,
    fitH: 720,
    screenWidth: 1280,
    screenHeight: 720,
    zoom: 1,
    rotated: false,
    sensitivity: 1,
  });
  assert.deepEqual(land, { x: 10, y: -5 });

  // Portrait rotated 90deg CW:
  //   dragging thumb DOWN (+dy) moves visually along guest +X
  //   dragging thumb RIGHT (+dx) moves visually along guest -Y
  const rot = computeTouchpadDelta({
    dx: 20,
    dy: 30,
    fitW: 640,
    fitH: 360,
    screenWidth: 1280,
    screenHeight: 720,
    zoom: 1,
    rotated: true,
    sensitivity: 1,
  });
  assert.deepEqual(rot, { x: 60, y: -40 });
});

test('computePinchDistance and computeMidpoint compute two-finger geometry accurately', () => {
  const a = { x: 0, y: 0 };
  const b = { x: 30, y: 40 };
  assert.equal(computePinchDistance(a, b), 50);
  assert.deepEqual(computeMidpoint(a, b), { x: 15, y: 20 });
});
