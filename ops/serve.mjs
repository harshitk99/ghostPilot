#!/usr/bin/env node
// Zero-dependency server for the agent board. `node ops/serve.mjs` → http://localhost:4321
import { createServer } from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT ?? 4321);

createServer((req, res) => {
  if (req.url?.startsWith('/api/status')) {
    const dir = join(root, 'status');
    const agents = readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        try { return JSON.parse(readFileSync(join(dir, f), 'utf8')); } catch { return null; }
      })
      .filter(Boolean);
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({ agents, now: new Date().toISOString() }));
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(readFileSync(join(root, 'dashboard.html')));
}).listen(port, '127.0.0.1', () => console.log(`GhostPilot agent board: http://localhost:${port}`));
