#!/usr/bin/env node
/**
 * Antigravity Terminal Server
 * - WebSocket terminal: node-pty if available, real child_process fallback otherwise
 * - /api/fetch   -> HTTP(S) proxy so the agent can read web pages
 * - /api/search  -> DuckDuckGo HTML search proxy
 * - /api/ollama/* -> transparent proxy to Ollama (avoids CORS + centralises base URL)
 *
 * Usage: node server.js      -> open http://localhost:3579
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const { WebSocketServer } = require('ws');
const { spawn } = require('child_process');
const os = require('os');

let pty;
try {
  pty = require('node-pty');
  console.log('[terminal] node-pty loaded -- real PTY enabled');
} catch (e) {
  console.warn('[terminal] node-pty not available -- using child_process fallback.');
  console.warn('           Real commands still run (ls, git, npm, python, etc.)');
  console.warn('           Interactive TUIs (vim, top, nano) will NOT work here.');
  console.warn('           For full PTY: npm install node-pty');
  pty = null;
}

const PORT = 3579;
const OLLAMA_BASE = process.env.OLLAMA_BASE || 'http://localhost:11434';

// --- HTTP helpers ---------------------------------------------------------
function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function sendJson(res, status, body) {
  cors(res);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function httpGet(rawUrl, { maxRedirects = 5, timeoutMs = 15000, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    let redirects = 0;
    const go = (u) => {
      let parsed;
      try { parsed = new URL(u); } catch { return reject(new Error('invalid URL')); }
      if (!/^https?:$/.test(parsed.protocol)) return reject(new Error('only http/https allowed'));
      const lib = parsed.protocol === 'https:' ? https : http;
      const req = lib.request(
        {
          method: 'GET',
          hostname: parsed.hostname,
          port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
          path: parsed.pathname + parsed.search,
          headers: {
            'User-Agent': 'Mozilla/5.0 (Antigravity-Agent)',
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.9',
            ...headers,
          },
        },
        (resp) => {
          const loc = resp.headers.location;
          if (loc && resp.statusCode >= 300 && resp.statusCode < 400 && redirects < maxRedirects) {
            redirects++;
            resp.resume();
            return go(new URL(loc, u).toString());
          }
          const chunks = [];
          resp.on('data', (c) => chunks.push(c));
          resp.on('end', () => {
            const buf = Buffer.concat(chunks);
            resolve({ status: resp.statusCode, headers: resp.headers, body: buf });
          });
        }
      );
      req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
      req.on('error', reject);
      req.end();
    };
    go(rawUrl);
  });
}

function htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<h[1-6][^>]*>/gi, '\n## ')
    .replace(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, '$2 ($1)')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

// --- Ollama proxy ---------------------------------------------------------
function proxyToOllama(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  const suffix = req.url.replace(/^\/api\/ollama/, '') || '/';
  const target = new URL(suffix, OLLAMA_BASE);
  const lib = target.protocol === 'https:' ? https : http;

  const headers = { ...req.headers };
  delete headers.host;
  delete headers.origin;
  delete headers.referer;

  const upstream = lib.request(
    {
      method: req.method,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: target.pathname + target.search,
      headers,
    },
    (up) => {
      res.writeHead(up.statusCode || 502, { ...up.headers, 'Access-Control-Allow-Origin': '*' });
      up.pipe(res);
    }
  );
  upstream.on('error', (err) => sendJson(res, 502, { error: 'ollama unreachable: ' + err.message }));
  req.pipe(upstream);
}

// --- HTTP server ----------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'OPTIONS') { cors(res); res.writeHead(204); res.end(); return; }

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    const htmlPath = path.join(__dirname, 'index.html');
    if (fs.existsSync(htmlPath)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(htmlPath));
    } else {
      res.writeHead(404); res.end('index.html not found');
    }
    return;
  }

  if (url.pathname.startsWith('/api/ollama')) {
    return proxyToOllama(req, res);
  }

  if (req.method === 'GET' && url.pathname === '/api/fetch') {
    const target = url.searchParams.get('url');
    const format = url.searchParams.get('format') || 'text';
    if (!target) return sendJson(res, 400, { error: 'missing url' });
    try {
      const r = await httpGet(target);
      const ct = (r.headers['content-type'] || '').toLowerCase();
      let body = r.body.toString('utf8');
      if (format === 'text' && ct.includes('html')) body = htmlToText(body);
      const MAX = 60_000;
      const truncated = body.length > MAX;
      if (truncated) body = body.slice(0, MAX) + '\n\n...[truncated]';
      return sendJson(res, 200, {
        url: target,
        status: r.status,
        contentType: ct,
        truncated,
        content: body,
      });
    } catch (err) {
      return sendJson(res, 500, { error: err.message, url: target });
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/search') {
    const q = url.searchParams.get('q');
    if (!q) return sendJson(res, 400, { error: 'missing q' });
    try {
      const ddg = 'https://duckduckgo.com/html/?q=' + encodeURIComponent(q);
      const r = await httpGet(ddg);
      const html = r.body.toString('utf8');
      const results = [];
      const re = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
      let m;
      while ((m = re.exec(html)) !== null && results.length < 8) {
        let link = m[1];
        const uddg = link.match(/[?&]uddg=([^&]+)/);
        if (uddg) { try { link = decodeURIComponent(uddg[1]); } catch {} }
        results.push({
          title: htmlToText(m[2]).trim(),
          url: link,
          snippet: htmlToText(m[3]).trim(),
        });
      }
      return sendJson(res, 200, { query: q, results });
    } catch (err) {
      return sendJson(res, 500, { error: err.message });
    }
  }

  res.writeHead(404); res.end('Not found');
});

// --- WebSocket terminal ---------------------------------------------------
const wss = new WebSocketServer({ server });

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, `http://localhost`);
  const type = url.searchParams.get('type') || 'terminal';
  if (type !== 'terminal') { ws.close(); return; }
  if (pty) handlePtyTerminal(ws);
  else handleSpawnTerminal(ws);
});

// --- Path A: real PTY via node-pty ---
function handlePtyTerminal(ws) {
  console.log('[terminal] PTY client connected');
  const shell = process.platform === 'win32' ? 'cmd.exe' : (process.env.SHELL || '/bin/bash');
  const term = pty.spawn(shell, [], {
    name: 'xterm-256color',
    cols: 120,
    rows: 30,
    cwd: process.env.HOME || os.homedir(),
    env: { ...process.env, TERM: 'xterm-256color' },
  });
  console.log(`[terminal] Spawned ${shell} pid=${term.pid}`);

  term.onData((data) => { try { ws.send(JSON.stringify({ type: 'output', data })); } catch {} });
  term.onExit(({ exitCode }) => {
    console.log(`[terminal] Shell exited code=${exitCode}`);
    try { ws.send(JSON.stringify({ type: 'exit', code: exitCode })); } catch {}
    ws.close();
  });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.type === 'input') term.write(msg.data);
    else if (msg.type === 'resize' && msg.cols && msg.rows) {
      try { term.resize(msg.cols, msg.rows); } catch {}
    }
  });

  ws.on('close', () => {
    console.log('[terminal] PTY client disconnected');
    try { term.kill(); } catch {}
  });
}

// --- Path B: line-based real shell via child_process.spawn ---
// Each command is spawned via `sh -c "..."`. Supports cd, export,
// history, Ctrl+C to kill the running child, real stdout/stderr streaming.
// Does NOT support interactive TUIs (vim, top) -- those need a real PTY.
function handleSpawnTerminal(ws) {
  console.log('[spawn-term] client connected');
  const isWin = process.platform === 'win32';
  const userHome = process.env.HOME || os.homedir();
  let cwd = userHome;
  let env = { ...process.env, TERM: 'xterm-256color' };
  let child = null;
  let buffer = '';
  let history = [];
  let histIdx = -1;
  let savedBuffer = '';

  const out = (data) => { try { ws.send(JSON.stringify({ type: 'output', data })); } catch {} };
  const writePrompt = () => {
    const shortCwd = cwd.replace(userHome, '~');
    out(`\r\n\x1b[32m${os.userInfo().username}\x1b[0m:\x1b[34m${shortCwd}\x1b[0m$ `);
  };

  out('\x1b[33m-- Antigravity shell (child_process mode) --\x1b[0m\r\n');
  out('\x1b[90mReal commands run: ls, git, npm, python, curl, etc.\x1b[0m\r\n');
  out('\x1b[90mInteractive TUIs (vim, top, nano) are NOT supported here.\x1b[0m\r\n');
  out('\x1b[90mFor full PTY: \x1b[36mnpm install node-pty\x1b[90m and restart.\x1b[0m\r\n');
  writePrompt();

  function clearLine() {
    if (buffer.length > 0) {
      out('\b'.repeat(buffer.length) + ' '.repeat(buffer.length) + '\b'.repeat(buffer.length));
    }
  }

  function runBuiltinOrShell(cmdLine) {
    const trimmed = cmdLine.trim();
    if (!trimmed) { writePrompt(); return; }

    // cd (must run in-process so cwd persists)
    const cdMatch = trimmed.match(/^cd(?:\s+(.+))?$/);
    if (cdMatch) {
      let target = (cdMatch[1] || '~').trim().replace(/^['"]|['"]$/g, '');
      if (target === '~' || target.startsWith('~/')) target = path.join(userHome, target.slice(1));
      if (target === '-') target = env.OLDPWD || cwd;
      const next = path.isAbsolute(target) ? target : path.resolve(cwd, target);
      try {
        const st = fs.statSync(next);
        if (!st.isDirectory()) { out(`\x1b[31mcd: not a directory: ${target}\x1b[0m`); writePrompt(); return; }
        env.OLDPWD = cwd;
        cwd = next;
        env.PWD = cwd;
      } catch (e) {
        out(`\x1b[31mcd: no such file or directory: ${target}\x1b[0m`);
      }
      writePrompt();
      return;
    }

    // export KEY=VAL
    const expMatch = trimmed.match(/^export\s+([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (expMatch) {
      env[expMatch[1]] = expMatch[2].replace(/^['"]|['"]$/g, '');
      writePrompt();
      return;
    }

    if (trimmed === 'pwd') { out(cwd); writePrompt(); return; }

    if (trimmed === 'clear' || trimmed === 'cls') {
      out('\x1b[2J\x1b[H');
      writePrompt();
      return;
    }

    if (trimmed === 'exit') {
      out('\x1b[90m(child_process shell -- nothing to exit)\x1b[0m');
      writePrompt();
      return;
    }

    // Spawn a real shell and run the command
    const shell = isWin ? 'cmd.exe' : '/bin/sh';
    const args = isWin ? ['/c', trimmed] : ['-c', trimmed];
    try {
      child = spawn(shell, args, { cwd, env, windowsHide: true });
    } catch (e) {
      out(`\x1b[31m${e.message}\x1b[0m`);
      writePrompt();
      return;
    }

    child.stdout.on('data', (d) => out(d.toString('utf8').replace(/\n/g, '\r\n')));
    child.stderr.on('data', (d) => out('\x1b[31m' + d.toString('utf8').replace(/\n/g, '\r\n') + '\x1b[0m'));
    child.on('error', (err) => { out(`\x1b[31m${err.message}\x1b[0m`); });
    child.on('close', (code) => {
      child = null;
      if (code !== 0 && code !== null) out(`\x1b[90m[exit ${code}]\x1b[0m`);
      writePrompt();
    });
  }

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.type !== 'input') return;
    const data = msg.data;

    // Forward stdin to running child
    if (child) {
      if (data === '\x03') {
        try { child.kill('SIGINT'); } catch {}
        return;
      }
      try { child.stdin.write(data); } catch {}
      if (data.charCodeAt(0) >= 32 || data === '\r' || data === '\n') {
        out(data === '\r' ? '\r\n' : data);
      }
      return;
    }

    if (data === '\r') {
      out('\r\n');
      const cmd = buffer;
      const trimmed = cmd.trim();
      if (trimmed) { history.unshift(trimmed); if (history.length > 200) history.pop(); }
      histIdx = -1;
      buffer = '';
      runBuiltinOrShell(cmd);
      return;
    }

    if (data === '\x7f' || data === '\b') {
      if (buffer.length > 0) {
        buffer = buffer.slice(0, -1);
        out('\b \b');
      }
      return;
    }

    if (data === '\x03') { // Ctrl+C
      out('^C');
      buffer = '';
      histIdx = -1;
      writePrompt();
      return;
    }

    if (data === '\x0c') { // Ctrl+L
      out('\x1b[2J\x1b[H');
      writePrompt();
      out(buffer);
      return;
    }

    if (data === '\x1b[A') { // up
      if (history.length === 0) return;
      if (histIdx === -1) savedBuffer = buffer;
      if (histIdx < history.length - 1) {
        histIdx++;
        clearLine();
        buffer = history[histIdx];
        out(buffer);
      }
      return;
    }

    if (data === '\x1b[B') { // down
      if (histIdx <= 0) {
        if (histIdx === 0) {
          histIdx = -1;
          clearLine();
          buffer = savedBuffer || '';
          out(buffer);
        }
        return;
      }
      histIdx--;
      clearLine();
      buffer = history[histIdx];
      out(buffer);
      return;
    }

    // Printable + tab
    if (data.charCodeAt(0) >= 32 || data === '\t') {
      buffer += data;
      out(data);
    }
  });

  ws.on('close', () => {
    console.log('[spawn-term] client disconnected');
    if (child) { try { child.kill(); } catch {} }
  });
}

server.listen(PORT, () => {
  console.log(`\nAntigravity server running`);
  console.log(`  Open:          \x1b[36mhttp://localhost:${PORT}\x1b[0m`);
  console.log(`  Ollama proxy:  /api/ollama  ->  ${OLLAMA_BASE}`);
  console.log(`  Web tools:     /api/fetch?url=...   /api/search?q=...`);
  console.log(`  Terminal:      ${pty ? 'node-pty (full PTY)' : 'child_process fallback (line-based)'}\n`);
});
