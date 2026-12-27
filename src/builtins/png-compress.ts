import { deflateSync, inflateSync } from "node:zlib";

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CHANNELS_BY_COLOR_TYPE: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

export interface PngCompressionOptions {
  /** Palette entries to keep, from 1 to 255. Index 0 is reserved for transparency. */
  colors?: number;
  /** Lloyd refinement passes after the initial median-cut split. */
  iterations?: number;
}

type Rgba = [red: number, green: number, blue: number, alpha: number];

interface PngChunk {
  type: string;
  data: Buffer;
}

interface ColorSample {
  color: Rgba;
  weight: number;
}

interface ColorBox {
  start: number;
  end: number;
  weight: number;
  mean: Rgba;
  variance: Rgba;
}

interface DecodedImage {
  width: number;
  height: number;
  pixels: Uint8Array;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index++) {
    let value = index;
    for (let bit = 0; bit < 8; bit++) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

/** Re-encode an 8-bit non-interlaced PNG as an indexed-color PNG. */
export function compressPng(png: Uint8Array, options: PngCompressionOptions = {}): Buffer {
  const maxColors = options.colors ?? 255;
  const iterations = options.iterations ?? 4;
  if (!Number.isInteger(maxColors) || maxColors < 1 || maxColors > 255) {
    throw new Error("colors must be an integer between 1 and 255.");
  }
  if (!Number.isInteger(iterations) || iterations < 0) {
    throw new Error("iterations must be a non-negative integer.");
  }

  const { width, height, pixels } = decodePng(png);
  const samples = collectColors(pixels);
  if (samples.length === 0) {
    return encodeIndexedPng(width, height, new Uint8Array(width * height), []);
  }
  const palette = quantize(samples, Math.min(maxColors, samples.length), iterations);
  const indices = mapPixels(pixels, palette);
  return encodeIndexedPng(width, height, indices, palette);
}

function decodePng(input: Uint8Array): DecodedImage {
  const chunks = readChunks(input);
  const header = chunkData(chunks, "IHDR");
  if (header === undefined || header.length !== 13) throw new Error("PNG is missing a complete IHDR chunk.");
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  const bitDepth = header[8]!;
  const colorType = header[9]!;
  const compression = header[10]!;
  const filterMethod = header[11]!;
  const interlace = header[12]!;
  const channels = CHANNELS_BY_COLOR_TYPE[colorType];
  if (width === 0 || height === 0) throw new Error("PNG has zero width or height.");
  if (bitDepth !== 8 || interlace !== 0 || compression !== 0 || filterMethod !== 0 || channels === undefined) {
    throw new Error("Only 8-bit, non-interlaced PNG images are supported.");
  }

  const palette = chunkData(chunks, "PLTE");
  const transparency = chunkData(chunks, "tRNS");
  if (colorType === 3) {
    if (palette === undefined || palette.length === 0 || palette.length % 3 !== 0 || palette.length > 768) {
      throw new Error("Indexed PNG is missing a valid PLTE chunk.");
    }
  }
  const paletteEntries = palette === undefined ? 0 : palette.length / 3;

  const dataChunks = chunks.filter((chunk) => chunk.type === "IDAT").map((chunk) => chunk.data);
  if (dataChunks.length === 0) throw new Error("PNG has no IDAT image data.");
  const raw = inflateSync(Buffer.concat(dataChunks));
  const rowBytes = width * channels;
  const expected = (rowBytes + 1) * height;
  if (raw.length < expected) throw new Error("PNG image data is truncated.");

  const pixels = new Uint8Array(width * height * 4);
  let previous = Buffer.alloc(rowBytes);
  for (let y = 0; y < height; y++) {
    const offset = y * (rowBytes + 1);
    const filter = raw[offset]!;
    const row = Buffer.from(raw.subarray(offset + 1, offset + 1 + rowBytes));
    unfilterRow(row, previous, filter, channels);
    writeRgbaRow(pixels, y, width, row, colorType, palette, paletteEntries, transparency);
    previous = row;
  }
  return { width, height, pixels };
}

function readChunks(input: Uint8Array): PngChunk[] {
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error("Input is not a PNG file.");
  }
  const chunks: PngChunk[] = [];
  let offset = 8;
  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) throw new Error("PNG ends inside a chunk header.");
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) throw new Error("PNG chunk extends past the end of the file.");
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    chunks.push({ type, data: bytes.subarray(offset + 8, offset + 8 + length) });
    offset = end;
    if (type === "IEND") break;
  }
  return chunks;
}

