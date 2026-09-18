// ---------------- claude 解析器（~/.claude/projects/<slug>/*.jsonl） ----------------
// 从 agent-acta-server.mjs 拆出（纯搬家，逻辑零改动）。导出 scanClaude + claudeUserText /
// claudeIsToolResultOnly / claudeIsCommandText（详情 entryContent 与扫描必须同一口径）。
// 逐行增量解析 transcript：user 文本消息开新 turn，assistant 累加 usage/tools
import fs from 'node:fs';
import path from 'node:path';
import { files, entries, addEntry, modelName, modelList, windowOf, markKind, listDirCached, isDir } from './shared.mjs';

export function claudeUserText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const texts = content.filter(b => b && b.type === 'text').map(b => b.text || '');
    return texts.join('\n');
  }
  return '';
}
export function claudeIsToolResultOnly(content) {
  return Array.isArray(content) && content.length > 0 && content.every(b => b && (b.type === 'tool_result'));
}
// /clear、!命令 等命令消息不是 LLM 请求，不产生 turn（扫描与详情两处必须同一口径，否则轮次对不上）
export function claudeIsCommandText(text0) {
  const t = String(text0).trimStart();
  return t.startsWith('<command-name>') || t.startsWith('<local-command');
}

export function claudeIdBase(fp) { return 'c#' + fp.replace(/[\\/:]/g, '~') + '#'; }
// qoder-cn 专属字段（claude 转录里没有，别家解析出的条目也不该带）：
//   credits / ctxRatio —— 来自 message.usage（qoder 的 token 全 0，真实用量只有积分和上下文占比）；
//   compacts / compPre / compPost —— 来自 compact_boundary 系统行的 compactMetadata（压缩前后 token）。
function emitClaudeTurns(agent, fp, slug, data, fromIdx) {
  const isQoder = agent === 'qoder' || agent === 'qoder-cn';
  const idBase = claudeIdBase(fp);
  for (let i = fromIdx; i < data.turns.length; i++) {
    const t = data.turns[i];
    const total = t.tin + t.tout + t.tcache;
    addEntry(idBase + t.idx, {
      agent, project: data.cwd || slug, session: path.basename(fp, '.jsonl'),
      time: t.time, dur: Math.max(0, t.lastTs - t.time), status: t.err ? 'error' : 'ok',
      tin: t.tin, tout: t.tout, tcache: t.tcache, total,
      // ctx = 窗口容量：转录里没有这个字段，按模型名查 CTX_WINDOWS 表，认不出就是 0
      // （页面此时只显示占用、不画进度条 —— 见页面对 ctxUsed 的兜底）。
      // ctxUsed = 这一轮结束时的实际占用（轮内**最后一次**调用的 prompt 全量，非累加）。
      ctx: windowOf(t.models), ctxUsed: t.ctxUsed || null,
      rounds: t.calls, tools: t.tools, calls: t.calls, // claude: rounds=calls=轮内 assistant 消息数
      // models 在这里再过一遍 modelList：持久化状态里可能存的是首次扫描时映射表尚未建立
      // 而烤进去的原始 key（如 qoder 的 q37fmodel），恢复路径直接重放会显示假模型名。
      // 存原始 key 反而更好（保留源信息），这里用当前映射表纠正即可。
      models: modelList(t.models), preview: t.preview,
      // R19：claude 的转录没有「轮结束」标志（被打断就是戛然而止），服务端只能推算 ——
      // 后面还有轮 = 这一轮确定结束了；最后一轮收不了口，由页面按最后活动时间兜底。
      finished: i < data.turns.length - 1,
      aborted: !!t.aborted, // 用户中断（"[Request interrupted by user]"），与 status:'error' 独立
      toolNames: t.toolNames || {},
      // 仅 qoder 落这三个字段：页面据此把「积分 / 上下文占比 / 压缩前后 token」替进卡片
      //（qoder 的 token 恒为 0，按原样渲染会是一排假 0）。
      ...(isQoder ? {
        credits: t.credits || 0, ctxRatio: t.ctxRatio || 0,
        compacts: t.compacts || 0, compPre: t.compPre || 0, compPost: t.compPost || 0,
      } : {}),
    }, { file: fp, turn: t.idx, kind: 'claude' });
  }
}

