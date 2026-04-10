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
const DEFAULT_API_URL = 'https://open.bigmodel.cn/api/paas/v4/chat/completions';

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
  },
  {
    type: 'function',
    function: {
      name: 'analyze_image',
      description: 'Analyze an image uploaded by the user. Call this tool when the user has uploaded an image and you need to understand its content. Returns a detailed description of the image.',
      parameters: {
        type: 'object',
        properties: {}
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

/**
 * Extract images from messages, replacing image_url content with text prompts.
 * Returns { messages, images } where images is an array of base64 data URLs.
 */
function extractImages(messages) {
  const images = [];
  const processed = messages.map(msg => {
    if (msg.role === 'user' && Array.isArray(msg.content)) {
      let textParts = [];
      let hasImage = false;
      for (const part of msg.content) {
        if (part.type === 'image_url' && part.image_url?.url) {
          images.push(part.image_url.url);
          hasImage = true;
        } else if (part.type === 'text') {
          textParts.push(part.text);
        }
      }
      if (hasImage) {
        const text = textParts.join('\n') || '请分析这张图片';
        return { ...msg, content: text + '\n\n[用户上传了图片，请使用 analyze_image 工具来查看图片内容]' };
      }
    }
    return msg;
  });
  return { messages: processed, images };
}

/**
 * Analyze images by calling the GLM vision API.
 */
function analyzeImages(images, apiKey) {
  return new Promise((resolve, reject) => {
    if (!images || images.length === 0) {
      resolve('没有找到图片。');
      return;
    }
    const content = [
      { type: 'text', text: '请详细描述这张图片的内容。' }
    ];
    for (const img of images) {
      content.push({ type: 'image_url', image_url: { url: img } });
    }
    const body = JSON.stringify({
      model: 'glm-4.6v',
      messages: [{ role: 'user', content }],
      stream: false
    });
    const url = new URL(API_URL);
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
        'Content-Length': Buffer.byteLength(body)
      }
    }, (apiRes) => {
      let data = '';
      apiRes.on('data', c => { data += c; });
      apiRes.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          const desc = parsed.choices?.[0]?.message?.content || '无法分析图片内容。';
          resolve(desc);
        } catch {
          resolve('图片分析失败：无法解析响应。');
        }
      });
    });
    req.on('error', () => resolve('图片分析请求失败。'));
    req.setTimeout(30000, () => { req.destroy(); resolve('图片分析超时。'); });
    req.write(body);
    req.end();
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

app.post('/api/chat', authMiddleware, async (req, res) => {
  const { messages: inputMessages, model = 'glm-4-flash', thinkHarder = false, apiKey } = req.body;
  if (!apiKey) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.write(`data: ${JSON.stringify({ type: 'error', message: '未设置 API Key，请点击设置按钮配置' })}\n\n`);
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

    // Extract images from messages for tool-based analysis
    const hasImages = messages.some(m =>
      m.role === 'user' && Array.isArray(m.content) &&
      m.content.some(c => c.type === 'image_url')
    );
    let storedImages = [];
    if (hasImages) {
      const extracted = extractImages(messages);
      messages = extracted.messages;
      storedImages = extracted.images;
    }

    if (thinkHarder) {
      messages = [
        { role: 'system', content: 'Think step by step with great detail. Show your thorough reasoning process before the final answer.' },
        ...messages
      ];
    }

    let maxIter = 5;
    let browseCount = 0;
    const MAX_BROWSE = 1;
    // Only include analyze_image when there are images
    const toolsForRequest = hasImages ? TOOLS : TOOLS.filter(t => t.function.name !== 'analyze_image');
    while (maxIter-- > 0) {
      const shouldIncludeTools = browseCount < MAX_BROWSE;
      const body = { model, messages, stream: true };
      if (shouldIncludeTools) body.tools = toolsForRequest;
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
          } else if (tc.function.name === 'analyze_image') {
            toolResult = await analyzeImages(storedImages, apiKey);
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
  const port = options.port || DEFAULT_PORT;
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