function chunkData(chunks: readonly PngChunk[], type: string): Buffer | undefined {
  return chunks.find((chunk) => chunk.type === type)?.data;
}

function unfilterRow(row: Buffer, previous: Buffer, filter: number, channels: number): void {
  for (let index = 0; index < row.length; index++) {
    const left = index >= channels ? row[index - channels]! : 0;
    const up = previous[index]!;
    const upLeft = index >= channels ? previous[index - channels]! : 0;
    const value = row[index]!;
    if (filter === 1) row[index] = (value + left) & 255;
    else if (filter === 2) row[index] = (value + up) & 255;
    else if (filter === 3) row[index] = (value + ((left + up) >> 1)) & 255;
    else if (filter === 4) row[index] = (value + paeth(left, up, upLeft)) & 255;
    else if (filter !== 0) throw new Error(`Unsupported PNG row filter ${filter}.`);
  }
}

function writeRgbaRow(
  pixels: Uint8Array,
  y: number,
  width: number,
  row: Buffer,
  colorType: number,
  palette: Buffer | undefined,
  paletteEntries: number,
  transparency: Buffer | undefined,
): void {
  for (let x = 0; x < width; x++) {
    const target = (y * width + x) * 4;
    if (colorType === 6) {
      const source = x * 4;
      pixels[target] = row[source]!;
      pixels[target + 1] = row[source + 1]!;
      pixels[target + 2] = row[source + 2]!;
      pixels[target + 3] = row[source + 3]!;
    } else if (colorType === 2) {
      const source = x * 3;
      const red = row[source]!;
      const green = row[source + 1]!;
      const blue = row[source + 2]!;
      const transparent = transparency?.length === 6
        && red === transparency.readUInt16BE(0)
        && green === transparency.readUInt16BE(2)
        && blue === transparency.readUInt16BE(4);
      pixels[target] = red;
      pixels[target + 1] = green;
      pixels[target + 2] = blue;
      pixels[target + 3] = transparent ? 0 : 255;
    } else if (colorType === 0) {
      const gray = row[x]!;
      const transparent = transparency?.length === 2 && gray === transparency.readUInt16BE(0);
      pixels[target] = gray;
      pixels[target + 1] = gray;
      pixels[target + 2] = gray;
      pixels[target + 3] = transparent ? 0 : 255;
    } else if (colorType === 4) {
      const source = x * 2;
      const gray = row[source]!;
      pixels[target] = gray;
      pixels[target + 1] = gray;
      pixels[target + 2] = gray;
      pixels[target + 3] = row[source + 1]!;
    } else {
      const index = row[x]!;
      if (index >= paletteEntries) throw new Error("PNG palette index is out of range.");
      const source = index * 3;
      pixels[target] = palette![source]!;
      pixels[target + 1] = palette![source + 1]!;
      pixels[target + 2] = palette![source + 2]!;
      pixels[target + 3] = transparency !== undefined && index < transparency.length ? transparency[index]! : 255;
    }
  }
}

