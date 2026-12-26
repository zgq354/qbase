#!/usr/bin/env node
/**
 * Single-source brand asset generator & verifier for qbase.
 *
 * Generates:
 *   - site/favicon.svg                          (120x120 vector monolith, pad 18 golden ratio)
 *   - packages/shell-tauri/assets/icons/icon.png             (512x512 PNG)
 *   - packages/shell-tauri/assets/icons/icon.icns            (macOS multi-resolution ICNS)
 *   - packages/shell-tauri/assets/icons/icon.ico             (Windows multi-resolution ICO: 16..256)
 *   - packages/shell-tauri/assets/icons/tray-icon.png        (44x44 macOS template PNG, 30.6x25.5 visible, 85% centered)
 *   - packages/shell-tauri/assets/icons/tray-icon-dark.png   (32x32 Windows dark silhouette for light taskbar, 22.1x18.7 visible, 85% centered)
 *   - packages/shell-tauri/assets/icons/tray-icon-light.png  (32x32 Windows white silhouette for dark taskbar, 22.1x18.7 visible, 85% centered)
 *   - site/assets/og-image.png                  (1200x630 Open Graph banner)
 *
 * Requires `rsvg-convert` in PATH when generating assets.
 * Run with `--verify` to validate generated PNG dimensions and non-transparent bounding boxes.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { inflateSync } from "node:zlib";

const root = resolve(import.meta.dirname, "..");

/**
 * Canonical App Icon SVG (viewBox="0 0 120 120"):
 * - Outer monolith rect: x=10..110, y=10..110 (100x100, rx=22.5) -> 10/120 HIG transparent margin
 * - Full-perimeter smooth linear gradient rim stroke (0.22 -> 0.11 -> 0.08, no extra top line)
 * - Inner safe frame: pad 18 on all 4 sides -> x=28..92, y=28..92 (64x64)
 * - Golden ratio split inside 64x64: upper 24.45 (38.2%) : lower 39.55 (61.8%)
 */
export function buildAppIconSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" fill="none">
  <defs>
    <linearGradient id="qb-bg" x1="60" y1="10" x2="60" y2="110" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#202630" />
      <stop offset="100%" stop-color="#12161C" />
    </linearGradient>
    <linearGradient id="qb-rim" x1="60" y1="10" x2="60" y2="110" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.22" />
      <stop offset="50%" stop-color="#FFFFFF" stop-opacity="0.11" />
      <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0.08" />
    </linearGradient>
    <linearGradient id="qb-live" x1="48" y1="52.45" x2="48" y2="62.25" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#74C3D6" />
      <stop offset="100%" stop-color="#5CACBF" />
    </linearGradient>
  </defs>
  <rect x="10" y="10" width="100" height="100" rx="22.5" fill="url(#qb-bg)" />
  <rect x="10.675" y="10.675" width="98.65" height="98.65" rx="21.825" stroke="url(#qb-rim)" stroke-width="1.35" />
  <rect x="28" y="52.45" width="40" height="9.8" rx="4.9" fill="url(#qb-live)" />
  <rect x="72.48" y="52.45" width="19.52" height="9.8" rx="4.9" fill="#64B6CA" opacity="0.46" />
  <rect x="36" y="67.33" width="56" height="9.8" rx="4.9" fill="#EEF3F8" opacity="0.72" />
  <rect x="28" y="82.2" width="64" height="9.8" rx="4.9" fill="#EEF3F8" />
