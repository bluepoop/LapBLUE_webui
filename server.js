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

// ── User roles ──
// 权限级别: 4=bluepoop, 3=laplace, 2=admin, 1=user
const ROLES_PATH = path.join(__dirname, 'roles.json');

const ROLE_DEFS = {
  'bluepoop': { level: 4, label: 'bluepoop' },
  'laplace':  { level: 3, label: 'laplace' },
  'admin':    { level: 2, label: '管理员' },
  'user':     { level: 1, label: '用户' },
};

function loadRoles() {
  try { return JSON.parse(fs.readFileSync(ROLES_PATH, 'utf-8')); }
  catch { return {}; }
}
function saveRoles(roles) {
  fs.writeFileSync(ROLES_PATH, JSON.stringify(roles, null, 2));
}

function getUserRole(username) {
  const roles = loadRoles();
  const roleKey = roles[username] || 'user';
  const def = ROLE_DEFS[roleKey] || ROLE_DEFS['user'];
  return { role: roleKey, level: def.level, label: def.label };
}

// 权限中间件工厂：要求 level >= minLevel
function requireLevel(minLevel) {
  return function(req, res, next) {
    const info = getUserRole(req.user);
    if (info.level >= minLevel) return next();
    res.status(403).json({ error: '权限不足' });
  };
}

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
app.get('/vps', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'vps.html'));
});
app.get('/globe.json', (req, res) => {
  res.sendFile(path.join(__dirname, 'globe.json'));
});

app.use(express.static(path.join(__dirname, 'public'), { index: false }));

// ── /api/me — 返回当前用户的权限信息 ──
app.get('/api/me', authMiddleware, (req, res) => {
  const roleInfo = getUserRole(req.user);
  res.json({ username: req.user, ...roleInfo });
});

// ── /api/me/password — 修改自己的密码 ──
app.patch('/api/me/password', authMiddleware, (req, res) => {
  const { oldPassword, newPassword } = req.body;
  if (!oldPassword || !newPassword) return res.status(400).json({ error: '请填写当前密码和新密码' });
  if (newPassword.length < 4) return res.status(400).json({ error: '新密码至少4位' });
  const users = loadUsers();
  if (users[req.user] !== oldPassword) return res.status(401).json({ error: '当前密码不正确' });
  users[req.user] = newPassword;
  fs.writeFileSync(USERS_PATH, JSON.stringify(users, null, 2));
  res.json({ ok: true });
});

// ── /api/me/username — 修改自己的用户名 ──
app.patch('/api/me/username', authMiddleware, (req, res) => {
  const { newUsername, password } = req.body;
  if (!newUsername || !password) return res.status(400).json({ error: '请填写新用户名和当前密码' });
  if (!/^[a-zA-Z0-9_-]{2,32}$/.test(newUsername)) return res.status(400).json({ error: '用户名只能含字母/数字/下划线/横线，2-32位' });
  const users = loadUsers();
  if (users[req.user] !== password) return res.status(401).json({ error: '密码不正确' });
  if (users[newUsername] !== undefined) return res.status(409).json({ error: '该用户名已被占用' });
  // 迁移 users.json
  const oldPwd = users[req.user];
  delete users[req.user];
  users[newUsername] = oldPwd;
  fs.writeFileSync(USERS_PATH, JSON.stringify(users, null, 2));
  // 迁移 roles.json
  const roles = loadRoles();
  if (roles[req.user]) {
    roles[newUsername] = roles[req.user];
    delete roles[req.user];
    saveRoles(roles);
  }
  // 换发新 token，撤销旧 token
  const oldToken = req.headers.authorization?.replace('Bearer ', '');
  if (oldToken) delete SESSIONS[oldToken];
  const newToken = crypto.randomBytes(32).toString('hex');
  SESSIONS[newToken] = newUsername;
  res.json({ ok: true, token: newToken, username: newUsername });
});

// ── /api/users — 用户管理（需 level >= 2）──

// 列出所有用户（只返回 level < 当前用户 level 的，以及自己）
app.get('/api/users', authMiddleware, requireLevel(2), (req, res) => {
  const myInfo = getUserRole(req.user);
  const users = loadUsers();
  const roles = loadRoles();
  const list = Object.keys(users).map(u => {
    const roleKey = roles[u] || 'user';
    const def = ROLE_DEFS[roleKey] || ROLE_DEFS['user'];
    return { username: u, role: roleKey, level: def.level, label: def.label };
  });
  // 只返回 level < 自己的（自己也包含，但标记 isSelf）
  const filtered = list
    .filter(u => u.level < myInfo.level || u.username === req.user)
    .map(u => ({ ...u, isSelf: u.username === req.user }))
    .sort((a, b) => b.level - a.level || a.username.localeCompare(b.username));
  res.json({ users: filtered, myLevel: myInfo.level, roleDefs: ROLE_DEFS });
});

