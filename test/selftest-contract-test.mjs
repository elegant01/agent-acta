#!/usr/bin/env node
// selftest.mjs 这个 runner 自己的回归（R32 / I5）。
//
// runner 不能被自己跑（会套一层同样的清单递归下去），所以 selftest 里遇到它时改跑本文件这个**替身**。
// 要守住的不是「脚本有没有红」，而是 runner 的四条口径：登记表全不全、默认不跑的是不是都给了理由、
// 选不中脚本时不能当绿、超时/失败/成功三态分类与退出码对不对。最后一条尤其要紧 ——
// 「超时」和「断言红」在页面上必须是两件事（前者多半是在等一个不会来的端口，后者才是代码坏了）。
//
//   node test/selftest-contract-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TDIR = path.dirname(fileURLToPath(import.meta.url));
const RUNNER = path.join(TDIR, 'selftest.mjs');
const SRC = fs.readFileSync(RUNNER, 'utf8');
const PORT = 'selftest-contract';

let fail = 0;
const ok = (name, cond, extra = '') => { if (!cond) fail++; console.log((cond ? '  ✓ ' : '  ✗ ') + name + (extra ? '  ' + extra : '')); };

// 从源码里把 GROUPS / SUITES 两张表抠出来求值 —— 不复制一份清单（复制的那份一定会和真的漂移）。
const grab = (name) => {
  const i = SRC.indexOf('const ' + name + ' = [');
  if (i < 0) throw new Error('抠不到 ' + name);
  let d = 0, j = SRC.indexOf('[', i);
  for (let k = j; k < SRC.length; k++) {
    if (SRC[k] === '[') d++;
    else if (SRC[k] === ']') { d--; if (!d) return eval(SRC.slice(j, k + 1)); }
  }
  throw new Error(name + ' 括号不配对');
};
const GROUPS = grab('GROUPS'), SUITES = grab('SUITES');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'al-selftest-'));
const run = (args, cwd = TDIR) => spawnSync(process.execPath, [cwd === TDIR ? RUNNER : path.join(cwd, 'selftest.mjs'), ...args], { encoding: 'utf8', cwd, timeout: 120000 });

