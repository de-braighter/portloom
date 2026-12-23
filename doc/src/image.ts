// Reads a PNG or JPEG with its size in pixels from its own header bytes. It needs no file system, so a browser can call it.
import type { Image } from "./model.ts";
const PNG = 0x89504e47, JPEG = 0xffd8;
const SIZELESS_MARKERS = [0xc4, 0xc8, 0xcc]; // tables and an extension that lie in the range of the frame markers
/** `name` stands in the message when the bytes are neither PNG nor JPEG. */
export function readImage(bytes: Uint8Array, name = "image"): Image {
  const data = new Uint8Array(bytes), view = new DataView(data.buffer);
  if (data.length > 24 && view.getUint32(0) === PNG) return { data, type: "png", width: view.getUint32(16), height: view.getUint32(20) };
  if (data.length > 4 && view.getUint16(0) === JPEG) {
    for (let i = 2; i + 9 < data.length; i += 2 + view.getUint16(i + 2)) {
      const marker = data[i + 1]!; // inside the bound of the loop
      if (marker >= 0xc0 && marker <= 0xcf && !SIZELESS_MARKERS.includes(marker)) return { data, type: "jpg", width: view.getUint16(i + 7), height: view.getUint16(i + 5) };
    }
  }
  throw new Error(`${name}: only PNG and JPEG`);
}