// onlyFile：分片首扫用 —— 本次只处理这一个文件，让首扫能按「一个会话文件」为粒度让出事件循环。
// 不传（同步扫描）时行为和以前完全一样；listDirCached 有缓存，反复调用不额外读盘。
export function scanClaude(agent, root, onlyFile) {
  const slugs = listDirCached(root);
  if (!slugs) return;
  // onlyDir 提前算好并**排在 isDir 之前**：分片时每次只处理一个文件，而这个循环是「所有 slug × 每次调用」，
  // 把 isDir（一次 statSync）留在前面会让 stat 次数变成 slug 数 × 文件数（本机 workbuddy 34×59 ≈ 2000 次，
  // 白白多花 ~0.2s）。dirname 是纯字符串运算，放在最前面就能把这一坨整个省掉。
  const onlyDir = onlyFile ? path.dirname(onlyFile) : null;
  for (const slug of slugs) {
    const dir = path.join(root, slug);
    if (onlyDir && dir !== onlyDir) continue; // 不是这个项目目录，整段跳过
    if (!isDir(dir)) continue;
    const names = listDirCached(dir);
    if (!names) continue;
    for (const n of names) {
      if (!n.endsWith('.jsonl')) continue;
      const fp = path.join(dir, n);
      if (onlyFile && fp !== onlyFile) continue;
      let fst; try { fst = fs.statSync(fp); } catch { continue; }
      const key = fp, m = fst.mtimeMs, s = fst.size;
      const prev = files.get(key);
      if (prev && prev.m === m && prev.s === s) {
        // 重启后 entries 为空但 files 状态被恢复：从状态直接重建条目，不重扫文件
        if (prev.data?.turns?.length && !entries.has(claudeIdBase(fp) + (prev.data.turns.length - 1))) emitClaudeTurns(agent, fp, slug, prev.data, 0);
        continue;
      }
      const off = prev?.off || 0;
      const data = prev?.data || { cwd: '', turns: [], emitted: 0 };
      if (s <= off) { files.set(key, { agent, kind: 'claude', m, s, off, data }); markKind('claude'); continue; }
      try {
        const fd = fs.openSync(fp, 'r');
        const buf = Buffer.alloc(s - off);
        fs.readSync(fd, buf, 0, s - off, off);
        fs.closeSync(fd);
        const text = buf.toString('utf8');
        const lastNl = text.lastIndexOf('\n');
        if (lastNl < 0) { files.set(key, { agent, kind: 'claude', m, s, off, data }); markKind('claude'); continue; } // 尚无完整行
        const chunk = text.slice(0, lastNl);
        const newOff = off + lastNl + 1;
        for (const line of chunk.split('\n')) {
          if (!line.trim()) continue;
          let j; try { j = JSON.parse(line); } catch { continue; }
          if (j.cwd && !data.cwd) data.cwd = j.cwd;
          const ts = j.timestamp ? Date.parse(j.timestamp) : 0;
          if (j.type === 'user') {
            const content = j.message?.content;
            if (claudeIsToolResultOnly(content)) continue; // 工具结果不开新轮
            const text0 = claudeUserText(content);
            if (!text0) continue;
            if (claudeIsCommandText(text0)) continue; // 命令消息不算请求
            // 用户中断（Esc）：转录里是一条 user 角色的 "[Request interrupted by user…]"，
            // 它不是真实请求，但按「开卡标特殊状态」口径保留记录 —— aborted=true，页面灰显「已打断」。
            const interrupted = /^\[Request interrupted by user( for tool use)?\]$/.test(text0.trim());
            data.turns.push({
              idx: data.turns.length, time: ts, lastTs: ts,
              tin: 0, tout: 0, tcache: 0, tools: 0, calls: 0, ctxUsed: 0,
              credits: 0, ctxRatio: 0, compacts: 0, compPre: 0, compPost: 0, // qoder 专属，见 emitClaudeTurns
              models: [], mids: [], err: false, aborted: interrupted,
              preview: text0.replace(/\s+/g, ' ').slice(0, 300),
              toolNames: {}, // R20：工具名去重计数（toolNameCounts 说的第二形态：逐行扫到就累计）
            });
          } else if (j.type === 'system' && j.subtype === 'compact_boundary' && data.turns.length) {
            // qoder 的上下文压缩事件（claude 转录没有这个 subtype，别家扫到也不影响：字段不落盘）
            const cur = data.turns[data.turns.length - 1];
            const cm = j.compactMetadata || {};
            cur.compacts++;
            cur.compPre = cm.preTokens || 0;
            cur.compPost = cm.postTokens || 0;
          } else if (j.type === 'assistant' && data.turns.length) {
            const cur = data.turns[data.turns.length - 1];
            // 同一 message.id 可能因续写出现多行，去重避免 token 翻倍。
            // 但 tool_use 是独立调用，不能因为 mid 重复就跳过整条消息：qoder-cn 在同一轮内所有 assistant 消息共享同一个 id，
            // 若直接 continue 会把后续含 tool_use 的消息全部丢弃 → tools=0。
            // 处理：mid 命中去重时只跳过 usage/calls/models（token 口径需要去重），tool_use 与时间戳照常累计。
            const mid = j.message?.id;
            let seenMid = false;
            if (mid) {
              if ((seenMid = cur.mids.includes(mid))) { /* duplicate – skip token fields */ }
              else cur.mids.push(mid);
            }
            if (!seenMid) {
              const u = j.message?.usage || {};
              cur.tin += u.input_tokens || 0;
              cur.tout += u.output_tokens || 0;
              cur.tcache += (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
              const ctxNow = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
              if (ctxNow > 0) cur.ctxUsed = ctxNow;
              cur.calls++;
              const model = j.message?.model;
              const mn = modelName(model);
              if (mn && !cur.models.includes(mn)) cur.models.push(mn);
            }
            // qoder：token 全 0，真实用量在 credits（每次调用计费额）与 context_usage_ratio。
            // 必须放在 mid 去重**之外**：qoder 同轮所有 assistant 消息共享同一个 id（见上方去重注释），
            // 放进 seenMid 守卫里的话一轮只累计到第一次调用。claude 没有这两个字段（|| 0 无副作用），
            // 其续写重复行即使带 usage 也不含 credits，不会重复计费。
            {
              const u = j.message?.usage || {};
              cur.credits += u.credits || 0;
              if (u.context_usage_ratio > 0) cur.ctxRatio = u.context_usage_ratio;
            }
            const blocks = j.message?.content;
            if (Array.isArray(blocks)) {
              for (const b of blocks) {
                if (!b || b.type !== 'tool_use') continue;
                cur.tools++;
                const nm = typeof b.name === 'string' && b.name ? b.name : '?';
                cur.toolNames[nm] = (cur.toolNames[nm] || 0) + 1;
              }
            }
            if (j.isApiErrorMessage) cur.err = true;
            if (ts) cur.lastTs = ts;
          }
        }
        files.set(key, { agent, kind: 'claude', m, s, off: newOff, data });
        markKind('claude');
        // 从最后一个已发轮起重发（进行中的轮会被原地更新）
        emitClaudeTurns(agent, fp, slug, data, Math.max(0, data.emitted - 1));
        data.emitted = data.turns.length;
      } catch {}
    }
  }
}
