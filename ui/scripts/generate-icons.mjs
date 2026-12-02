// Rebuilds every app icon from the 31x31 pixel-art source in brand/. Each
// size scales the art by a whole number of pixels so edges stay crisp, then
// pads it with the source background. The art is a bust, so it sits on the
// bottom edge. Run from ui/, then rebuild the launch screens:
//   node scripts/generate-icons.mjs
//   node scripts/generate-launch-screens.mjs
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const root = new URL("../", import.meta.url);
const path = (relative) => fileURLToPath(new URL(relative, root));
const source = sharp(path("brand/icon-source.png"));
const { width: grid, height } = await source.metadata();
if (grid !== height) {
  throw new Error("The icon source must be square.");
}
const art = await source.raw().toBuffer({ resolveWithObject: true });
const [r, g, b] = art.data;
const background = { r, g, b, alpha: 1 };

async function icon(size, scale = Math.floor(size / grid)) {
  const inner = grid * scale;
  const side = size - inner;
  return sharp(art.data, { raw: art.info })
    .resize(inner, inner, { kernel: "nearest" })
    .extend({
      top: side,
      bottom: 0,
      left: Math.floor(side / 2),
      right: Math.ceil(side / 2),
      background
    })
    .png({ compressionLevel: 9, palette: true })
    .toBuffer();
}

// Below one pixel per cell the art has to be resampled, not scaled.
async function smallIcon(size) {
  return sharp(await icon(grid + 1, 1))
    .resize(size, size, { kernel: "lanczos3" })
    .png({ compressionLevel: 9 })
    .toBuffer();
}

// An ICO file that embeds RGBA PNG images, which every current browser reads.
async function ico(sources) {
  const images = await Promise.all(
    sources.map(async ([size, png]) => [
      size,
      await sharp(png).ensureAlpha().png({ palette: false }).toBuffer()
    ])
  );
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach(([size, png], index) => {
    const entry = 6 + 16 * index;
    header.writeUInt8(size % 256, entry);
    header.writeUInt8(size % 256, entry + 1);
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(png.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...images.map(([, png]) => png)]);
}

const write = (relative, buffer) => writeFileSync(path(relative), buffer);
write("app/favicon.ico", await ico([[16, await smallIcon(16)], [32, await icon(32)]]));
write("public/icons/icon-192.png", await icon(192));
write("public/icons/icon-512.png", await icon(512));
write("public/icons/apple-touch-icon.png", await icon(180));
// Android masks to a circle inside the middle 80%; keep the head well within it.
write("public/icons/icon-maskable-512.png", await icon(512, 12));
console.log("Wrote the favicon and app icons.");
