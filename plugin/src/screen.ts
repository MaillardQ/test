// Conversion d'une trame écran du Flipper (128×64, 1 bit/pixel) en image PNG pour les lunettes.
// Format Flipper : octet i → x = i % 128, page = i / 128 ; bit b (poids faible d'abord) → y = page*8 + b.

export const FLIPPER_W = 128
export const FLIPPER_H = 64

export function pixelOn(data: Uint8Array, x: number, y: number): boolean {
  const byte = data[Math.floor(y / 8) * FLIPPER_W + x] ?? 0
  return (byte & (1 << (y % 8))) !== 0
}

/** Rend la trame dans un canvas (allumé = blanc, éteint = noir/transparent sur les lunettes). */
export function drawFrame(ctx: CanvasRenderingContext2D, data: Uint8Array, orientation: number, scale: number) {
  const w = FLIPPER_W * scale, h = FLIPPER_H * scale
  const img = ctx.createImageData(w, h)
  const flip = orientation === 1 // HORIZONTAL_FLIP
  for (let y = 0; y < FLIPPER_H; y++) {
    for (let x = 0; x < FLIPPER_W; x++) {
      const on = flip ? pixelOn(data, FLIPPER_W - 1 - x, FLIPPER_H - 1 - y) : pixelOn(data, x, y)
      if (!on) continue
      for (let dy = 0; dy < scale; dy++) {
        let o = ((y * scale + dy) * w + x * scale) * 4
        for (let dx = 0; dx < scale; dx++, o += 4) { img.data[o] = img.data[o + 1] = img.data[o + 2] = 255; img.data[o + 3] = 255 }
      }
    }
  }
  for (let i = 3; i < img.data.length; i += 4) if (img.data[i] === 0) img.data[i] = 255 // fond noir opaque
  ctx.putImageData(img, 0, 0)
}

function makeCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement('canvas'); c.width = w; c.height = h; return c
}

/** Trame Flipper → octets PNG (taille 128*scale × 64*scale). */
export async function frameToPng(data: Uint8Array, orientation: number, scale = 2): Promise<Uint8Array> {
  const c = makeCanvas(FLIPPER_W * scale, FLIPPER_H * scale)
  drawFrame(c.getContext('2d')!, data, orientation, scale)
  const blob: Blob = await new Promise((res, rej) => c.toBlob(b => (b ? res(b) : rej(new Error('toBlob'))), 'image/png'))
  return new Uint8Array(await blob.arrayBuffer())
}

/** Empreinte rapide pour ignorer les trames identiques. */
export function frameKey(data: Uint8Array, orientation: number): string {
  let h = 2166136261 ^ orientation
  for (let i = 0; i < data.length; i++) { h ^= data[i]; h = Math.imul(h, 16777619) }
  return (h >>> 0).toString(36) + ':' + data.length
}
