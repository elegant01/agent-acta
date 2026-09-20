import { scanClaude } from '../parsers/claude.mjs';
import * as shared from '../parsers/shared.mjs';

shared.files.clear();
shared.entries.clear();

const fp = 'C:/Users/4399/.qoder-cn/projects/F--centos-agentLog/b491f50a-a992-4586-9f29-4f6d24d0c51a.jsonl';
scanClaude('qoder-cn', 'C:/Users/4399/.qoder-cn/projects', fp);

const f = shared.files.get(fp);
if (f && f.data && f.data.turns) {
  console.log('Turns:', f.data.turns.length);
  let totalTools = 0;
  for (let i = 0; i < Math.min(f.data.turns.length, 15); i++) {
    const t = f.data.turns[i];
    if (i === 0 || t.tools > 0) {
      console.log('  turn[' + t.idx + '] tools=' + t.tools + ' calls=' + t.calls);
    } else {
      console.log('  turn[' + t.idx + '] tools=0');
    }
    totalTools += t.tools;
  }
  console.log('Total tools in first 15 turns:', totalTools);
  
  let grandTotal = 0;
  for (const t of f.data.turns) {
    if (t.tools > 0) grandTotal += t.tools;
  }
  console.log('Grand total tools (non-zero only):', grandTotal);
} else {
  console.log('No parse result');
}