function collectColors(pixels: Uint8Array): ColorSample[] {
  const counts = new Map<number, number>();
  for (let offset = 0; offset < pixels.length; offset += 4) {
    const alpha = pixels[offset + 3]!;
    if (alpha === 0) continue;
    const red = Math.round(pixels[offset]! * alpha / 255);
    const green = Math.round(pixels[offset + 1]! * alpha / 255);
    const blue = Math.round(pixels[offset + 2]! * alpha / 255);
    const key = ((red << 24) | (green << 16) | (blue << 8) | alpha) >>> 0;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const samples: ColorSample[] = [];
  for (const [key, weight] of counts) {
    samples.push({
      color: [key >>> 24, (key >>> 16) & 255, (key >>> 8) & 255, key & 255],
      weight,
    });
  }
  return samples;
}

function measureBox(samples: readonly ColorSample[], start: number, end: number): ColorBox {
  let weight = 0;
  const sums: Rgba = [0, 0, 0, 0];
  for (let index = start; index < end; index++) {
    const sample = samples[index]!;
    weight += sample.weight;
    sums[0] += sample.color[0] * sample.weight;
    sums[1] += sample.color[1] * sample.weight;
    sums[2] += sample.color[2] * sample.weight;
    sums[3] += sample.color[3] * sample.weight;
  }
  const mean: Rgba = [sums[0] / weight, sums[1] / weight, sums[2] / weight, sums[3] / weight];
  const variance: Rgba = [0, 0, 0, 0];
  for (let index = start; index < end; index++) {
    const sample = samples[index]!;
    const dr = sample.color[0] - mean[0];
    const dg = sample.color[1] - mean[1];
    const db = sample.color[2] - mean[2];
    const da = sample.color[3] - mean[3];
    variance[0] += dr * dr * sample.weight;
    variance[1] += dg * dg * sample.weight;
    variance[2] += db * db * sample.weight;
    variance[3] += da * da * sample.weight;
  }
  return { start, end, weight, mean, variance };
}

function splitBox(samples: ColorSample[], box: ColorBox): [ColorBox, ColorBox] | undefined {
  if (box.end - box.start < 2) return undefined;
  let axis = 0;
  for (let channel = 1; channel < 4; channel++) {
    if (box.variance[channel]! > box.variance[axis]!) axis = channel;
  }
  const sorted = samples.slice(box.start, box.end).sort((left, right) => left.color[axis]! - right.color[axis]!);
  for (let index = 0; index < sorted.length; index++) samples[box.start + index] = sorted[index]!;
  const midpoint = box.mean[axis]!;
  let split = box.start;
  while (split < box.end - 1 && samples[split]!.color[axis]! < midpoint) split++;
  if (split === box.start) split = box.start + 1;
  if (split >= box.end) split = box.end - 1;
  return [measureBox(samples, box.start, split), measureBox(samples, split, box.end)];
}

function nearestColor(palette: readonly Rgba[], color: Rgba): number {
  let best = 0;
  let bestDistance = Infinity;
  for (let index = 0; index < palette.length; index++) {
    const candidate = palette[index]!;
    const dr = color[0] - candidate[0];
    const dg = color[1] - candidate[1];
    const db = color[2] - candidate[2];
    const da = color[3] - candidate[3];
    const distance = dr * dr + dg * dg + db * db + da * da;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = index;
      if (distance === 0) break;
    }
  }
  return best;
}

function quantize(samples: ColorSample[], colorCount: number, iterations: number): Rgba[] {
  const boxes: ColorBox[] = [measureBox(samples, 0, samples.length)];
  while (boxes.length < colorCount) {
    let chosen = -1;
    let bestScore = -1;
    for (let index = 0; index < boxes.length; index++) {
      const box = boxes[index]!;
      if (box.end - box.start < 2) continue;
      const score = (box.variance[0] + box.variance[1] + box.variance[2] + box.variance[3]) * box.weight;
      if (score > bestScore) {
        bestScore = score;
        chosen = index;
      }
    }
    if (chosen === -1) break;
    const halves = splitBox(samples, boxes[chosen]!);
    if (halves === undefined) break;
    boxes.splice(chosen, 1, halves[0], halves[1]);
  }

  let means = boxes.map((box) => box.mean);
  for (let pass = 0; pass < iterations; pass++) {
    const totals = means.map(() => [0, 0, 0, 0, 0] as [number, number, number, number, number]);
    for (const sample of samples) {
      const target = totals[nearestColor(means, sample.color)]!;
      target[0] += sample.color[0] * sample.weight;
      target[1] += sample.color[1] * sample.weight;
      target[2] += sample.color[2] * sample.weight;
      target[3] += sample.color[3] * sample.weight;
      target[4] += sample.weight;
    }
    means = totals.map((total, index): Rgba => {
      const weight = total[4];
      return weight > 0
        ? [total[0] / weight, total[1] / weight, total[2] / weight, total[3] / weight]
        : means[index]!;
    });
  }
  return means.map(toStraightColor);
}

