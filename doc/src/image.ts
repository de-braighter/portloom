// Reads a PNG or JPEG with its size in pixels from its own header bytes.
import { readFileSync } from "node:fs";
import type { Image } from "./model.ts";
export function readImage(path: string): Image {
  const data = readFileSync(path);
  if (data.length > 24 && data.readUInt32BE(0) === 0x89504e47) return { data, type: "png", width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  if (data.length > 4 && data.readUInt16BE(0) === 0xffd8) {
    for (let i = 2; i + 9 < data.length; i += 2 + data.readUInt16BE(i + 2)) {
      const marker = data[i + 1]!; // inside the bound of the loop
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { data, type: "jpg", width: data.readUInt16BE(i + 7), height: data.readUInt16BE(i + 5) };
    }
  }
  throw new Error(`${path}: only PNG and JPEG`);
}
