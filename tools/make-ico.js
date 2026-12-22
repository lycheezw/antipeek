// 把 assets/icon.png 包装成 assets/icon.ico（PNG 直嵌 ICO，Vista+ 支持 256px PNG 载荷）
const fs = require('fs');
const path = require('path');
const png = fs.readFileSync(path.join(__dirname, '..', 'assets', 'icon.png'));
const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0); // reserved
header.writeUInt16LE(1, 2); // type icon
header.writeUInt16LE(1, 4); // count
const entry = Buffer.alloc(16);
entry[0] = 0; entry[1] = 0; // 256px (0 = 256)
entry[2] = 0; entry[3] = 0; // palette / reserved
entry.writeUInt16LE(1, 4);  // planes
entry.writeUInt16LE(32, 6); // bpp
entry.writeUInt32LE(png.length, 8);
entry.writeUInt32LE(22, 12); // offset = 6 + 16
fs.writeFileSync(path.join(__dirname, '..', 'assets', 'icon.ico'), Buffer.concat([header, entry, png]));
console.log('icon.ico written');