try {
  console.log('[1] 登记表完整（漏登记 = 静默少一类检查，比红更糟）');
  const onDisk = fs.readdirSync(TDIR).filter(f => f.endsWith('.mjs')).sort();
  const listed = SUITES.flatMap(s => [s.f, s.self].filter(Boolean)).sort();
  const missing = onDisk.filter(f => !listed.includes(f));
  ok('test/ 下每个 .mjs 都在 SUITES 里', missing.length === 0, missing.join(' ') || ('登记 ' + listed.length + ' / 盘上 ' + onDisk.length));
  ok('SUITES 没有指向不存在的文件', listed.every(f => fs.existsSync(path.join(TDIR, f))), listed.filter(f => !fs.existsSync(path.join(TDIR, f))).join(' '));
  ok('每条都落在已定义的组里', SUITES.every(s => GROUPS.some(g => g.id === s.g)), SUITES.filter(s => !GROUPS.some(g => g.id === s.g)).map(s => s.f + ':' + s.g).join(' '));
  ok('runner 自己标了 self（防递归）', SUITES.some(s => s.f === 'selftest.mjs' && s.self));
  ok('替身脚本存在，且没被当成普通脚本登记（否则一条清单纯跑两遍）',
    fs.existsSync(path.join(TDIR, 'selftest-contract-test.mjs')) && !SUITES.some(s => s.f === 'selftest-contract-test.mjs'));

  console.log('\n[2] 默认不跑的必须自带理由；没有失败概念的脚本永不自检');
  const defGroups = new Set(GROUPS.filter(g => g.def).map(g => g.id));
  const off = SUITES.filter(s => !defGroups.has(s.g));
  const noWhy = off.filter(s => !s.why || s.why.length < 8);
  ok('默认不跑的 ' + off.length + ' 条都有 why', noWhy.length === 0, noWhy.map(s => s.f).join(' ') || '页面上「为什么少了这类测试」就靠这句');
  const none = GROUPS.find(g => g.id === 'none');
  ok('none 组存在且默认不跑', !!none && !defGroups.has('none'));
  const probeish = SUITES.filter(s => s.g === 'none');
  ok('bench / probe 全被归进 none 组', probeish.length >= 5 && !SUITES.some(s => /^first-|probe/.test(s.f) && s.g !== 'none'),
    'none 组 ' + probeish.length + ' 条：' + probeish.map(s => s.f.replace('.mjs', '')).join(' '));
  ok('none 组里不许混进真回归', !SUITES.some(s => s.g === 'none' && /-test\.mjs$/.test(s.f) && !/selftest/.test(s.f)));

  console.log('\n[3] 选不中脚本不能当绿（退 2，且明说没匹配到）');
  const nomatch = run(['--only', '这张表里没这个东西']);
  ok('退出码 2', nomatch.status === 2, '实际 ' + nomatch.status);
  ok('话说清楚了', /没有匹配到任何脚本/.test(nomatch.stderr || ''), (nomatch.stderr || '').split('\n').find(l => l.includes('selftest')) || '');

  console.log('\n[4] 三态分类与退出码');
  const out = path.join(work, 'r.json');
  const one = run(['--only', 'page-syntax', '--out', out]);
  const j = JSON.parse(fs.readFileSync(out, 'utf8'));
  ok('单跑一项退 0', one.status === 0, '实际 ' + one.status + ' / ' + (j.summary || {}).pass + ' 绿');
  ok('结果文件是 v:1 + 行 + 汇总', j.v === 1 && j.rows.length === 1 && j.summary.total === 1, 'rows=' + j.rows.length);
  ok('pass 态带文件名与标题', j.rows[0].file === 'page-syntax.mjs' && !!j.rows[0].title);
  ok('盖了版本与构建章', !!j.self?.version && !!j.self?.build && j.self.parserRev != null, j.self?.version + ' / ' + j.self?.build);
  ok('未跑的进了 skipped 且带理由', j.skipped.length === SUITES.length - 1 && j.skipped.every(s => !!s.why), 'skipped=' + j.skipped.length);
  ok('分组表随结果一起出（页面据此解释「为什么少了这类」）', Array.isArray(j.groups) && j.groups.length === GROUPS.length && j.groups.every(g => !!g.label));

  // 超时用 page-syntax 演：它不起服务、不 spawn，杀干净不留孤儿进程。
  const to = run(['--only', 'page-syntax', '--timeout', '1', '--out', path.join(work, 'to.json')]);
  const tj = JSON.parse(fs.readFileSync(path.join(work, 'to.json'), 'utf8'));
  ok('超时算不绿（退出码 1）', to.status === 1, '实际 ' + to.status);
  ok('超时与断言红分得开', tj.rows[0].status === 'timeout' && tj.rows[0].code === null, 'status=' + tj.rows[0].status + ' code=' + tj.rows[0].code);
  ok('超时把等多久说出来了', /超时 1ms/.test(tj.rows[0].tail), tj.rows[0].tail);

  const g = run(['--group', 'static', '--out', path.join(work, 'g.json')]);  const gj = JSON.parse(fs.readFileSync(path.join(work, 'g.json'), 'utf8'));
  ok('--group 只跑该组', gj.summary.total === SUITES.filter(s => s.g === 'static').length && gj.rows.every(r => r.group === 'static'), 'total=' + gj.summary.total);
  const only = run(['--only', 'page', '--out', path.join(work, 'o.json')]);
  const oj = JSON.parse(fs.readFileSync(path.join(work, 'o.json'), 'utf8'));
  ok('--only 前缀能匹上多个', oj.summary.total > 1 && only.status === 0, 'total=' + oj.summary.total);

  console.log('\n[5] 真·断言红要被判成 fail（在临时目录里演：复制 runner + 换一个必然 exit(1) 的脚本）');
  // 为什么不在 test/ 里造红：那需要往仓库里写一个坏脚本，或给 runner 加一个只为测试存在的后门。
  // 复制一份 runner 到临时目录、再给它一个同目录的假脚本，走的是完全相同的代码路径（同一套选表、
  // 同一次 spawnSync、同一个分类函数），红/绿判据没有被特供。
  const fakeDir = path.join(work, 'runner');
  fs.mkdirSync(fakeDir, { recursive: true });
  // 替身服务端只要导出 LIBRO 的那几个字段（runner 只借版本/指纹/数据目录，不调 open()）。
  // dataDir 必须给：默认结果落点就是它，缺了 runner 会在 import 阶段就崩 —— 那正是「runner 自己红了」，
  // 而不是被测脚本红，两者在 [4]/[5] 里判得开，所以这里得给它一份完整的。
  fs.writeFileSync(path.join(work, 'agent-acta-server.mjs'),
    'export const LIBRO = { version: "0.0-fake", build: "deadbeef", dataDir: ' +
    JSON.stringify(path.join(work, 'fake-data')) + ', parserRev: { codex: 3 } };\n');
  fs.writeFileSync(path.join(fakeDir, 'broken.mjs'),
    "console.log('  ✗ 假红第一条');\nconsole.log('  ✗ 假红第二条');\nconsole.log('\\n✗ 2 项失败');\nprocess.exit(1);\n");
  fs.writeFileSync(path.join(fakeDir, 'passing.mjs'), "console.log('\\n✓ 全部通过');\n");
  fs.writeFileSync(path.join(fakeDir, 'selftest.mjs'),
    SRC.replace("{ f: 'page-syntax.mjs', g: 'static', t: '页面语法与引用完整性' }", "{ f: 'broken.mjs', g: 'static', t: '必然红的替身' }")
      .replace("{ f: 'page-check.mjs', g: 'static', t: '模板标识符与 setup return 对齐' }", "{ f: 'passing.mjs', g: 'static', t: '应当绿的替身' }"));
  const fakeOut = path.join(work, 'fake.json');
  const fr = run(['--only', 'broken,passing', '--out', fakeOut], fakeDir);
  const fj = JSON.parse(fs.readFileSync(fakeOut, 'utf8'));
  const brow = fj.rows.find(r => r.file === 'broken.mjs'), prow = fj.rows.find(r => r.file === 'passing.mjs');
  ok('runner 自己退 1', fr.status === 1, '实际 ' + fr.status);
  ok('exit(1) 判成 fail 且 code 留着', brow?.status === 'fail' && brow?.code === 1, brow?.status + '/' + brow?.code);
  ok('把脚本里 ✗ 的那几条收进 reds', Array.isArray(brow?.reds) && brow.reds.length >= 2, 'reds=' + (brow?.reds || []).length);
  ok('同批里的绿项不受牵连', prow?.status === 'pass');
  ok('汇总数得对', fj.summary.fail === 1 && fj.summary.pass === 1 && fj.summary.total === 2, JSON.stringify(fj.summary));
  ok('末行话说的是「几项不绿」', /✗ 自检：1 项不绿/.test(String(fr.stdout)), (String(fr.stdout).split('\n').find(l => l.includes('自检')) || '').trim());

  console.log('\n[6] 默认清单真的可跑（只验选中的是哪几组，不真跑一遍）');
  const defList = SUITES.filter(s => defGroups.has(s.g));
  ok('默认全是 fixture 型脚本（不依赖仓库外与常驻服务）',
    !defList.some(s => /pack-smoke|cursor-detect|-parity|dsh-test|r15-kimi|bench|probe|first-screen/.test(s.f)),
    '默认 ' + defList.length + ' 条 / 登记 ' + SUITES.length + ' 条');
  ok('三条硬口径各有一条守着（parser-rev / doctor / mcp）',
    ['parser-rev-test.mjs', 'doctor-test.mjs', 'mcp-test.mjs'].every(f => defList.some(s => s.f === f)));
  // 落点是这次设计里最容易悄悄退回去的一条：写成 TDIR 下那个文件，源码树自测照样绿，
  // 但常驻服务（全局包，files 里没有 test/）读不到 —— 页面会永远显示「还没跑过自检」。
  ok('默认落点跟着数据目录走，不是仓库里的 test/',
    /OUT_DEFAULT\s*=\s*path\.join\(LIBRO\.dataDir/.test(SRC) && !/path\.join\(TDIR,\s*['"]\.selftest/.test(SRC));
} finally {
  try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
}

console.log('\n' + (fail ? '✗ ' + fail + ' 项失败（runner 的口径不可信，页面上的红绿也就不可信）' : '✓ selftest runner 四条口径成立：登记全、理由全、选不中不装绿、三态分得开'));
process.exit(fail ? 1 : 0);
