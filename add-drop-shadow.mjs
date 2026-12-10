import sharp from 'sharp';

function hexToRgb(hex) {
  const clean = hex.replace('#', '');
  const full = clean.length === 3
    ? clean.split('').map((c) => c + c).join('')
    : clean;
  const num = parseInt(full, 16);
  return {
    r: (num >> 16) & 255,
    g: (num >> 8) & 255,
    b: num & 255,
  };
}

const TRANSPARENT = { r: 0, g: 0, b: 0, alpha: 0 };

const rawOptions = (info) => ({
  raw: { width: info.width, height: info.height, channels: info.channels },
});

/**
 * Adds a drop shadow behind the non-transparent areas of an image, using
 * only the `sharp` library.
 *
 * The output has the SAME dimensions as the source image — the shadow is
 * drawn within the existing canvas (and clipped at the edges if the blur
 * or offset would push it outside), rather than growing the canvas.
 *
 * How it works:
 *  1. Take the source image's alpha channel — this is the "shape" mask.
 *  2. Build a flat color silhouette of the artwork using that mask as alpha.
 *  3. Pad it with transparent space and blur it, to get a soft shadow.
 *  4. Crop that padded/blurred/offset shadow back down to the region that
 *     overlaps the original canvas, and composite it under the original
 *     image on a canvas the same size as the source.
 *
 * Note: `opacity` is accepted but, as in previous versions, not applied.
 *
 * All intermediate steps pass uncompressed pixel buffers between sharp
 * pipelines rather than encoding/decoding PNGs, which produces identical
 * pixels at a fraction of the cost.
 *
 * @param {{data: Buffer, info: {width: number, height: number, channels: number}}} source
 *   Raw 8-bit pixel data with an alpha channel (2 or 4 channels).
 * @param {Object} [options] - See addDropShadow.
 * @returns {Promise<{data: Buffer, info: Object}>} Raw pixels, same size as the source.
 */
export async function addDropShadowRaw(source, options = {}) {
  const {
    blur = 2,
    offsetX = 1,
    offsetY = 1,
    color = '#000000',
  } = options;

  const { data, info } = source;
  const { width, height, channels } = info;
  if (channels !== 2 && channels !== 4) {
    throw new Error(`Cannot add drop shadow to an image without an alpha channel (${channels} channels)`);
  }
  const { r, g, b } = hexToRgb(color);

  // 1-2. Flat-color silhouette with the source's alpha channel as its alpha.
  const pixelCount = width * height;
  const shadowShape = Buffer.allocUnsafe(pixelCount * 4);
  for (let i = 0, s = channels - 1, d = 0; i < pixelCount; i++, s += channels, d += 4) {
    shadowShape[d] = r;
    shadowShape[d + 1] = g;
    shadowShape[d + 2] = b;
    shadowShape[d + 3] = data[s];
  }

  // 3. Pad with transparent space, then blur to soften it into a shadow.
  const pad = Math.ceil(blur * 3);
  const blurred = await sharp(shadowShape, { raw: { width, height, channels: 4 } })
    .extend({ top: pad, bottom: pad, left: pad, right: pad, background: TRANSPARENT })
    .blur(blur)
    .raw()
    .toBuffer({ resolveWithObject: true });
  const shadowWidth = width + pad * 2;
  const shadowHeight = height + pad * 2;

  // 4. Work out where the offset shadow overlaps the source canvas.
  const bufferLeft = offsetX - pad;
  const bufferTop = offsetY - pad;

  const compositeLeft = Math.max(0, bufferLeft);
  const compositeTop = Math.max(0, bufferTop);
  const extractLeft = Math.max(0, -bufferLeft);
  const extractTop = Math.max(0, -bufferTop);
  const extractWidth = Math.min(bufferLeft + shadowWidth, width) - compositeLeft;
  const extractHeight = Math.min(bufferTop + shadowHeight, height) - compositeTop;

  const composites = [];
  if (extractWidth > 0 && extractHeight > 0) {
    // Crop with plain row copies; no pipeline needed.
    const rowBytes = extractWidth * 4;
    const srcStride = blurred.info.width * 4;
    const cropped = Buffer.allocUnsafe(rowBytes * extractHeight);
    for (let y = 0; y < extractHeight; y++) {
      const start = (extractTop + y) * srcStride + extractLeft * 4;
      blurred.data.copy(cropped, y * rowBytes, start, start + rowBytes);
    }
    composites.push({
      input: cropped,
      raw: { width: extractWidth, height: extractHeight, channels: 4 },
      left: compositeLeft,
      top: compositeTop,
    });
  }
  composites.push({ input: data, ...rawOptions(info), left: 0, top: 0 });

  return sharp({ create: { width, height, channels: 4, background: TRANSPARENT } })
    .composite(composites)
    .raw()
    .toBuffer({ resolveWithObject: true });
}

/**
 * Adds a drop shadow behind the non-transparent areas of a sharp image.
 *
 * @param {import('sharp').Sharp} src - Source image. Must have an alpha channel.
 * @param {Object} [options]
 * @param {number} [options.blur=2]       - Gaussian blur sigma for the shadow.
 * @param {number} [options.offsetX=1]    - Horizontal shadow offset in px.
 * @param {number} [options.offsetY=1]    - Vertical shadow offset in px.
 * @param {number} [options.opacity=0.5]  - Accepted for compatibility; not applied.
 * @param {string} [options.color='#000000'] - Shadow color as a hex string.
 * @returns {Promise<import('sharp').Sharp>} PNG-formatted sharp instance, same
 *   width/height as the source, with the original image composited over its shadow.
 */
async function addDropShadow(src, options = {}) {
  // Render any pending operations (e.g. resize) to get the real pixels.
  const source = await src.clone().raw().toBuffer({ resolveWithObject: true });
  const result = await addDropShadowRaw(source, options);
  return sharp(result.data, rawOptions(result.info)).png();
}

export default addDropShadow;