</svg>
`;
}

/**
 * macOS menu bar template icon (44x44px @2x for 22pt canvas):
 * - Scaled to 85% around exact center (22, 22) from 36x30px baseline
 * - Visible artwork: 30.6x25.5px (left/right margin 6.7px, top/bottom margin 9.25px)
 * - Bar height 5.95px, layer gap 3.825px, capsule radius 2.975px
 */
export function buildMacTraySvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="44" height="44" viewBox="0 0 44 44" fill="none">
  <rect x="6.7" y="9.25" width="18.7" height="5.95" rx="2.975" fill="#000000" />
  <rect x="28.8" y="9.25" width="8.5" height="5.95" rx="2.975" fill="#000000" opacity="0.52" />
  <rect x="11.8" y="19.025" width="25.5" height="5.95" rx="2.975" fill="#000000" />
  <rect x="6.7" y="28.8" width="30.6" height="5.95" rx="2.975" fill="#000000" />
</svg>
`;
}

/**
 * Windows 11 system tray silhouette (32x32px @2x for 16px slot):
 * - Transparent background, pure monochrome silhouette (W2 scheme)
 * - Scaled to 85% around exact center (16, 16) from 26x22px baseline
 * - Visible artwork: 22.1x18.7px centered (left/right 4.95px, top/bottom 6.65px, bar height 4.25px, rx 2.125px, gap 2.975px)
 */
export function buildWindowsTraySvg(color) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32" fill="none">
  <rect x="4.95" y="6.65" width="13.6" height="4.25" rx="2.125" fill="${color}" />
  <rect x="21.1" y="6.65" width="5.95" height="4.25" rx="2.125" fill="${color}" opacity="0.52" />
  <rect x="8.35" y="13.875" width="18.7" height="4.25" rx="2.125" fill="${color}" />
  <rect x="4.95" y="21.1" width="22.1" height="4.25" rx="2.125" fill="${color}" />
</svg>
`;
}

/**
 * Open Graph social preview card (1200x630) using C2 (远山黛青) + cold-graphite dark surface.
 */
export function buildOgImageSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630" fill="none">
  <defs>
    <linearGradient id="og-bg" x1="0" y1="0" x2="1200" y2="630" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#101419" />
      <stop offset="100%" stop-color="#141A22" />
    </linearGradient>
    <radialGradient id="og-glow" cx="980" cy="110" r="420" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#64B6CA" stop-opacity="0.16" />
      <stop offset="60%" stop-color="#1F6E82" stop-opacity="0.06" />
      <stop offset="100%" stop-color="#101419" stop-opacity="0" />
    </radialGradient>
    <linearGradient id="og-card-stroke" x1="600" y1="36" x2="600" y2="594" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.12" />
      <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0.05" />
    </linearGradient>
    <linearGradient id="icon-bg" x1="60" y1="10" x2="60" y2="110" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#202630" />
      <stop offset="100%" stop-color="#12161C" />
    </linearGradient>
    <linearGradient id="icon-rim" x1="60" y1="10" x2="60" y2="110" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.22" />
      <stop offset="50%" stop-color="#FFFFFF" stop-opacity="0.11" />
      <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0.08" />
    </linearGradient>
    <linearGradient id="icon-live" x1="48" y1="52.45" x2="48" y2="62.25" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#74C3D6" />
      <stop offset="100%" stop-color="#5CACBF" />
    </linearGradient>
  </defs>

  <rect width="1200" height="630" fill="url(#og-bg)" />
  <rect width="1200" height="630" fill="url(#og-glow)" />

  <rect x="36" y="36" width="1128" height="558" rx="20" fill="#151A21" fill-opacity="0.55" stroke="url(#og-card-stroke)" stroke-width="1.5" />

  <!-- Brand Lockup: Cold-graphite monolith + lowercase qbase -->
  <g transform="translate(82 82) scale(0.6)">
    <rect x="10" y="10" width="100" height="100" rx="22.5" fill="url(#icon-bg)" />
    <rect x="10.675" y="10.675" width="98.65" height="98.65" rx="21.825" stroke="url(#icon-rim)" stroke-width="1.35" />
    <rect x="28" y="52.45" width="40" height="9.8" rx="4.9" fill="url(#icon-live)" />
    <rect x="72.48" y="52.45" width="19.52" height="9.8" rx="4.9" fill="#64B6CA" opacity="0.46" />
    <rect x="36" y="67.33" width="56" height="9.8" rx="4.9" fill="#EEF3F8" opacity="0.72" />
    <rect x="28" y="82.2" width="64" height="9.8" rx="4.9" fill="#EEF3F8" />
  </g>
  <text x="166" y="130" fill="#EDF2F7" font-family="'Noto Sans CJK SC', 'Liberation Sans', sans-serif" font-size="38" font-weight="700" letter-spacing="-0.8">qbase</text>

  <!-- Eyebrow -->
  <text x="88" y="218" fill="#64B6CA" font-family="'Noto Sans Mono CJK SC', 'Liberation Mono', monospace" font-size="18" font-weight="700" letter-spacing="1.8">OPEN SOURCE · AGENT-READY · MARKDOWN + GIT</text>

  <!-- Headline -->
  <text x="88" y="294" fill="#EDF2F7" font-family="'Noto Sans CJK SC', 'Liberation Sans', sans-serif" font-size="52" font-weight="700" letter-spacing="-0.5">本地优先、AI 友好的个人知识库框架</text>

  <!-- Subtitle -->
  <text x="88" y="366" fill="#909FB3" font-family="'Noto Sans CJK SC', 'Liberation Sans', sans-serif" font-size="25" font-weight="400">平时用 Obsidian / Typora 正常读写，整理、检索与备份交给任意 AI 助手。</text>
  <text x="88" y="408" fill="#909FB3" font-family="'Noto Sans CJK SC', 'Liberation Sans', sans-serif" font-size="25" font-weight="400">不绑定特定软件或大模型，随时切换最强 Agent，换工具不用搬家。</text>

  <!-- Footer Divider -->
  <line x1="88" y1="486" x2="1112" y2="486" stroke="#293240" stroke-width="1.5" />

  <!-- Footer -->
  <text x="88" y="540" fill="#64B6CA" font-family="'Noto Sans Mono CJK SC', 'Liberation Mono', monospace" font-size="22" font-weight="700">qbase.zgq.me</text>
  <text x="1112" y="540" text-anchor="end" fill="#909FB3" font-family="'Noto Sans CJK SC', 'Liberation Sans', sans-serif" font-size="20" font-weight="400">Obsidian 开箱可读 · CLI + Agent Skill · MIT 开源</text>
</svg>
`;
}

