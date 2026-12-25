#!/usr/bin/env node
// 官网静态回归：本地资源、页内/跨页锚点、复制目标与公开截图的基本约束。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const site = path.join(repo, 'website');
const pages = ['index.html', 'docs.html'];
const htmlByPage = new Map(pages.map(page => [page, fs.readFileSync(path.join(site, page), 'utf8')]));
const idsByPage = new Map([...htmlByPage].map(([page, html]) => [page, new Set([...html.matchAll(/\sid="([^"]+)"/g)].map(match => match[1]))]));

for (const [page, html] of htmlByPage) {
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(match => match[1]);
  assert.equal(ids.length, new Set(ids).size, `${page}: 存在重复 id`);

  for (const match of html.matchAll(/\s(?:href|src)="([^"]+)"/g)) {
    const ref = match[1];
    if (/^(?:https?:|mailto:|data:|javascript:)/.test(ref)) continue;
    const [filePart, anchor] = ref.split('#');
    const targetPage = filePart || page;
    const targetPath = path.resolve(site, targetPage);
    assert.ok(targetPath.startsWith(site + path.sep) || targetPath === site, `${page}: 本地引用越界 ${ref}`);
    assert.ok(fs.existsSync(targetPath), `${page}: 本地引用不存在 ${ref}`);
    if (anchor) {
      assert.ok(htmlByPage.has(targetPage), `${page}: 锚点目标不是官网页面 ${ref}`);
      assert.ok(idsByPage.get(targetPage)?.has(anchor) || targetPage === page && ids.includes(anchor), `${page}: 锚点不存在 ${ref}`);
    }
  }

  for (const match of html.matchAll(/\sdata-copy="([^"]+)"/g)) {
    assert.ok(ids.includes(match[1]), `${page}: 复制按钮目标不存在 ${match[1]}`);
  }
  assert.ok(!/F:\\centos|C:\\Users|Base directory for this skill|那你帮我搞完这个/.test(html), `${page}: 含有本机私有路径或会话原文`);
}

const home = htmlByPage.get('index.html');
const docs = htmlByPage.get('docs.html');
assert.match(docs, /class="docs-menu-toggle"[^>]+aria-controls="docs-sidebar"/, 'docs: 缺少移动端目录开关');
assert.match(docs, /class="docs-outline"[^>]*aria-label="本页目录"/, 'docs: 缺少桌面右侧本页目录');
assert.match(docs, /class="docs-nav-group">入门<\/p>[\s\S]*class="docs-nav-group">集成<\/p>/, 'docs: 左侧目录分组缺失');
const agentBlock = home.match(/<div class="agent-list"[\s\S]*?<\/div>/)?.[0] || '';
assert.equal((agentBlock.match(/<span>/g) || []).length, 32, '主页支持清单应保持 32 家');
assert.equal((home.match(/data-gallery-slide/g) || []).length, 4, '产品轮播应保持四帧');
assert.equal((home.match(/data-gallery-to="\d"/g) || []).length, 4, '轮播切换按钮与帧数不一致');
assert.match(home, /data-gallery-prev[\s\S]*data-gallery-next/, '轮播缺少前后切换按钮');
assert.match(home, /data-gallery-toggle/, '轮播缺少播放暂停按钮');
for (const name of ['gallery-sessions.png', 'gallery-stats.png', 'gallery-heatmap.png']) {
  assert.ok(fs.statSync(path.join(site, 'assets', name)).size > 50_000, `轮播截图缺失或异常小: ${name}`);
}
const shot = fs.readFileSync(path.join(site, 'assets', 'dashboard.png'));
assert.ok(shot.length > 50_000, '真实产品截图缺失或异常小');
assert.equal(shot.subarray(1, 4).toString(), 'PNG', '产品截图不是 PNG');
assert.ok(fs.existsSync(path.join(site, '.nojekyll')), '缺少 .nojekyll');
assert.ok(fs.existsSync(path.join(repo, '.github', 'workflows', 'pages.yml')), '缺少 Pages 工作流');
console.log('site-check: 2 页、本地资源、锚点、复制按钮、32 家清单与真实截图全部通过');
