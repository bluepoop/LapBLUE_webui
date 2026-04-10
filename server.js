process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
const express = require('express');
const https = require('https');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const WebSocket = require('ws');
const { setup: setupTerminal } = require('./terminal');

const app = express();
const DEFAULT_PORT = 3000;

// Config: read from config.json first, then fall back to env vars
// config.json format: { "apiKey": "sk-...", "baseUrl": "https://api.mczbc.cn", "port": 3000 }
let _cfg = {};
try { _cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf-8')); } catch {}

const GEMINI_BASE = ((_cfg.baseUrl || process.env.GOOGLE_GEMINI_BASE_URL || 'https://api.mczbc.cn')).replace(/\/$/, '');
const DEFAULT_API_URL = `${GEMINI_BASE}/v1/chat/completions`;
const SERVER_API_KEY = _cfg.apiKey || process.env.GEMINI_API_KEY || '';
const CONFIG_PORT = _cfg.port || undefined;

let API_URL = DEFAULT_API_URL;

app.use(express.json({ limit: '100mb' }));

// ── Auth ──
const USERS_PATH = path.join(__dirname, 'users.json');
const SESSIONS = {}; // token -> username

function loadUsers() {
  try { return JSON.parse(fs.readFileSync(USERS_PATH, 'utf-8')); }
  catch { return {}; }
}

function authMiddleware(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '') || req.query.token;
  if (token && SESSIONS[token]) {
    req.user = SESSIONS[token];
    return next();
  }
  res.status(401).json({ error: '未登录' });
}

app.post('/api/login', (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).json({ error: '请填写用户名和密码' });

  const users = loadUsers();
  if (users[username] !== password) {
    return res.status(401).json({ error: '用户名或密码错误' });
  }

  const token = crypto.randomBytes(32).toString('hex');
  SESSIONS[token] = username;
  res.json({ token, username });
});

app.post('/api/logout', (req, res) => {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (token) delete SESSIONS[token];
  res.json({ ok: true });
});

// ── Routes ──
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});
app.get('/chat', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'main.html'));
});

app.use(express.static(path.join(__dirname, 'public'), { index: false }));

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'web_browse',
      description: 'Fetch and read the content of a web page. Use this when you need to look up information from a URL.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'The URL to fetch and read' }
        },
        required: ['url']
      }
    }
  }
];

function fetchPage(urlStr) {
  const { execSync } = require('child_process');
  try {
    const raw = execSync(`curl -skL --max-time 15 -A "Mozilla/5.0" "${urlStr}"`, {
      encoding: 'utf-8',
      timeout: 30000,
      maxBuffer: 10 * 1024 * 1024
    });
    const text = raw
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&#\d+;/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .substring(0, 15000);
    return text || 'No text content found.';
  } catch (err) {
    throw new Error('Fetch failed: ' + (err.message || 'unknown error'));
  }
}


function makeStreamRequest(body, apiKey) {
  return new Promise((resolve, reject) => {
    const url = new URL(API_URL);
    const payload = JSON.stringify(body);
    const isHttps = url.protocol === 'https:';
    const mod = isHttps ? https : http;
    const req = mod.request({
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname,
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    }, resolve);
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function processStream(apiRes, clientRes) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let fullContent = '';
    let reasoning = '';
    let toolCallMap = {};
    let stopped = false;

    apiRes.on('data', (chunk) => {
      if (stopped) return;
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop();

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const raw = line.slice(6).trim();
        if (raw === '[DONE]') { stopped = true; continue; }
        try {
          const parsed = JSON.parse(raw);
          const delta = parsed.choices?.[0]?.delta;
          if (!delta) continue;

          if (delta.content) {
            fullContent += delta.content;
            clientRes.write(`data: ${JSON.stringify({ type: 'content', content: delta.content })}\n\n`);
          }
          if (delta.reasoning_content) {
            reasoning += delta.reasoning_content;
            clientRes.write(`data: ${JSON.stringify({ type: 'reasoning', content: delta.reasoning_content })}\n\n`);
          }
          if (delta.tool_calls) {
            for (const tc of delta.tool_calls) {
              const idx = tc.index ?? 0;
              if (!toolCallMap[idx]) {
                toolCallMap[idx] = { id: '', type: 'function', function: { name: '', arguments: '' } };
              }
              if (tc.id) toolCallMap[idx].id = tc.id;
              if (tc.function?.name) toolCallMap[idx].function.name += tc.function.name;
              if (tc.function?.arguments) toolCallMap[idx].function.arguments += tc.function.arguments;
            }
          }
        } catch {}
      }
    });

    apiRes.on('end', () => {
      resolve({
        content: fullContent,
        reasoning,
        toolCalls: Object.values(toolCallMap)
      });
    });
    apiRes.on('error', reject);
  });
}

