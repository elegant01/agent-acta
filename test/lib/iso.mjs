// 测试用的「隔离目录」工具（R34）。放在 test/lib/ 下而非 test/ 顶层：
// test/selftest-contract-test.mjs 有一条「test/ 下每个 .mjs 都必须在 SUITES 里」，
// 而这不是一个可跑的套件，是几个套件共用的工具 —— 顶层放它会逼着把它伪装成一个测试。
//
// 干的事：把**真实** agent 目录链进临时 profile。几个起真服务的脚本都靠这一手做到
// 「服务照常读真实日志，但索引/配置全落在隔离目录里，真实数据一个字节不动」。
//
// 为什么不是 `fs.symlinkSync(..., 'dir')` 一刀切：Windows 上建目录符号链接要管理员权限或开发者模式，
// 而 **junction 不需要任何特权** —— 这正是这些脚本原先都去调 `mklink /J` 的原因。
// node 的 fs.symlinkSync 第三参传 'junction' 走的就是同一条系统调用，于是两边可以统一成一句：
//   win32 → 'junction'（等价于 mklink /J，无特权要求）；POSIX → 'dir'（普通目录符号链接，同样无特权）。
//
// ⚠ 参数顺序是最容易记反的一处：老的命令是 `mklink /J <链接> <目标>`（**链接在前**），
// 而 node 是 `fs.symlinkSync(target, path)`（**目标在前**）。这里按 node 的顺序收参，
// 照着老命令行抄会得到一个指向链接自身的环。
import fs from 'node:fs';
import path from 'node:path';

// 建目录链接。target 必须是**绝对路径**：Windows 的 junction 只认绝对路径（相对路径直接 EINVAL）。
// 返回 { ok, error? } 而不是抛：调用方大多只想「建不起来就跳过这个 agent」，不该整脚本崩。
export function linkDir(target, linkPath) {
  const from = path.resolve(target);
  if (!fs.existsSync(from)) return { ok: false, error: '目标不存在：' + from };
  if (fs.existsSync(linkPath)) return { ok: false, error: '链接位置已被占用：' + linkPath };
  try {
    fs.symlinkSync(from, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (e) {
    return { ok: false, error: e.message };
  }
  // **建完就验一下能不能走通**：POSIX 的 symlink 不校验目标，指向一个不存在的东西也会「建成功」，
  // 而那种情况下服务扫出来是 0 条 —— 症状会显示成「这台机器没有这个 agent 的数据」，
  // 正是这类隔离脚本最怕的假绿。这里当场问一次，把「静默空」变成一句明确的失败。
  try { fs.statSync(linkPath); } catch (e) {
    return { ok: false, error: '链接建了但走不通（' + e.message + '）' };
  }
  return { ok: true, via: process.platform === 'win32' ? 'junction' : 'symlink' };
}

// 关于收尾：`fs.rmSync(profileDir, { recursive: true })` 删的是**链接本身**、不会顺着走到真实目录里
// （node 的 rm 与 symlink/junction 都按 lstat 走，不跟链接），所以调用方照旧整个删掉临时 profile 即可 ——
// 现有几个脚本一直这么干，真实 agent 目录安好，不必额外加一步解链。
