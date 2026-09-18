// ---------------- buddy jsonl（codebuddy / workbuddy：<base>/projects/<slug>/<sessionId>.jsonl） ----------------
// 从 agent-acta-server.mjs 拆出（纯搬家，逻辑零改动）。导出 scanBuddy 与口径函数
// （buddyUserText / buddyCall / buddyPreview —— 详情 entryContent 与扫描必须同一口径）。
//
// 与 claude 同族的逐行 jsonl，但记录类型不同：
//   {"type":"message","role":"user"|"assistant"} 开轮/正文
//   {"type":"function_call"} / {"type":"function_call_result"}（callId 配对）/ {"type":"reasoning"}
//   {"type":"turn-metrics","durationMs","tokenDelta"} 一轮收尾 → 精确耗时
//   {"type":"ai-title","aiTitle"} 会话标题
// 两个必须知道的格式坑：
//   1) 用户真实输入常被包在 <system-reminder>（IDE 注入）里，真正的 prompt 在 <user_query> 中
//      （workbuddy 几乎全是这种），codebuddy 多数是裸文本 —— 先取 user_query，再剥 system-reminder 段。
//   2) token 用量挂在「每次 LLM 调用」的记录上，既可能在 message:assistant 也可能在 function_call，
//      按 providerData.messageId 去重累加（实测累加值 == turn-metrics.tokenDelta，可互相校验）；
//      且 usage.input_tokens 含缓存命中，要减去 cache_read_input_tokens 才与 claude 口径一致。
import fs from 'node:fs';
import path from 'node:path';
import { files, entries, addEntry, markKind, listDirCached, isDir } from './shared.mjs';

export const BUDDY_SKIP_RE = /^(<command-name>|<local-command|<system-reminder|<cb_summary>)/;

export function buddyUserText(content) {
  const blocks = Array.isArray(content) ? content : [];
  const raw = blocks.map(b => (typeof b === 'string' ? b : String(b?.text || ''))).join('\n');
  if (!raw.trim()) return '';
  const q = /<user_query>([\s\S]*?)<\/user_query>/.exec(raw);
  if (q && q[1].trim()) return q[1].replace(/\s+/g, ' ').trim();
  const rest = raw.replace(/<system-reminder[\s\S]*?<\/system-reminder>/g, '').trim();
  if (!rest || BUDDY_SKIP_RE.test(rest)) return ''; // 纯注入/命令消息不开新轮（与详情同口径）
  return rest;
}

export function buddyUsage(j) {
  const u = j.message?.usage || j.providerData?.usage;
  const raw = j.providerData?.rawUsage;
  if (!u && !raw) return null;
  const inAll = u?.input_tokens ?? raw?.prompt_tokens ?? 0;
  // 两处都有可能带缓存命中数，取大者（口径：input_tokens 含缓存）
  const cache = Math.max(u?.cache_read_input_tokens || 0, raw?.prompt_tokens_details?.cached_tokens || 0);
  const tout = u?.output_tokens ?? raw?.completion_tokens ?? 0;
  return { tin: Math.max(0, inAll - cache), tout, tcache: cache };
}

// 一条 LLM 调用的用量（调用可能是 assistant 文本，也可能是 function_call，共用一个 messageId）
export function buddyCall(j) {
  const pd = j.providerData || {};
  return { mid: pd.messageId || j.id || null, model: pd.requestModelName || pd.model || '', usage: buddyUsage(j) };
}

