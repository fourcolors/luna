#!/usr/bin/env bun
/**
 * Regenerates every Luna Moon app icon from one vector source.
 *
 * Why this exists: the previous icon set was a single 512 px raster that was
 * upscaled to 1024 px for Retina (blurry in the Dock and Finder), showed visible
 * gradient banding, and had two craters floating outside the crescent. Each
 * size is now drawn directly from vector at its own resolution, and sizes of
 * 64 px and below use a simplified drawing so the crescent stays crisp.
 *
 * Usage (from apps/ui-moon-tauri):
 *   bun scripts/icons/generate-icons.ts
 *
 * The renderer (@resvg/resvg-js) is installed into a temp directory on first
 * run, so it is not a dependency of the repo.
 *
 * Output:
 *   design/icon/luna-icon.svg      the macOS master, for designers
 *   src-tauri/icons/**             every PNG, plus icon.icns and icon.ico
 */
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

const APP_DIR = join(import.meta.dir, "..", "..");
const ICON_DIR = join(APP_DIR, "src-tauri", "icons");
const DESIGN_DIR = join(APP_DIR, "design", "icon");

// ---------------------------------------------------------------- renderer
const toolDir = join(tmpdir(), "luna-icon-tools");
if (!existsSync(join(toolDir, "node_modules", "@resvg", "resvg-js"))) {
  mkdirSync(toolDir, { recursive: true });
  writeFileSync(join(toolDir, "package.json"), "{}");
  execSync("bun add @resvg/resvg-js@2", { cwd: toolDir, stdio: "inherit" });
}
const { Resvg } = await import(join(toolDir, "node_modules", "@resvg", "resvg-js", "index.js"));

function render(svg: string, size: number): Buffer {
  const r = new Resvg(svg, { fitTo: { mode: "width", value: size }, shapeRendering: 2 });
  return Buffer.from(r.render().asPng());
}

// ---------------------------------------------------------------- geometry
type Shape = "squircle" | "circle" | "square" | "none";
type Variant = {
  /** Outline of the tile. "none" = transparent foreground layer (Android). */
  shape: Shape;
  /** Tile inset from the 1024 canvas edge. 100 = Apple macOS grid (824 px body). */
  inset: number;
  /** Drop shadow under the tile (macOS only). */
  shadow: boolean;
  /** Moon scale relative to the tile. */
  moonScale: number;
  /** Detail level by output size. */
  detail: "full" | "medium" | "small";
};

/** Superellipse |x|^n + |y|^n = 1, a close match to Apple's continuous corner. */
function squirclePath(x: number, y: number, size: number, n = 5): string {
  const r = size / 2;
  const cx = x + r;
  const cy = y + r;
  const pts: string[] = [];
  const steps = 720;
  for (let i = 0; i < steps; i++) {
    const t = (i / steps) * Math.PI * 2;
    const c = Math.cos(t);
    const s = Math.sin(t);
    const px = cx + r * Math.sign(c) * Math.abs(c) ** (2 / n);
    const py = cy + r * Math.sign(s) * Math.abs(s) ** (2 / n);
    pts.push(`${px.toFixed(2)},${py.toFixed(2)}`);
  }
  return `M${pts.join("L")}Z`;
}

function tilePath(v: Variant): string {
  const size = 1024 - v.inset * 2;
  if (v.shape === "circle") {
    const r = size / 2;
    return `M${512 - r},512a${r},${r} 0 1,0 ${r * 2},0a${r},${r} 0 1,0 ${-r * 2},0Z`;
  }
  if (v.shape === "square") return `M0,0H1024V1024H0Z`;
  return squirclePath(v.inset, v.inset, size);
}

// The crescent: the lit disc minus an offset cutout disc. Craters are checked
// against this geometry and also clipped to it, so none can float in the sky.
const MOON = { cx: 492, cy: 532, r: 262 };
const CUT = { cx: 616, cy: 430, r: 222 };
const CRATERS = [
  { x: 352, y: 512, r: 30 },
  { x: 418, y: 680, r: 21 },
  { x: 318, y: 638, r: 15 },
  { x: 356, y: 402, r: 13 },
];
for (const c of CRATERS) {
  const inMoon = Math.hypot(c.x - MOON.cx, c.y - MOON.cy) + c.r < MOON.r - 8;
  const outCut = Math.hypot(c.x - CUT.cx, c.y - CUT.cy) - c.r > CUT.r + 10;
  if (!inMoon || !outCut) throw new Error(`crater at ${c.x},${c.y} is not inside the crescent`);
}

