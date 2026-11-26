/** Pixel crops use the original raster's top-left origin; never silently clip. */
export function validateOcrCrop(crop) {
  if (!crop || typeof crop !== 'object' || Array.isArray(crop)
      || !['x', 'y', 'w', 'h'].every((key) => Number.isSafeInteger(crop[key]))
      || crop.x < 0 || crop.y < 0 || crop.w <= 0 || crop.h <= 0
      || !Number.isSafeInteger(crop.x + crop.w) || !Number.isSafeInteger(crop.y + crop.h)) {
    throw new Error('expected a positive integer OCR crop with a top-left pixel origin');
  }
}

export function validateOcrRegion(region) {
  if (!Array.isArray(region) || region.length !== 4
      || !region.every((edge) => Number.isFinite(edge) && edge >= 0 && edge <= 1)
      || region[0] >= region[2] || region[1] >= region[3]) {
    throw new Error('expected a contained normalized OCR region [left, top, right, bottom]');
  }
}

export function normalizedOcrCrop(region, width, height) {
  validateOcrRegion(region);
  if (![width, height].every((value) => Number.isSafeInteger(value) && value > 0)) {
    throw new Error('expected full raster dimensions for OCR region');
  }
  const x = Math.floor(region[0] * width);
  const y = Math.floor(region[1] * height);
  return { x, y, w: Math.ceil(region[2] * width) - x, h: Math.ceil(region[3] * height) - y };
}