function renderSvgToPng(svg, width, height) {
  return execFileSync("rsvg-convert", ["-w", String(width), "-h", String(height), "-f", "png"], {
    input: svg,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function packIcns(entries) {
  const chunks = [];
  let totalLen = 8;
  for (const { tag, png } of entries) {
    const header = Buffer.alloc(8);
    header.write(tag, 0, 4, "ascii");
    header.writeUInt32BE(8 + png.length, 4);
    chunks.push(header, png);
    totalLen += 8 + png.length;
  }
  const fileHeader = Buffer.alloc(8);
  fileHeader.write("icns", 0, 4, "ascii");
  fileHeader.writeUInt32BE(totalLen, 4);
  return Buffer.concat([fileHeader, ...chunks]);
}

function packIco(entries) {
  const count = entries.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // ICON
  header.writeUInt16LE(count, 4);

  const dir = Buffer.alloc(16 * count);
  let offset = 6 + 16 * count;
  for (let i = 0; i < count; i++) {
    const { size, png } = entries[i];
    const base = i * 16;
    dir[base] = size >= 256 ? 0 : size;
    dir[base + 1] = size >= 256 ? 0 : size;
    dir[base + 2] = 0;
    dir[base + 3] = 0;
    dir.writeUInt16LE(1, base + 4); // planes
    dir.writeUInt16LE(32, base + 6); // bpp
    dir.writeUInt32LE(png.length, base + 8);
    dir.writeUInt32LE(offset, base + 12);
    offset += png.length;
  }
  return Buffer.concat([header, dir, ...entries.map((e) => e.png)]);
}

/**
 * Minimal RGBA PNG decoder (8-bit color type 6) for bounding-box verification.
 */
function inspectPngAlphaBbox(buf) {
  assert.equal(buf.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "Invalid PNG signature");
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString("ascii");
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === "IDAT") {
      idat.push(data);
    }
    pos += 12 + len;
  }
  assert.equal(bitDepth, 8, `Expected 8-bit PNG, got ${bitDepth}`);
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  assert.ok(bpp > 0, `Unsupported PNG colorType ${colorType}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const recon = Buffer.alloc(height * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const rowIn = y * (stride + 1) + 1;
    const rowOut = y * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[rowIn + x];
      const left = x >= bpp ? recon[rowOut + x - bpp] : 0;
      const up = y > 0 ? recon[rowOut - stride + x] : 0;
      const upLeft = x >= bpp && y > 0 ? recon[rowOut - stride + x - bpp] : 0;
      let out = val;
      if (filter === 1) out = (val + left) & 0xff;
      else if (filter === 2) out = (val + up) & 0xff;
      else if (filter === 3) out = (val + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) out = (val + paeth(left, up, upLeft)) & 0xff;
      recon[rowOut + x] = out;
    }
  }
  if (bpp === 3) {
    return { width, height, minX: 0, maxX: width - 1, minY: 0, maxY: height - 1 };
  }
  let minX = width;
  let maxX = -1;
  let minY = height;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const alpha = recon[y * stride + x * 4 + 3];
      if (alpha > 8) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  return { width, height, minX, maxX, minY, maxY };
}

function generateAll() {
  mkdirSync(resolve(root, "packages/shell-tauri/assets/icons"), { recursive: true });
  const appSvg = buildAppIconSvg();
  writeFileSync(resolve(root, "site/favicon.svg"), appSvg);

  const pngBySize = new Map();
  for (const size of [16, 24, 32, 48, 64, 128, 256, 512, 1024]) {
    pngBySize.set(size, renderSvgToPng(appSvg, size, size));
  }

  writeFileSync(resolve(root, "packages/shell-tauri/assets/icons/icon.png"), pngBySize.get(512));

  const icns = packIcns([
    { tag: "icp4", png: pngBySize.get(16) },
    { tag: "icp5", png: pngBySize.get(32) },
    { tag: "icp6", png: pngBySize.get(64) },
    { tag: "ic07", png: pngBySize.get(128) },
    { tag: "ic08", png: pngBySize.get(256) },
    { tag: "ic09", png: pngBySize.get(512) },
    { tag: "ic10", png: pngBySize.get(1024) },
    { tag: "ic11", png: pngBySize.get(32) },
    { tag: "ic12", png: pngBySize.get(64) },
    { tag: "ic13", png: pngBySize.get(256) },
    { tag: "ic14", png: pngBySize.get(512) },
  ]);
  writeFileSync(resolve(root, "packages/shell-tauri/assets/icons/icon.icns"), icns);

  const ico = packIco(
    [16, 24, 32, 48, 64, 128, 256].map((size) => ({
      size,
      png: pngBySize.get(size),
    })),
  );
  writeFileSync(resolve(root, "packages/shell-tauri/assets/icons/icon.ico"), ico);

  writeFileSync(resolve(root, "packages/shell-tauri/assets/icons/tray-icon.png"), renderSvgToPng(buildMacTraySvg(), 44, 44));
  writeFileSync(
    resolve(root, "packages/shell-tauri/assets/icons/tray-icon-dark.png"),
    renderSvgToPng(buildWindowsTraySvg("#121821"), 32, 32),
  );
  writeFileSync(
    resolve(root, "packages/shell-tauri/assets/icons/tray-icon-light.png"),
    renderSvgToPng(buildWindowsTraySvg("#FFFFFF"), 32, 32),
  );

  writeFileSync(resolve(root, "site/assets/og-image.png"), renderSvgToPng(buildOgImageSvg(), 1200, 630));
}

function verifyAll() {
  const iconPng = inspectPngAlphaBbox(readFileSync(resolve(root, "packages/shell-tauri/assets/icons/icon.png")));
  assert.equal(iconPng.width, 512);
  assert.equal(iconPng.height, 512);
  // 10/120 * 512 = 42.67px transparent HIG margin on all four sides
  assert.ok(iconPng.minX >= 40 && iconPng.minX <= 46, `Unexpected icon.png left margin: ${iconPng.minX}`);
  assert.ok(iconPng.minY >= 40 && iconPng.minY <= 46, `Unexpected icon.png top margin: ${iconPng.minY}`);
  assert.ok(511 - iconPng.maxX >= 40 && 511 - iconPng.maxX <= 46, `Unexpected icon.png right margin: ${511 - iconPng.maxX}`);
  assert.ok(511 - iconPng.maxY >= 40 && 511 - iconPng.maxY <= 46, `Unexpected icon.png bottom margin: ${511 - iconPng.maxY}`);

  const macTray = inspectPngAlphaBbox(readFileSync(resolve(root, "packages/shell-tauri/assets/icons/tray-icon.png")));
  assert.equal(macTray.width, 44);
  assert.equal(macTray.height, 44);
  assert.ok(macTray.minX >= 6 && macTray.minX <= 7, `Unexpected tray-icon.png left margin: ${macTray.minX}`);
  assert.ok(43 - macTray.maxX >= 6 && 43 - macTray.maxX <= 7, `Unexpected tray-icon.png right margin: ${43 - macTray.maxX}`);
  assert.ok(macTray.minY >= 9 && macTray.minY <= 10, `Unexpected tray-icon.png top margin: ${macTray.minY}`);
  assert.ok(43 - macTray.maxY >= 9 && 43 - macTray.maxY <= 10, `Unexpected tray-icon.png bottom margin: ${43 - macTray.maxY}`);

  const winTrays = {};
  for (const name of ["tray-icon-dark.png", "tray-icon-light.png"]) {
    const box = inspectPngAlphaBbox(readFileSync(resolve(root, "packages/shell-tauri/assets/icons", name)));
    assert.equal(box.width, 32);
    assert.equal(box.height, 32);
    assert.ok(box.minX >= 4 && box.minX <= 5, `Unexpected ${name} left margin: ${box.minX}`);
    assert.ok(31 - box.maxX >= 4 && 31 - box.maxX <= 5, `Unexpected ${name} right margin: ${31 - box.maxX}`);
    assert.ok(box.minY >= 6 && box.minY <= 7, `Unexpected ${name} top margin: ${box.minY}`);
    assert.ok(31 - box.maxY >= 6 && 31 - box.maxY <= 7, `Unexpected ${name} bottom margin: ${31 - box.maxY}`);
    winTrays[name] = box;
  }

  const ogPng = inspectPngAlphaBbox(readFileSync(resolve(root, "site/assets/og-image.png")));
  assert.equal(ogPng.width, 1200);
  assert.equal(ogPng.height, 630);

  const ico = readFileSync(resolve(root, "packages/shell-tauri/assets/icons/icon.ico"));
  assert.equal(ico.readUInt16LE(4), 7, "Expected 7 resolutions in icon.ico (16..256)");
  const icns = readFileSync(resolve(root, "packages/shell-tauri/assets/icons/icon.icns"));
  assert.equal(icns.subarray(0, 4).toString("ascii"), "icns");
  assert.equal(icns.readUInt32BE(4), icns.length);

  console.log("Brand assets verified:", {
    iconPng,
    macTray,
    winTrays,
    ogPng: { width: ogPng.width, height: ogPng.height },
  });
}

if (!process.argv.includes("--verify")) {
  generateAll();
}
verifyAll();