const STARS_FULL = [
  { x: 262, y: 250, r: 5.5, o: 0.9 },
  { x: 812, y: 572, r: 4, o: 0.75 },
  { x: 772, y: 790, r: 5, o: 0.85 },
  { x: 236, y: 770, r: 3.5, o: 0.6 },
  { x: 560, y: 200, r: 3, o: 0.55 },
];
const SPARKLE = { x: 790, y: 262, s: 30 };

function sparklePath(x: number, y: number, s: number): string {
  const k = s * 0.16;
  return `M${x},${y - s}C${x + k},${y - k} ${x + k},${y - k} ${x + s},${y}C${x + k},${y + k} ${x + k},${y + k} ${x},${y + s}C${x - k},${y + k} ${x - k},${y + k} ${x - s},${y}C${x - k},${y - k} ${x - k},${y - k} ${x},${y - s}Z`;
}

// ---------------------------------------------------------------- svg
function buildSvg(v: Variant): string {
  const tile = tilePath(v);
  const hasTile = v.shape !== "none";
  // Scale the moon about the tile centre.
  const s = v.moonScale;
  const moonTx = `translate(512 512) scale(${s}) translate(-512 -512)`;
  const full = v.detail === "full";
  const small = v.detail === "small";
  const glowBlur = small ? 14 : 30;

  const defs = `
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#26387a"/>
      <stop offset="0.55" stop-color="#151f4a"/>
      <stop offset="1" stop-color="#090d22"/>
    </linearGradient>
    <radialGradient id="halo" cx="0.47" cy="0.5" r="0.5">
      <stop offset="0" stop-color="#5b7fd6" stop-opacity="0.55"/>
      <stop offset="0.6" stop-color="#3a58a8" stop-opacity="0.18"/>
      <stop offset="1" stop-color="#3a58a8" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="moonFill" x1="0.15" y1="0.1" x2="0.85" y2="0.95">
      <stop offset="0" stop-color="#ffffff"/>
      <stop offset="0.45" stop-color="#e6eeff"/>
      <stop offset="1" stop-color="#9ebdf9"/>
    </linearGradient>
    <radialGradient id="terminator" cx="${CUT.cx}" cy="${CUT.cy}" r="${CUT.r + 120}" gradientUnits="userSpaceOnUse">
      <stop offset="${(CUT.r / (CUT.r + 120)).toFixed(3)}" stop-color="#3d5fae" stop-opacity="0.35"/>
      <stop offset="1" stop-color="#3d5fae" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="rim" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.22"/>
      <stop offset="0.35" stop-color="#ffffff" stop-opacity="0.04"/>
      <stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
    </linearGradient>
    <mask id="crescent" maskUnits="userSpaceOnUse" x="0" y="0" width="1024" height="1024">
      <circle cx="${MOON.cx}" cy="${MOON.cy}" r="${MOON.r}" fill="#fff"/>
      <circle cx="${CUT.cx}" cy="${CUT.cy}" r="${CUT.r}" fill="#000"/>
    </mask>
    <mask id="shadowSide" maskUnits="userSpaceOnUse" x="0" y="0" width="1024" height="1024">
      <circle cx="${MOON.cx}" cy="${MOON.cy}" r="${MOON.r}" fill="#fff"/>
    </mask>
    <clipPath id="tileClip"><path d="${tile}"/></clipPath>
    <filter id="glow" x="-50%" y="-50%" width="200%" height="200%">
      <feGaussianBlur stdDeviation="${glowBlur}"/>
    </filter>
    <filter id="dropShadow" x="-20%" y="-20%" width="140%" height="150%">
      <feGaussianBlur in="SourceAlpha" stdDeviation="14"/>
      <feOffset dy="12"/>
      <feComponentTransfer><feFuncA type="linear" slope="0.32"/></feComponentTransfer>
    </filter>
    <filter id="grain" x="0" y="0" width="100%" height="100%">
      <feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" seed="7" stitchTiles="stitch"/>
      <feColorMatrix values="0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  0 0 0 0.05 0"/>
    </filter>
  </defs>`;

  const parts: string[] = [];

  if (hasTile) {
    if (v.shadow) parts.push(`<path d="${tile}" fill="#000" filter="url(#dropShadow)"/>`);
    parts.push(`<g clip-path="url(#tileClip)">`);
    parts.push(`<rect width="1024" height="1024" fill="url(#sky)"/>`);
    parts.push(
      `<circle cx="${MOON.cx}" cy="${MOON.cy}" r="${MOON.r * 1.9}" fill="url(#halo)" transform="${moonTx}"/>`,
    );
    // Fine grain dithers the gradients so 8-bit output shows no banding.
    if (full) parts.push(`<rect width="1024" height="1024" filter="url(#grain)"/>`);

    if (!small) {
      const stars = v.detail === "full" ? STARS_FULL : STARS_FULL.slice(0, 3);
      for (const st of stars) {
        parts.push(`<circle cx="${st.x}" cy="${st.y}" r="${st.r * 1.15}" fill="#eaf1ff" opacity="${st.o}"/>`);
      }
      parts.push(
        `<path d="${sparklePath(SPARKLE.x, SPARKLE.y, SPARKLE.s)}" fill="#f4f7ff" opacity="0.95"/>`,
      );
    }
  }

  // Moon group.
  parts.push(`<g transform="${moonTx}">`);
  // Glow behind the lit crescent.
  parts.push(
    `<g filter="url(#glow)" opacity="${small ? 0.55 : 0.75}"><rect width="1024" height="1024" fill="#8fb0ff" mask="url(#crescent)"/></g>`,
  );
  // Earthshine: a faint disc on the unlit side gives the moon its full shape.
  if (!small) {
    parts.push(
      `<circle cx="${MOON.cx}" cy="${MOON.cy}" r="${MOON.r}" fill="#a9c2ff" opacity="0.035" mask="url(#shadowSide)"/>`,
    );
  }
  parts.push(`<g mask="url(#crescent)">`);
  parts.push(`<rect x="${MOON.cx - MOON.r}" y="${MOON.cy - MOON.r}" width="${MOON.r * 2}" height="${MOON.r * 2}" fill="url(#moonFill)"/>`);
  parts.push(`<rect width="1024" height="1024" fill="url(#terminator)"/>`);
  if (!small) {
    for (const c of CRATERS) {
      parts.push(`<circle cx="${c.x}" cy="${c.y}" r="${c.r}" fill="#6f8bd0" opacity="0.30"/>`);
      parts.push(
        `<circle cx="${c.x + c.r * 0.18}" cy="${c.y + c.r * 0.18}" r="${c.r * 0.78}" fill="#ffffff" opacity="0.22"/>`,
      );
    }
  }
  parts.push(`</g></g>`);

  if (hasTile) {
    parts.push(`</g>`);
    // Soft top rim light on the tile edge.
    if (!small && v.shape !== "square") {
      parts.push(`<path d="${tile}" fill="none" stroke="url(#rim)" stroke-width="4" clip-path="url(#tileClip)"/>`);
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">${defs}\n${parts.join("\n")}\n</svg>\n`;
}

function detailFor(size: number): Variant["detail"] {
  if (size <= 64) return "small";
  if (size <= 200) return "medium";
  return "full";
}

/** macOS: Apple's 1024 grid, 824 px body, shadow. Moon enlarged at tiny sizes. */
const mac = (size: number): Variant => ({
  shape: "squircle",
  inset: 100,
  shadow: size > 64,
  moonScale: size <= 64 ? 1.08 : 0.95,
  detail: detailFor(size),
});
/** Windows / Linux tiles: tighter inset, no shadow. */
const tight = (size: number): Variant => ({
  shape: "squircle",
  inset: 36,
  shadow: false,
  moonScale: size <= 64 ? 1.12 : 1.0,
  detail: detailFor(size),
});
/** iOS: full-bleed opaque square; the OS applies the mask. */
const ios = (size: number): Variant => ({
  shape: "square",
  inset: 0,
  shadow: false,
  moonScale: size <= 64 ? 1.15 : 1.05,
  detail: detailFor(size),
});

// ---------------------------------------------------------------- png sizes
function pngSize(file: string): number {
  const b = readFileSync(file);
  return b.readUInt32BE(16);
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

function variantFor(rel: string, size: number): Variant {
  if (rel.startsWith("ios/")) return ios(size);
  if (rel.startsWith("android/")) {
    if (rel.endsWith("_foreground.png"))
      // Adaptive foreground: 108 dp canvas, art kept inside the 66 dp safe zone.
      return { shape: "none", inset: 0, shadow: false, moonScale: 0.95, detail: detailFor(size) };
    if (rel.endsWith("_round.png")) return { ...tight(size), shape: "circle", inset: 24 };
    return tight(size);
  }
  if (/^(Square\d+x\d+Logo|StoreLogo)\.png$/.test(rel)) return tight(size);
  return mac(size);
}

let count = 0;
for (const file of walk(ICON_DIR).filter((f) => f.endsWith(".png"))) {
  const rel = relative(ICON_DIR, file);
  const size = pngSize(file);
  writeFileSync(file, render(buildSvg(variantFor(rel, size)), size));
  count++;
}

// Android adaptive background colour was white; match the sky.
const bgXml = join(ICON_DIR, "android", "values", "ic_launcher_background.xml");
if (existsSync(bgXml)) {
  writeFileSync(
    bgXml,
    `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n  <color name="ic_launcher_background">#151F4A</color>\n</resources>\n`,
  );
}

// ---------------------------------------------------------------- icns
// Every entry is a PNG rendered at its exact pixel size, including the
// 1024 px 512@2x slot that macOS uses for the Dock on Retina displays.
const icnsEntries: [string, number][] = [
  ["icp4", 16],
  ["icp5", 32],
  ["ic11", 32], // 16@2x
  ["icp6", 64],
  ["ic12", 64], // 32@2x
  ["ic07", 128],
  ["ic13", 256], // 128@2x
  ["ic08", 256],
  ["ic14", 512], // 256@2x
  ["ic09", 512],
  ["ic10", 1024], // 512@2x
];
const icnsChunks = icnsEntries.map(([type, size]) => {
  const png = render(buildSvg(mac(size)), size);
  const head = Buffer.alloc(8);
  head.write(type, 0, "ascii");
  head.writeUInt32BE(png.length + 8, 4);
  return Buffer.concat([head, png]);
});
const icnsBody = Buffer.concat(icnsChunks);
const icnsHead = Buffer.alloc(8);
icnsHead.write("icns", 0, "ascii");
icnsHead.writeUInt32BE(icnsBody.length + 8, 4);
writeFileSync(join(ICON_DIR, "icon.icns"), Buffer.concat([icnsHead, icnsBody]));

// ---------------------------------------------------------------- ico
const icoSizes = [16, 20, 24, 32, 40, 48, 64, 128, 256];
const icoPngs = icoSizes.map((s) => render(buildSvg(tight(s)), s));
const icoHeader = Buffer.alloc(6);
icoHeader.writeUInt16LE(0, 0);
icoHeader.writeUInt16LE(1, 2);
icoHeader.writeUInt16LE(icoSizes.length, 4);
let offset = 6 + 16 * icoSizes.length;
const icoDir = icoSizes.map((s, i) => {
  const e = Buffer.alloc(16);
  e.writeUInt8(s >= 256 ? 0 : s, 0);
  e.writeUInt8(s >= 256 ? 0 : s, 1);
  e.writeUInt16LE(1, 4); // planes
  e.writeUInt16LE(32, 6); // bpp
  e.writeUInt32LE(icoPngs[i].length, 8);
  e.writeUInt32LE(offset, 12);
  offset += icoPngs[i].length;
  return e;
});
writeFileSync(join(ICON_DIR, "icon.ico"), Buffer.concat([icoHeader, ...icoDir, ...icoPngs]));

// ---------------------------------------------------------------- master svg
mkdirSync(DESIGN_DIR, { recursive: true });
writeFileSync(join(DESIGN_DIR, "luna-icon.svg"), buildSvg(mac(1024)));
writeFileSync(join(DESIGN_DIR, "luna-icon-small.svg"), buildSvg(mac(32)));

console.log(`wrote ${count} PNGs, icon.icns (${icnsEntries.length} sizes), icon.ico (${icoSizes.length} sizes)`);
console.log(`master: ${relative(APP_DIR, join(DESIGN_DIR, "luna-icon.svg"))}`);