function toStraightColor(mean: Rgba): Rgba {
  const alpha = clampByte(mean[3]);
  if (alpha === 0) return [0, 0, 0, 0];
  return [
    clampByte(mean[0] * 255 / alpha),
    clampByte(mean[1] * 255 / alpha),
    clampByte(mean[2] * 255 / alpha),
    alpha,
  ];
}

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function mapPixels(pixels: Uint8Array, palette: readonly Rgba[]): Uint8Array {
  const premultiplied = palette.map(([red, green, blue, alpha]): Rgba => [
    red * alpha / 255,
    green * alpha / 255,
    blue * alpha / 255,
    alpha,
  ]);
  const cache = new Map<number, number>();
  const indices = new Uint8Array(pixels.length / 4);
  for (let pixel = 0; pixel < indices.length; pixel++) {
    const offset = pixel * 4;
    const alpha = pixels[offset + 3]!;
    if (alpha === 0) continue;
    const red = Math.round(pixels[offset]! * alpha / 255);
    const green = Math.round(pixels[offset + 1]! * alpha / 255);
    const blue = Math.round(pixels[offset + 2]! * alpha / 255);
    const key = ((red << 24) | (green << 16) | (blue << 8) | alpha) >>> 0;
    let index = cache.get(key);
    if (index === undefined) {
      index = nearestColor(premultiplied, [red, green, blue, alpha]) + 1;
      cache.set(key, index);
    }
    indices[pixel] = index;
  }
  return indices;
}

function filterScanlines(indices: Uint8Array, width: number, height: number): Buffer {
  const stride = width + 1;
  const output = Buffer.alloc(stride * height);
  let previous: Uint8Array = new Uint8Array(width);
  for (let y = 0; y < height; y++) {
    const row = indices.subarray(y * width, (y + 1) * width);
    let bestType = 0;
    let bestScore = Infinity;
    let bestLine = Buffer.alloc(width);
    for (let type = 0; type < 5; type++) {
      const line = Buffer.alloc(width);
      let score = 0;
      for (let x = 0; x < width; x++) {
        const left = x > 0 ? row[x - 1]! : 0;
        const up = previous[x]!;
        const upLeft = x > 0 ? previous[x - 1]! : 0;
        let prediction = 0;
        if (type === 1) prediction = left;
        else if (type === 2) prediction = up;
        else if (type === 3) prediction = (left + up) >> 1;
        else if (type === 4) prediction = paeth(left, up, upLeft);
        const value = (row[x]! - prediction) & 255;
        line[x] = value;
        score += value < 128 ? value : 256 - value;
      }
      if (score < bestScore) {
        bestScore = score;
        bestType = type;
        bestLine = line;
      }
    }
    output[y * stride] = bestType;
    bestLine.copy(output, y * stride + 1);
    previous = row;
  }
  return output;
}

function paeth(left: number, up: number, upLeft: number): number {
  const estimate = left + up - upLeft;
  const toLeft = Math.abs(estimate - left);
  const toUp = Math.abs(estimate - up);
  const toUpLeft = Math.abs(estimate - upLeft);
  return toLeft <= toUp && toLeft <= toUpLeft ? left : toUp <= toUpLeft ? up : upLeft;
}

function encodeIndexedPng(width: number, height: number, indices: Uint8Array, palette: readonly Rgba[]): Buffer {
  const entries: Rgba[] = [[0, 0, 0, 0], ...palette];
  const plte = Buffer.alloc(entries.length * 3);
  const trns = Buffer.alloc(entries.length);
  for (let index = 0; index < entries.length; index++) {
    const [red, green, blue, alpha] = entries[index]!;
    plte[index * 3] = red;
    plte[index * 3 + 1] = green;
    plte[index * 3 + 2] = blue;
    trns[index] = alpha;
  }
  let trnsLength = trns.length;
  while (trnsLength > 0 && trns[trnsLength - 1] === 255) trnsLength--;

  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 3;
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;
  const idat = deflateSync(filterScanlines(indices, width, height), { level: 9, memLevel: 9 });
  const chunks = [
    pngChunk("IHDR", header),
    pngChunk("PLTE", plte),
    ...(trnsLength > 0 ? [pngChunk("tRNS", trns.subarray(0, trnsLength))] : []),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ];
  return Buffer.concat([PNG_SIGNATURE, ...chunks]);
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, checksum]);
}

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
