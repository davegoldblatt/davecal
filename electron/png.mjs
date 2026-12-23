import { deflateSync } from "node:zlib";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

export function encodeRgbaPng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter type None
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", deflateSync(raw)),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

function parseHexRgb(hexColor) {
  const clean = /^#?([0-9a-fA-F]{6})$/.exec(hexColor ?? "");
  if (!clean) return [37, 99, 235];
  const intVal = Number.parseInt(clean[1], 16);
  return [(intVal >> 16) & 0xff, (intVal >> 8) & 0xff, intVal & 0xff];
}

function setPixel(buf, width, x, y, r, g, b, a) {
  if (x < 0 || y < 0 || x >= width) return;
  const idx = (y * width + x) * 4;
  if (idx + 3 >= buf.length) return;
  buf[idx] = r;
  buf[idx + 1] = g;
  buf[idx + 2] = b;
  buf[idx + 3] = a;
}

export function createSolidDotPng(hexColor, size = 12) {
  const [r, g, b] = parseHexRgb(hexColor);
  const rgba = Buffer.alloc(size * size * 4);
  const center = (size - 1) / 2;
  const radius = size / 2 - 1.0;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dist = Math.hypot(x - center, y - center);
      if (dist <= radius - 0.5) {
        setPixel(rgba, size, x, y, r, g, b, 255);
      } else if (dist < radius + 0.6) {
        const alpha = Math.max(0, Math.min(255, Math.round((radius + 0.6 - dist) * 230)));
        setPixel(rgba, size, x, y, r, g, b, alpha);
      }
    }
  }
  return encodeRgbaPng(size, size, rgba);
}

export function createThemedDotPng(coreHex, ringHex, size = 12) {
  const normCore = typeof coreHex === "string" ? coreHex.trim().toUpperCase() : "";
  const normRing = typeof ringHex === "string" ? ringHex.trim().toUpperCase() : "";
  if (!normRing || normCore === normRing) {
    return createSolidDotPng(coreHex, size);
  }

  const [cr, cg, cb] = parseHexRgb(coreHex);
  const [rr, rg, rb] = parseHexRgb(ringHex);
  const rgba = Buffer.alloc(size * size * 4);
  const center = (size - 1) / 2;
  const outerRadius = size / 2 - 0.8;
  const innerRadius = Math.max(1.5, outerRadius - 1.65);

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dist = Math.hypot(x - center, y - center);
      if (dist <= innerRadius - 0.35) {
        setPixel(rgba, size, x, y, cr, cg, cb, 255);
      } else if (dist < innerRadius + 0.35) {
        const t = (dist - (innerRadius - 0.35)) / 0.7;
        const r = Math.round(cr * (1 - t) + rr * t);
        const g = Math.round(cg * (1 - t) + rg * t);
        const b = Math.round(cb * (1 - t) + rb * t);
        setPixel(rgba, size, x, y, r, g, b, 255);
      } else if (dist <= outerRadius - 0.45) {
        setPixel(rgba, size, x, y, rr, rg, rb, 255);
      } else if (dist < outerRadius + 0.6) {
        const alpha = Math.max(
          0,
          Math.min(255, Math.round(((outerRadius + 0.6 - dist) / 1.05) * 255)),
        );
        setPixel(rgba, size, x, y, rr, rg, rb, alpha);
      }
    }
  }

  return encodeRgbaPng(size, size, rgba);
}

export function createTrayCalendarTemplatePng(size = 18) {
  const rgba = Buffer.alloc(size * size * 4);
  const minX = 2;
  const maxX = size - 3;
  const minY = 3;
  const maxY = size - 3;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const inFrameX = x >= minX && x <= maxX;
      const inFrameY = y >= minY && y <= maxY;
      const onBorder =
        inFrameX &&
        inFrameY &&
        (x === minX || x === maxX || y === minY || y === maxY || y === minY + 3);
      const onPins =
        (y === minY - 1 || y === minY - 2) && (x === minX + 3 || x === maxX - 3);
      const onDot = x >= minX + 3 && x <= minX + 5 && y >= minY + 6 && y <= minY + 8;
      if (onBorder || onPins || onDot) {
        setPixel(rgba, size, x, y, 0, 0, 0, 235);
      }
    }
  }
  return encodeRgbaPng(size, size, rgba);
}

export function createAppIconPng(size = 512) {
  const rgba = Buffer.alloc(size * size * 4);
  const pad = Math.round(size * 0.08);
  const cornerRadius = Math.round(size * 0.18);
  const innerMin = pad;
  const innerMax = size - pad - 1;
  const headerBottom = Math.round(size * 0.34);
  const gridLeft = Math.round(size * 0.22);
  const gridRight = Math.round(size * 0.78);
  const gridTop = Math.round(size * 0.44);
  const gridBottom = Math.round(size * 0.78);

  const insideRoundedRect = (x, y, min, max, r) => {
    if (x < min || x > max || y < min || y > max) return false;
    const cx = x < min + r ? min + r : x > max - r ? max - r : x;
    const cy = y < min + r ? min + r : y > max - r ? max - r : y;
    return Math.hypot(x - cx, y - cy) <= r;
  };

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (!insideRoundedRect(x, y, innerMin, innerMax, cornerRadius)) continue;
      if (y <= headerBottom) {
        // Cobalt blue top bar (#2563EB)
        setPixel(rgba, size, x, y, 37, 99, 235, 255);
      } else {
        // Dark surface (#0B0D12)
        setPixel(rgba, size, x, y, 11, 13, 18, 255);
      }
    }
  }

  // Draw crisp 3x2 calendar event blocks inside the dark body.
  const cols = 3;
  const rows = 2;
  const cellW = (gridRight - gridLeft) / cols;
  const cellH = (gridBottom - gridTop) / rows;
  const gap = Math.max(4, Math.round(size * 0.025));

  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const bx0 = Math.round(gridLeft + c * cellW + gap);
      const bx1 = Math.round(gridLeft + (c + 1) * cellW - gap);
      const by0 = Math.round(gridTop + r * cellH + gap);
      const by1 = Math.round(gridTop + (r + 1) * cellH - gap);
      const isHighlight = r === 0 && c === 1;
      const [cr, cg, cb] = isHighlight ? [5, 150, 105] : [229, 231, 235];
      for (let y = by0; y <= by1; y += 1) {
        for (let x = bx0; x <= bx1; x += 1) {
          setPixel(rgba, size, x, y, cr, cg, cb, isHighlight ? 255 : 225);
        }
      }
    }
  }

  return encodeRgbaPng(size, size, rgba);
}