// 创建用户
app.post('/api/users', authMiddleware, requireLevel(2), (req, res) => {
  const myInfo = getUserRole(req.user);
  const { username: newUser, password, role = 'user' } = req.body;
  if (!newUser || !password) return res.status(400).json({ error: '用户名和密码不能为空' });
  if (!/^[a-zA-Z0-9_-]{2,32}$/.test(newUser)) return res.status(400).json({ error: '用户名只能含字母/数字/下划线/横线，2-32位' });

  const targetDef = ROLE_DEFS[role] || ROLE_DEFS['user'];
  if (targetDef.level >= myInfo.level) return res.status(403).json({ error: '只能创建低于自身权限的用户' });

  const users = loadUsers();
  if (users[newUser] !== undefined) return res.status(409).json({ error: '用户名已存在' });

  users[newUser] = password;
  fs.writeFileSync(USERS_PATH, JSON.stringify(users, null, 2));

  const roles = loadRoles();
  if (role !== 'user') { roles[newUser] = role; saveRoles(roles); }

  res.json({ ok: true, username: newUser, role, level: targetDef.level, label: targetDef.label });
});

// 修改用户角色
app.patch('/api/users/:username/role', authMiddleware, requireLevel(2), (req, res) => {
  const myInfo = getUserRole(req.user);
  const target = req.params.username;
  const { role } = req.body;

  if (target === req.user) return res.status(403).json({ error: '不能修改自己的权限' });

  const targetInfo = getUserRole(target);
  if (targetInfo.level >= myInfo.level) return res.status(403).json({ error: '只能管理低于自身权限的用户' });

  const newDef = ROLE_DEFS[role];
  if (!newDef) return res.status(400).json({ error: '未知角色' });
  if (newDef.level >= myInfo.level) return res.status(403).json({ error: '只能赋予低于自身权限的角色' });

  const users = loadUsers();
  if (users[target] === undefined) return res.status(404).json({ error: '用户不存在' });

  const roles = loadRoles();
  if (role === 'user') { delete roles[target]; }
  else { roles[target] = role; }
  saveRoles(roles);

  res.json({ ok: true, username: target, role, level: newDef.level, label: newDef.label });
});

// 重置用户密码
app.patch('/api/users/:username/password', authMiddleware, requireLevel(2), (req, res) => {
  const myInfo = getUserRole(req.user);
  const target = req.params.username;
  const { password } = req.body;
  if (!password || password.length < 4) return res.status(400).json({ error: '密码至少4位' });

  if (target === req.user) return res.status(403).json({ error: '请通过设置修改自己的密码' });

  const targetInfo = getUserRole(target);
  if (targetInfo.level >= myInfo.level) return res.status(403).json({ error: '只能管理低于自身权限的用户' });

  const users = loadUsers();
  if (users[target] === undefined) return res.status(404).json({ error: '用户不存在' });

  users[target] = password;
  fs.writeFileSync(USERS_PATH, JSON.stringify(users, null, 2));
  res.json({ ok: true });
});

// 删除用户
app.delete('/api/users/:username', authMiddleware, requireLevel(2), (req, res) => {
  const myInfo = getUserRole(req.user);
  const target = req.params.username;

  if (target === req.user) return res.status(403).json({ error: '不能删除自己' });

  const targetInfo = getUserRole(target);
  if (targetInfo.level >= myInfo.level) return res.status(403).json({ error: '只能删除低于自身权限的用户' });

  const users = loadUsers();
  if (users[target] === undefined) return res.status(404).json({ error: '用户不存在' });

  delete users[target];
  fs.writeFileSync(USERS_PATH, JSON.stringify(users, null, 2));

  const roles = loadRoles();
  delete roles[target];
  saveRoles(roles);

  // 踢掉该用户的所有 session
  for (const tok of Object.keys(SESSIONS)) {
    if (SESSIONS[tok] === target) delete SESSIONS[tok];
  }

  res.json({ ok: true });
});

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

// ── 图片 base64 消息格式转换 ──
// 将前端发来的 OpenAI 格式 (image_url with data: URI) 转成 OpenAI inline 格式
// 这样兼容性更好，大部分支持视觉的模型都能识别
function convertMessagesForVision(messages) {
  return messages.map(msg => {
    if (msg.role !== 'user') return msg;
    if (!Array.isArray(msg.content)) return msg;

    // 检查是否有图片内容
    const hasImage = msg.content.some(c => c.type === 'image_url');
    if (!hasImage) return msg;

    // 转换：把 data URI 格式转成 url 对象保留（多数 OpenAI 兼容 API 支持 data: URI）
    // 同时确保格式正确
    const newContent = msg.content.map(c => {
      if (c.type === 'image_url' && c.image_url?.url?.startsWith('data:')) {
        const dataUrl = c.image_url.url;
        const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
        if (match) {
          // 返回标准 OpenAI image_url 格式，包含 detail 字段提升识别精度
          return {
            type: 'image_url',
            image_url: {
              url: dataUrl,
              detail: 'high'
            }
          };
        }
      }
      return c;
    });

    return { ...msg, content: newContent };
  });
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
    // 转换图片格式（确保 Pro/Flash 模型也能处理图片）
    let messages = convertMessagesForVision([...inputMessages]);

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
