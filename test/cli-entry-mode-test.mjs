// CLI 入口判据（`MODE`）的回归哨兵 —— 这条判错的症状是「**装完任何命令都零输出**」，不是报错。
//
//   node test/cli-entry-mode-test.mjs
//
// 起因（2026-09-30）：同事在 mac 上 `npm i -g @yxzpro/agent-acta` 之后 `agentacta --status` 全空。
// npm 在 Unix 上把 bin 装成**符号链接**，node 交给 `process.argv[1]` 的是被敲的那个路径、不解析软链，
// 而判据原来是「字符串相等」⇒ 判成 'lib' ⇒ `runCli()` 根本不跑 ⇒ 零输出、退出码 0。
// Windows 的 npm 生成 .cmd/.ps1 shim、传真路径，所以只有 Unix 现形 —— 这类「一台机器好一台机器坏」的
// 静默失效必须用**假 realpath** 钉住：这台机没开开发者模式，建不了真软链（fs.symlinkSync 直接 EPERM）。
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { detectMode } from '../core/service.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = path.resolve(path.join(ROOT, 'agent-acta-server.mjs'));

let bad = 0;
const ok = (n, c, d = '') => { if (!c) bad++; console.log(`  ${c ? '✅' : '❌'} ${n}${d ? '  — ' + d : ''}`); };
const id = p => p;                                   // 「没有软链」的世界：realpath 等于原样
// 「p 是指向 ENTRY 的软链」的世界。要先 resolve 再比：detectMode 里 real() 收到的是 resolve 过的路径，
// 在 Windows 上 '/usr/local/bin/agentacta' 会被补成 'C:\usr\local\bin\agentacta'，不 resolve 就永远对不上。
const via = link => p => (path.resolve(p) === path.resolve(link) ? ENTRY : p);

console.log('\n[1] 符号链接就是今天那个坑');
{
  ok('正常路径判成 cli', detectMode(ENTRY, ENTRY, id) === 'cli');
  ok('/usr/local/bin/agentacta（软链到入口）判成 cli —— 改之前这条是 lib',
    detectMode('/usr/local/bin/agentacta', ENTRY, via('/usr/local/bin/agentacta')) === 'cli',
    '实为 ' + detectMode('/usr/local/bin/agentacta', ENTRY, via('/usr/local/bin/agentacta')));
  ok('homebrew 那种 ../lib/node_modules 相对链接也一样',
    detectMode('/opt/homebrew/bin/agentacta', ENTRY, via('/opt/homebrew/bin/agentacta')) === 'cli');
  ok('被 import（argv[1] 是别的文件）判成 lib', detectMode(path.join(ROOT, 'mcp-server.mjs'), ENTRY, id) === 'lib');
  ok('空 argv[1] 判成 lib（不能让空路径误判成 cli）', detectMode(undefined, ENTRY, id) === 'lib');
  ok('指向别处的同名文件不算入口（只认 realpath 落点）',
    detectMode('/tmp/agentacta', ENTRY, id) === 'lib');
  ok('Windows 大小写不敏感仍然成立', detectMode(ENTRY.toUpperCase(), ENTRY.toUpperCase(), id) === 'cli');
}

console.log('\n[2] 真文件系统上：入口直跑确实进 CLI 模式（--where 无副作用，只打路径）');
{
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-entry-mode-'));
  const env = { ...process.env, USERPROFILE: prof, HOME: prof, AGENT_LOG_PORT: '14637',
    APPDATA: path.join(prof, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(prof, 'AppData', 'Local'),
    HERMES_HOME: path.join(prof, 'hermes-home') };
  const r = spawnSync(process.execPath, [ENTRY, '--where'], { env, encoding: 'utf8', timeout: 60000, windowsHide: true });
  const out = String((r.stdout || '') + (r.stderr || ''));
  ok('裸跑入口有输出（零输出就是这次那个 bug 的形状）', out.trim().length > 0, '退出码 ' + r.status + '，输出 ' + out.length + ' 字');
  ok('打的是 hook 命令（CLI 模式才有的东西）', out.includes('--ensure'), out.split('\n').find(l => l.includes('--ensure')) || '（没有 --ensure 那行）');
  fs.rmSync(prof, { recursive: true, force: true, maxRetries: 2 });
}

console.log('\n[3] 默认 real 那一路：入口没有被软链时 realpath 是幂等的');
{
  ok('入口文件存在且 realpath 后仍是它自己', fs.realpathSync(ENTRY) === ENTRY, fs.realpathSync(ENTRY));
  ok('detectMode 用默认 real 判本次运行为 lib（本测试是 import 进来的，argv[1] 是测试文件）',
    detectMode(process.argv[1], ENTRY) === 'lib', String(process.argv[1]));
}

console.log(bad ? '\n❌ 入口判据守卫：' + bad + ' 条红' : '\n✅ 入口判据守卫：软链 / import / 空值 / 真跑一遍 四类成立');
process.exit(bad ? 1 : 0);
