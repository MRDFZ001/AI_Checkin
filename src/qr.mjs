// 二维码 PNG 生成：编码用 vendored 的 qrcode-generator（MIT，见 vendor/qrcode.mjs 头部），
// PNG 用 node:zlib 手写最小灰度图，零依赖。供 Qoder 设备授权等链接转二维码扫码登录。
import { deflateSync } from 'node:zlib';
import qrcode from './vendor/qrcode.mjs';

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

// text → PNG Buffer。scale 为每模块像素数，margin 为静区模块数。
export function qrPng(text, { scale = 8, margin = 4 } = {}) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount();
  const size = (count + margin * 2) * scale;
  const raw = Buffer.alloc(size * (size + 1));
  for (let y = 0; y < size; y++) {
    const rowStart = y * (size + 1);
    raw[rowStart] = 0; // filter: none
    const moduleY = Math.floor(y / scale) - margin;
    for (let x = 0; x < size; x++) {
      const moduleX = Math.floor(x / scale) - margin;
      const dark = moduleX >= 0 && moduleY >= 0 && moduleX < count && moduleY < count
        && qr.isDark(moduleY, moduleX);
      raw[rowStart + 1 + x] = dark ? 0 : 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // color type: grayscale
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
