#!/usr/bin/env node
// Agent status helper. Each agent owns one file: ops/status/<id>.json
// Usage:
//   node ops/status.mjs <id> [--name "..."] [--role builder|reviewer|root] [--state queued|working|review|changes|done|blocked]
//        [--task "..."] [--progress 0-100] [--log "..."] [--step "label"] [--stepdone "label"]
//        [--file path] [--verdict pass|changes|fail] [--notes "..."] [--reviews <id>] [--area "..."]
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = join(dirname(fileURLToPath(import.meta.url)), 'status');
mkdirSync(dir, { recursive: true });

const [id, ...rest] = process.argv.slice(2);
if (!id) {
  console.error('usage: node ops/status.mjs <agent-id> --flag value ...');
  process.exit(1);
}
const file = join(dir, `${id}.json`);
const s = existsSync(file)
  ? JSON.parse(readFileSync(file, 'utf8'))
  : { id, name: id, role: 'builder', state: 'queued', area: '', task: '', progress: 0, steps: [], files: [], log: [], review: null, reviews: null };

const now = new Date().toISOString();
for (let i = 0; i < rest.length; i += 2) {
  const k = rest[i].replace(/^--/, '');
  const v = rest[i + 1] ?? '';
  switch (k) {
    case 'name': s.name = v; break;
    case 'role': s.role = v; break;
    case 'area': s.area = v; break;
    case 'state': s.state = v; break;
    case 'task': s.task = v; break;
    case 'progress': s.progress = Math.max(0, Math.min(100, Number(v) || 0)); break;
    case 'log': s.log.push({ t: now, msg: v }); s.log = s.log.slice(-40); break;
    case 'step': if (!s.steps.find((x) => x.label === v)) s.steps.push({ label: v, done: false }); break;
    case 'stepdone': {
      const st = s.steps.find((x) => x.label === v);
      if (st) st.done = true; else s.steps.push({ label: v, done: true });
      break;
    }
    case 'file': if (!s.files.includes(v)) s.files.push(v); break;
    case 'verdict': s.review = { ...(s.review ?? {}), verdict: v, at: now }; break;
    case 'notes': s.review = { ...(s.review ?? {}), notes: v, at: now }; break;
    case 'reviews': s.reviews = v; break;
    default: console.error(`unknown flag --${k}`); process.exit(1);
  }
}
s.updated = now;
writeFileSync(file, JSON.stringify(s, null, 2));
console.log(`[status] ${id}: ${s.state} ${s.progress}% ${s.task}`);