// 预览文案：后台任务通知 / 队友消息 / 压缩摘要同样会开轮（它们确实在烧 token），但预览要把 XML 标签换成看得懂的字
export function buddyPreview(t) {
  const tn = /<task-notification>([\s\S]*?)<\/task-notification>/.exec(t);
  if (tn) {
    const s = /<summary>([\s\S]*?)<\/summary>/.exec(tn[1]);
    return ('[后台任务] ' + (s ? s[1] : tn[1])).replace(/\s+/g, ' ').trim();
  }
  const tm = /<teammate-message[^>]*>([\s\S]*?)<\/teammate-message>/.exec(t);
  if (tm) return ('[队友消息] ' + tm[1].replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
  if (/^<(cb_summary|conversation_history_summary)>/.test(t)) return ('[历史摘要] ' + t.replace(/<\/?[a-z_]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  return t.replace(/\s+/g, ' ').trim();
}

export function buddyIdBase(fp) { return 'b#' + fp.replace(/[\\/:]/g, '~') + '#'; }

function emitBuddyTurns(agent, fp, slug, data, fromIdx) {
  const idBase = buddyIdBase(fp);
  for (let i = fromIdx; i < data.turns.length; i++) {
    const t = data.turns[i];
    addEntry(idBase + t.idx, {
      agent, project: data.cwd || slug, session: data.sessionId || path.basename(fp, '.jsonl'),
      time: t.time, dur: t.dur || Math.max(0, t.lastTs - t.time), status: t.err ? 'error' : 'ok',
      tin: t.tin, tout: t.tout, tcache: t.tcache, total: t.tin + t.tout + t.tcache,
      ctx: 0, rounds: t.calls, tools: t.tools, calls: t.calls, // 同 claude：rounds=calls=轮内 LLM 调用数
      models: t.models, preview: t.preview, name: data.title || null, // name=会话标题（无模型信息时前端用它兜底）
      finished: !!t.finished, aborted: !!t.aborted, toolNames: t.toolNames || {},
    }, { file: fp, turn: t.idx, kind: 'buddyjsonl' });
  }
}

export function scanBuddy(agent, root, onlyFile) { // onlyFile 见 scanClaude 的说明
  const slugs = listDirCached(root);
  if (!slugs) return;
  const onlyDir = onlyFile ? path.dirname(onlyFile) : null; // 同 scanClaude：排在 isDir 之前，省掉 slug 数 × 文件数次 stat
  for (const slug of slugs) {
    const dir = path.join(root, slug);
    if (onlyDir && dir !== onlyDir) continue;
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
        if (prev.data?.turns?.length && !entries.has(buddyIdBase(fp) + (prev.data.turns.length - 1))) emitBuddyTurns(agent, fp, slug, prev.data, 0);
        continue;
      }
      const off = prev?.off || 0;
      const data = prev?.data || { cwd: '', title: '', sessionId: '', turns: [], emitted: 0 };
      if (s <= off) { files.set(key, { agent, kind: 'buddyjsonl', m, s, off, data }); markKind('buddyjsonl'); continue; }
      try {
        const fd = fs.openSync(fp, 'r');
        const buf = Buffer.alloc(s - off);
        fs.readSync(fd, buf, 0, s - off, off);
        fs.closeSync(fd);
        const text = buf.toString('utf8');
        const lastNl = text.lastIndexOf('\n');
        if (lastNl < 0) { files.set(key, { agent, kind: 'buddyjsonl', m, s, off, data }); markKind('buddyjsonl'); continue; } // 尚无完整行
        const newOff = off + lastNl + 1;
        for (const line of text.slice(0, lastNl).split('\n')) {
          if (!line.trim()) continue;
          let j; try { j = JSON.parse(line); } catch { continue; }
          if (j.cwd && !data.cwd) data.cwd = j.cwd;
          if (j.sessionId) data.sessionId = j.sessionId;
          if (j.type === 'ai-title' && j.aiTitle) data.title = String(j.aiTitle).slice(0, 60);
          if (j.type === 'message' && j.role === 'user') {
            const t0 = buddyUserText(j.content);
            if (!t0) continue;
            const ts = j.timestamp || 0;
            if (data.turns.length) data.turns[data.turns.length - 1].finished = true;
            data.turns.push({
              idx: data.turns.length, time: ts, lastTs: ts, dur: 0,
              tin: 0, tout: 0, tcache: 0, tools: 0, calls: 0, mids: [], models: [], err: false,
              preview: buddyPreview(t0).slice(0, 300), toolNames: {}, finished: false, aborted: false,
            });
            continue;
          }
          const cur = data.turns[data.turns.length - 1];
          if (!cur) continue;
          if (j.type === 'turn-metrics') {
            // 一轮收尾：durationMs 是从本轮开始到此刻的真实耗时（比相邻时间戳推算准）
            cur.dur = j.durationMs || 0;
            cur.finished = true;
          } else if (j.type === 'function_call') {
            cur.tools++;
            const nm = typeof j.name === 'string' && j.name ? j.name : (typeof j.toolName === 'string' && j.toolName ? j.toolName : '?');
            cur.toolNames[nm] = (cur.toolNames[nm] || 0) + 1;
          } else if (j.type !== 'message' && j.type !== 'function_call_result') {
            continue;
          }
          const c = buddyCall(j);
          if (c.mid && cur.mids.includes(c.mid)) {
            // 同一次 LLM 调用的多条记录（正文 + 工具调用）已计过用量
          } else if (c.usage) {
            cur.mids.push(c.mid);
            cur.calls++;
            cur.tin += c.usage.tin; cur.tout += c.usage.tout; cur.tcache += c.usage.tcache;
          }
          if (c.model && !cur.models.includes(c.model)) cur.models.push(c.model);
          if (j.status === 'error' || j.status === 'failed') cur.err = true;
          if (j.timestamp) cur.lastTs = Math.max(cur.lastTs, j.timestamp);
        }
        files.set(key, { agent, kind: 'buddyjsonl', m, s, off: newOff, data });
        markKind('buddyjsonl');
        // 从最后一个已发轮起重发（进行中的轮会被原地更新）
        emitBuddyTurns(agent, fp, slug, data, Math.max(0, data.emitted - 1));
        data.emitted = data.turns.length;
      } catch {}
    }
  }
}
