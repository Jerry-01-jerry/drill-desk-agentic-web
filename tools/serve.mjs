// Tiny static server for local testing. CORS only on public agent artifacts, like _headers.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, normalize, extname } from 'node:path';
const [dir, port] = [process.argv[2], Number(process.argv[3] || 8081)];
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.hocon': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml' };
const publicArtifact = (p) => /(agent-manifest\.json|\.network\.json|\.hocon|links\.json)$/.test(p);
createServer(async (req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.endsWith('/')) p += 'index.html';
  const file = normalize(join(dir, p));
  if (!file.startsWith(normalize(dir))) { res.writeHead(403).end(); return; }
  try {
    const body = await readFile(file);
    const h = { 'Content-Type': types[extname(file)] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' };
    if (publicArtifact(p)) h['Access-Control-Allow-Origin'] = '*';
    res.writeHead(200, h).end(body);
  } catch { res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found'); }
}).listen(port, () => console.log(`serving ${dir} on http://localhost:${port}`));