// Expose whether server has a pre-configured API key (so frontend can show status)
app.get('/api/config', authMiddleware, (req, res) => {
  res.json({ serverKeyConfigured: !!SERVER_API_KEY });
});

app.post('/api/chat', authMiddleware, async (req, res) => {
  const { messages: inputMessages, model = 'gemini-3.1-pro-preview', thinkHarder = false, apiKey: clientKey } = req.body;
  // Use server-side key first, fall back to client-provided key
  const apiKey = SERVER_API_KEY || clientKey;
  if (!apiKey) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.write(`data: ${JSON.stringify({ type: 'error', message: '未设置 API Key，请在设置页面配置或由服务端提供' })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  function sse(data) {
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  }

  try {
    let messages = [...inputMessages];

    if (thinkHarder) {
      messages = [
        { role: 'system', content: 'Think step by step with great detail. Show your thorough reasoning process before the final answer.' },
        ...messages
      ];
    }

    let maxIter = 5;
    let browseCount = 0;
    const MAX_BROWSE = 3;

    while (maxIter-- > 0) {
      const body = { model, messages, stream: true };
      if (browseCount < MAX_BROWSE) body.tools = TOOLS;
      const apiRes = await makeStreamRequest(body, apiKey);
      const result = await processStream(apiRes, res);

      if (result.toolCalls.length === 0) break;

      messages.push({
        role: 'assistant',
        content: result.content || null,
        tool_calls: result.toolCalls
      });

      for (const tc of result.toolCalls) {
        sse({ type: 'tool_call', name: tc.function.name, args: tc.function.arguments });

        let args;
        try { args = JSON.parse(tc.function.arguments); } catch { args = {}; }

        let toolResult;
        try {
          if (tc.function.name === 'web_browse') {
            browseCount++;
            toolResult = await fetchPage(args.url);
          } else {
            toolResult = `Unknown tool: ${tc.function.name}`;
          }
        } catch (err) {
          toolResult = `Error: ${err.message}`;
        }

        sse({ type: 'tool_result', name: tc.function.name, result: toolResult.substring(0, 1000) });
        messages.push({ role: 'tool', content: toolResult, tool_call_id: tc.id });
      }
    }

    res.write('data: [DONE]\n\n');
    res.end();
  } catch (err) {
    sse({ type: 'error', message: err.message });
    res.write('data: [DONE]\n\n');
    res.end();
  }
});

function setupServer(options = {}) {
  if (options.apiUrl) API_URL = options.apiUrl;
  const port = options.port || CONFIG_PORT || DEFAULT_PORT;
  const server = http.createServer(app);
  const wss = new WebSocket.Server({ server, path: '/ws/terminal' });
  setupTerminal(app, wss, SESSIONS);
  server.listen(port, '0.0.0.0', () => {
    console.log(`LapBLUE: http://0.0.0.0:${port}`);
  });
  return { server };
}

module.exports = { setupServer };

// Auto-start when run directly (not when required by tests)
if (require.main === module) {
  setupServer();
}
