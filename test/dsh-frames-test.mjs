// dsh 帧解码守门（2026-12-14）：
//   dsh 的会话文件是几千帧连续拼接。旧实现从**每个 magic 位置**把「剩余所有字节」交给
//   zstdDecompressSync，依赖「Node 22 的 zstd 只解第一帧」这个未写进文档的行为；
//   Node 24（DSH 0.3 / Electron 44 内置 24.22.3）会把后面所有连续帧一起解出来 ⇒
//     · 工作量 O(帧数²)，正文被重复拼接几千遍；
//     · 扫到一半就把宿主内存顶到十几 GB（2026-12-14 DSH 宿主连环崩溃的根因）。
// 本测试不依赖运行它的 Node 版本：
//   [3] 用「喂给解压器的总字节数」量是否只喂单帧（旧实现是 帧数 × 文件大小）；
//   [4] 把 zstdDecompressSync 打桩成 Node 24 的行为（一次解出后面所有连续帧），
//       断言 dshDecode 仍然只得到一份正文 —— 回退到旧写法在这条上必红。
import zlib from 'node:zlib';
import { dshDecode, dshFrames, dshFrameEnd } from '../parsers/dsh.mjs';

let bad = 0;
const ok = (n, c, d = '') => { if (!c) bad++; console.log(`  ${c ? '✅' : '❌'} ${n}${d ? '  — ' + d : ''}`); };

// 造 N 帧连续拼接的 zstd 缓冲：每帧一行 JSON（与 dsh 落盘形状一致）
const N = 300;
const lines = [];
const chunks = [];
for (let i = 0; i < N; i++) {
  const s = JSON.stringify({ type: 'turn/start', data: { turn: i + 1 }, time: 1700000000000 + i });
  lines.push(s);
  chunks.push(zlib.zstdCompressSync(Buffer.from(s + '\n')));
}
const buf = Buffer.concat(chunks);
const want = lines.map(s => s + '\n').join('');

console.log('\n[1] 帧边界');
const frames = dshFrames(buf);
ok('帧数 = ' + N, frames.length === N, '实为 ' + frames.length);
let covered = 0, mono = true;
for (let i = 0; i < frames.length; i++) {
  const [s, e] = frames[i];
  covered += e - s;
  if (i && frames[i - 1][1] !== s) mono = false;
}
ok('帧区间首尾相接且覆盖整个文件', mono && covered === buf.length, `covered=${covered}/${buf.length}`);
ok('dshFrameEnd 对同一帧幂等', frames.every(([s, e]) => dshFrameEnd(buf, s) === e));

console.log('\n[2] 假命中 / 半帧');
const fake = Buffer.concat([buf, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00])]);
ok('尾部假 magic 不产生帧', dshFrames(fake).length === N);
const half = buf.subarray(0, buf.length - 5);
ok('半帧（最后 5 字节缺失）不产生帧', dshFrames(half).length === N - 1);
ok('半帧解码只丢最后一帧', dshDecode(half) === lines.slice(0, N - 1).map(s => s + '\n').join(''));

console.log('\n[3] 解压器输入量（与 Node 版本无关的回归闸）');
const orig = zlib.zstdDecompressSync;
let fed = 0, calls = 0;
zlib.zstdDecompressSync = function (b, ...rest) { fed += b.length; calls++; return orig.call(this, b, ...rest); };
let text;
try { text = dshDecode(buf); } finally { zlib.zstdDecompressSync = orig; }
ok('解出的正文 = 原始 JSONL', text === want);
ok('每帧只喂单帧字节（总输入 = 文件大小，不是 帧数 × 文件大小）', fed === buf.length, `fed=${fed} buf=${buf.length}`);
ok('解压调用次数 = 帧数', calls === N, '实为 ' + calls);

console.log('\n[4] 模拟 Node 24：一次解出后面所有连续帧');
const MAGIC = 0xFD2FB528;
function decodeAllFrom(b) {
  let out = '';
  for (let i = 0; i + 4 <= b.length;) {
    if (b.readUInt32LE(i) !== MAGIC) { i++; continue; }
    const e = dshFrameEnd(b, i);
    if (e == null) { i++; continue; }
    try { out += orig(b.subarray(i, e)).toString('utf8'); } catch {}
    i = e;
  }
  return Buffer.from(out);
}
zlib.zstdDecompressSync = (b) => decodeAllFrom(b);
try { text = dshDecode(buf); } finally { zlib.zstdDecompressSync = orig; }
ok('Node 24 语义下正文仍只出现一次', text === want);

console.log(bad ? `\n${bad} 项失败` : '\n全部通过');
process.exit(bad ? 1 : 0);
