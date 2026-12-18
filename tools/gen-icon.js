// 生成应用图标 assets/icon.png（256x256）：暗底圆角方块 + 眼睛图形
// 纯 Node 实现 PNG 编码（无第三方依赖）
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const W = 256, H = 256;
const px = new Uint8Array(W * H * 4);

function setPx(x, y, r, g, b, a = 255) {
  if (x < 0 || y < 0 || x >= W || y >= H) return;
  const i = (y * W + x) * 4;
  // alpha blend over
  const sa = a / 255, da = px[i + 3] / 255;
  const oa = sa + da * (1 - sa);
  if (oa === 0) return;
  px[i] = Math.round((r * sa + px[i] * da * (1 - sa)) / oa);
  px[i + 1] = Math.round((g * sa + px[i + 1] * da * (1 - sa)) / oa);
  px[i + 2] = Math.round((b * sa + px[i + 2] * da * (1 - sa)) / oa);
  px[i + 3] = Math.round(oa * 255);
}

const R = 56; // 圆角半径
function inRounded(x, y) {
  const cx = Math.min(Math.max(x, R), W - R), cy = Math.min(Math.max(y, R), H - R);
  const dx = x - cx, dy = y - cy;
  return dx * dx + dy * dy <= R * R;
}

for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    if (!inRounded(x, y)) { setPx(x, y, 0, 0, 0, 0); continue; }
    // 底色 + 右上蓝光 + 左下紫光
    const d1 = Math.hypot(x - W * 0.88, y - H * 0.06) / (W * 0.95);
    const d2 = Math.hypot(x - W * 0.05, y - H * 0.98) / (W * 0.95);
    const g1 = Math.max(0, 1 - d1), g2 = Math.max(0, 1 - d2);
    const r = Math.round(18 + 60 * g1 * g1 + 40 * g2 * g2);
    const g = Math.round(20 + 90 * g1 * g1 + 20 * g2 * g2);
    const b = Math.round(28 + 200 * g1 * g1 + 160 * g2 * g2);
    setPx(x, y, r, g, b, 255);
    // 眼睛轮廓（椭圆环）
    const ecx = W / 2, ecy = H / 2;
    const dx = (x - ecx) / 62, dy = (y - ecy) / 40;
    const dEye = Math.hypot(dx, dy);
    if (Math.abs(dEye - 1) < 0.09) setPx(x, y, 232, 234, 242, 235);
    // 虹膜
    const dIris = Math.hypot(x - ecx, y - ecy);
    if (dIris < 21) {
      const hi = Math.hypot(x - ecx + 7, y - ecy + 7) / 26;
      setPx(x, y, Math.round(40 + 100 * (1 - hi)), Math.round(90 + 120 * (1 - hi)), Math.round(230), 255);
    }
    if (dIris < 9) setPx(x, y, 16, 22, 44, 255);
  }
}

// ---------- PNG 编码 ----------
function crc32(buf) {
  let table = crc32.table;
  if (!table) {
    table = crc32.table = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c;
    }
  }
  let c = 0xffffffff;
  for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4);
ihdr[8] = 8; ihdr[9] = 6; // 8bit RGBA
const raw = Buffer.alloc(H * (1 + W * 4));
for (let y = 0; y < H; y++) {
  raw[y * (1 + W * 4)] = 0; // filter none
  Buffer.from(px.buffer, y * W * 4, W * 4).copy(raw, y * (1 + W * 4) + 1);
}
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);
const out = path.join(__dirname, '..', 'assets');
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'icon.png'), png);
console.log('icon.png written: ' + png.length + ' bytes');
