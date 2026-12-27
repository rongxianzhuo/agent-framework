import { deflateSync, inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { compressPng } from "../../src/builtins/png-compress.js";

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

interface RawPng {
  width: number;
  height: number;
  colorType: number;
  pixels: readonly number[];
  palette?: readonly number[];
  transparency?: readonly number[];
  filter?: number;
}

interface IndexedPng {
  width: number;
  height: number;
  indices: Uint8Array;
  palette: readonly [number, number, number, number][];
  rgbaAt(x: number, y: number): [number, number, number, number];
}

describe("compressPng", () => {
  it("preserves opaque and translucent pixels from RGBA input", () => {
    const source = makePng({
      width: 2,
      height: 2,
      colorType: 6,
      pixels: [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 128, 255, 0, 0, 0],
    });
    const output = parseIndexedPng(compressPng(source, { colors: 10, iterations: 2 }));
    expect(output.width).toBe(2);
    expect(output.height).toBe(2);
    expect(output.rgbaAt(0, 0)).toEqual([255, 0, 0, 255]);
    expect(output.rgbaAt(1, 0)).toEqual([0, 255, 0, 255]);
    expect(output.rgbaAt(0, 1)).toEqual([0, 0, 255, 128]);
    expect(output.rgbaAt(1, 1)[3]).toBe(0);
  });

  it("reads every supported PNG color type", () => {
    const gray = parseIndexedPng(compressPng(makePng({
      width: 2, height: 1, colorType: 0, pixels: [5, 9], transparency: [0, 9],
    })));
    expect(gray.rgbaAt(0, 0)).toEqual([5, 5, 5, 255]);
    expect(gray.rgbaAt(1, 0)[3]).toBe(0);

    const rgb = parseIndexedPng(compressPng(makePng({
      width: 2,
      height: 1,
      colorType: 2,
      pixels: [1, 2, 3, 4, 5, 6],
      transparency: [0, 4, 0, 5, 0, 6],
    })));
    expect(rgb.rgbaAt(0, 0)).toEqual([1, 2, 3, 255]);
    expect(rgb.rgbaAt(1, 0)[3]).toBe(0);

    const indexed = parseIndexedPng(compressPng(makePng({
      width: 2,
      height: 2,
      colorType: 3,
      pixels: [0, 1, 1, 0],
      palette: [10, 20, 30, 200, 100, 50],
      transparency: [128],
    })));
    expect(indexed.rgbaAt(0, 0)).toEqual([10, 20, 30, 128]);
    expect(indexed.rgbaAt(1, 0)).toEqual([200, 100, 50, 255]);
    expect(indexed.rgbaAt(0, 1)).toEqual([200, 100, 50, 255]);
    expect(indexed.rgbaAt(1, 1)).toEqual([10, 20, 30, 128]);

    const grayAlpha = parseIndexedPng(compressPng(makePng({
      width: 2, height: 1, colorType: 4, pixels: [10, 255, 20, 0],
    })));
    expect(grayAlpha.rgbaAt(0, 0)).toEqual([10, 10, 10, 255]);
    expect(grayAlpha.rgbaAt(1, 0)[3]).toBe(0);
  });

  it.each([0, 1, 2, 3, 4])("decodes row filter %s", filter => {
    const output = parseIndexedPng(compressPng(makePng({
      width: 2, height: 2, colorType: 0, pixels: [10, 80, 140, 220], filter,
    })));
    expect(output.rgbaAt(0, 0)).toEqual([10, 10, 10, 255]);
    expect(output.rgbaAt(1, 0)).toEqual([80, 80, 80, 255]);
    expect(output.rgbaAt(0, 1)).toEqual([140, 140, 140, 255]);
    expect(output.rgbaAt(1, 1)).toEqual([220, 220, 220, 255]);
  });

  it("handles an image with only transparent pixels", () => {
    const output = parseIndexedPng(compressPng(makePng({
      width: 2, height: 1, colorType: 6, pixels: [1, 2, 3, 0, 4, 5, 6, 0],
    })));
    expect(output.palette).toEqual([[0, 0, 0, 0]]);
    expect([...output.indices]).toEqual([0, 0]);
  });

  it("caps the palette while leaving index 0 for transparency", () => {
    const output = parseIndexedPng(compressPng(makePng({
      width: 4, height: 1, colorType: 0, pixels: [0, 80, 160, 240],
    }), { colors: 2, iterations: 0 }));
    expect(output.palette.length).toBeLessThanOrEqual(3);
    expect(Math.max(...output.indices)).toBeLessThanOrEqual(2);
  });

  it("rejects invalid options and unsupported PNG input", () => {
    const png = makePng({ width: 1, height: 1, colorType: 0, pixels: [0] });
    expect(() => compressPng(png, { colors: 0 })).toThrow("colors");
    expect(() => compressPng(png, { colors: 256 })).toThrow("colors");
    expect(() => compressPng(png, { colors: 1.5 })).toThrow("colors");
    expect(() => compressPng(png, { iterations: -1 })).toThrow("iterations");
    expect(() => compressPng(Buffer.from("not a png"))).toThrow("not a PNG");

    const sixteenBit = Buffer.from(png);
    sixteenBit[24] = 16;
    expect(() => compressPng(sixteenBit)).toThrow("8-bit");
  });
});

function makePng(options: RawPng): Buffer {
  const { width, height, colorType, pixels } = options;
  const channels = CHANNELS[colorType]!;
  const rowBytes = width * channels;
  if (pixels.length !== rowBytes * height) throw new Error("Fixture pixels do not match dimensions.");
  const raw = Buffer.alloc((rowBytes + 1) * height);
  const filter = options.filter ?? 0;
  let previous = Buffer.alloc(rowBytes);
  for (let y = 0; y < height; y++) {
    const row = Buffer.from(pixels.slice(y * rowBytes, (y + 1) * rowBytes));
    const line = Buffer.alloc(rowBytes);
    for (let index = 0; index < rowBytes; index++) {
      const left = index >= channels ? row[index - channels]! : 0;
      const up = previous[index]!;
      const upLeft = index >= channels ? previous[index - channels]! : 0;
      let prediction = 0;
      if (filter === 1) prediction = left;
      else if (filter === 2) prediction = up;
      else if (filter === 3) prediction = (left + up) >> 1;
      else if (filter === 4) prediction = paeth(left, up, upLeft);
      line[index] = (row[index]! - prediction) & 255;
    }
    raw[y * (rowBytes + 1)] = filter;
    line.copy(raw, y * (rowBytes + 1) + 1);
    previous = row;
  }

  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = colorType;
  const chunks = [chunk("IHDR", header)];
  if (options.palette !== undefined) chunks.push(chunk("PLTE", Buffer.from(options.palette)));
  if (options.transparency !== undefined) chunks.push(chunk("tRNS", Buffer.from(options.transparency)));
  chunks.push(chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat([SIGNATURE, ...chunks]);
}

function parseIndexedPng(png: Buffer): IndexedPng {
  expect(png.subarray(0, 8).equals(SIGNATURE)).toBe(true);
  const chunks = new Map<string, Buffer[]>();
  for (let offset = 8; offset < png.length;) {
    const length = png.readUInt32BE(offset);
    const type = png.toString("ascii", offset + 4, offset + 8);
    const data = png.subarray(offset + 8, offset + 8 + length);
    chunks.set(type, [...(chunks.get(type) ?? []), data]);
    offset += length + 12;
  }
  const header = chunks.get("IHDR")?.[0];
  if (header === undefined) throw new Error("Missing IHDR");
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  expect(header[8]).toBe(8);
  expect(header[9]).toBe(3);

  const plte = chunks.get("PLTE")?.[0] ?? Buffer.alloc(0);
  const trns = chunks.get("tRNS")?.[0];
  const palette = Array.from({ length: plte.length / 3 }, (_, index):
  [number, number, number, number] => [
    plte[index * 3]!,
    plte[index * 3 + 1]!,
    plte[index * 3 + 2]!,
    trns !== undefined && index < trns.length ? trns[index]! : 255,
  ]);
  const inflated = inflateSync(Buffer.concat(chunks.get("IDAT") ?? []));
  const indices = new Uint8Array(width * height);
  let previous = Buffer.alloc(width);
  for (let y = 0; y < height; y++) {
    const offset = y * (width + 1);
    const filter = inflated[offset]!;
    const row = Buffer.from(inflated.subarray(offset + 1, offset + 1 + width));
    for (let x = 0; x < width; x++) {
      const left = x > 0 ? row[x - 1]! : 0;
      const up = previous[x]!;
      const upLeft = x > 0 ? previous[x - 1]! : 0;
      if (filter === 1) row[x] = (row[x]! + left) & 255;
      else if (filter === 2) row[x] = (row[x]! + up) & 255;
      else if (filter === 3) row[x] = (row[x]! + ((left + up) >> 1)) & 255;
      else if (filter === 4) row[x] = (row[x]! + paeth(left, up, upLeft)) & 255;
      indices[y * width + x] = row[x]!;
    }
    previous = row;
  }
  return {
    width,
    height,
    indices,
    palette,
    rgbaAt(x, y) {
      return palette[indices[y * width + x]!]!;
    },
  };
}

function paeth(left: number, up: number, upLeft: number): number {
  const estimate = left + up - upLeft;
  const toLeft = Math.abs(estimate - left);
  const toUp = Math.abs(estimate - up);
  const toUpLeft = Math.abs(estimate - upLeft);
  return toLeft <= toUp && toLeft <= toUpLeft ? left : toUp <= toUpLeft ? up : upLeft;
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, checksum]);
}

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
