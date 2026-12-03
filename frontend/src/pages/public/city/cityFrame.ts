export const CAMERA_DISTANCE = 60;
export const CAMERA_HEIGHT = 58;

const cameraSlope = CAMERA_HEIGHT / Math.hypot(CAMERA_DISTANCE, CAMERA_DISTANCE, CAMERA_HEIGHT);

/** The orthographic view and the projected location of its unpanned center. */
export function cityFrame(width: number, height: number) {
  const aspect = width / height;
  const wide = aspect > 1.15;
  const worldHeight = wide ? 30 : 34 / Math.max(aspect, 0.55);
  const worldWidth = worldHeight * aspect;
  const panRight = wide ? worldWidth * 0.17 : 0;
  const panDepth = wide ? 0 : worldHeight * 0.12;
  return {
    wide, worldWidth, worldHeight, panRight, panDepth,
    anchorX: 0.5 - panRight / worldWidth,
    anchorY: 0.5 - panDepth * cameraSlope / worldHeight,
  };
}
