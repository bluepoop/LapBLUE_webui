// terminal.js
const pty = require('node-pty');
const fs = require('fs');
const path = require('path');
const os = require('os');
const multer = require('multer');

const upload = multer({ dest: path.join(os.tmpdir(), 'webui-uploads') });

const WORKSPACES_FILE = path.join(__dirname, 'workspaces.json');
const WORKSPACES_DIR = path.join(__dirname, 'workspaces');

if (!fs.existsSync(WORKSPACES_DIR)) {
  fs.mkdirSync(WORKSPACES_DIR, { recursive: true });
}

// ── Helpers ──
function loadWorkspaces() {
  try { return JSON.parse(fs.readFileSync(WORKSPACES_FILE, 'utf-8')); }
  catch { return {}; }
}

function saveWorkspaces(data) {
  fs.writeFileSync(WORKSPACES_FILE, JSON.stringify(data, null, 2));
}

function genId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

// Fix multer/busboy latin1 → utf-8 encoding for non-ASCII filenames
function fixFilename(name) {
  if (!name) return name;
  try {
    // If the string contains only ASCII, no fix needed
    if (/^[\x00-\x7f]*$/.test(name)) return name;
    return Buffer.from(name, 'latin1').toString('utf-8');
  } catch { return name; }
}

function authCheck(sessions) {
  return (req, res, next) => {
    const token = req.headers.authorization?.replace('Bearer ', '') || req.query.token;
    if (token && sessions[token]) return next();
    res.status(401).json({ error: '未登录' });
  };
}

function resolvePath(workspaceId, relPath) {
  const ws = loadWorkspaces();
  const workspace = ws[workspaceId];
  if (!workspace) return null;
  const base = path.resolve(__dirname, workspace.dir);
  const target = path.resolve(base, relPath || '.');
  if (!target.startsWith(base)) return null;
  return { base, target, workspace };
}

// ── Workspace CRUD ──
function setupWorkspaceRoutes(app, auth) {
  app.get('/api/workspaces', auth, (req, res) => {
    res.json(loadWorkspaces());
  });

  app.post('/api/workspaces', auth, (req, res) => {
    const { name } = req.body;
    if (!name || !/^[a-zA-Z0-9._-]+$/.test(name)) {
      return res.status(400).json({ error: '无效的工作区名称，仅支持字母数字、点、横杠、下划线' });
    }
    const ws = loadWorkspaces();
    if (Object.values(ws).some(w => w.name === name)) {
      return res.status(409).json({ error: '工作区名称已存在' });
    }
    const id = genId();
    const dir = path.join('workspaces', name);
    const absDir = path.join(__dirname, dir);
    if (!fs.existsSync(absDir)) fs.mkdirSync(absDir, { recursive: true });
    ws[id] = { id, name, dir, created: Date.now() };
    saveWorkspaces(ws);
    res.json(ws[id]);
  });

  app.delete('/api/workspaces/:id', auth, (req, res) => {
    const ws = loadWorkspaces();
    if (!ws[req.params.id]) return res.status(404).json({ error: '工作区不存在' });
    const absDir = path.resolve(__dirname, ws[req.params.id].dir);
    fs.rmSync(absDir, { recursive: true, force: true });
    delete ws[req.params.id];
    saveWorkspaces(ws);
    res.json({ ok: true });
  });
}

// ── File API ──
function setupFileRoutes(app, auth) {
  function walkDir(dirPath, basePath, results) {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    // Sort: directories first, then files, alphabetical within each group
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const entry of entries) {
      const entryPath = basePath ? basePath + '/' + entry.name : entry.name;
      const fullPath = path.join(dirPath, entry.name);
      results.push({
        name: entry.name,
        isDir: entry.isDirectory(),
        path: entryPath,
        size: entry.isFile() ? fs.statSync(fullPath).size : 0
      });
      if (entry.isDirectory()) {
        walkDir(fullPath, entryPath, results);
      }
    }
  }

  app.get('/api/workspaces/:id/files', auth, (req, res) => {
    const r = resolvePath(req.params.id, req.query.path || '');
    if (!r) return res.status(404).json({ error: '工作区不存在或路径非法' });
    const recursive = req.query.recursive === 'true';
    if (recursive) {
      const results = [];
      walkDir(r.target, '', results);
      return res.json({ path: '', files: results });
    }
    fs.readdir(r.target, { withFileTypes: true }, (err, entries) => {
      if (err) return res.status(500).json({ error: err.message });
      const files = entries.map(e => ({
        name: e.name,
        isDir: e.isDirectory(),
        size: e.isFile() ? fs.statSync(path.join(r.target, e.name)).size : 0
      }));
      res.json({ path: req.query.path || '', files });
    });
  });

  app.post('/api/workspaces/:id/upload', auth, upload.array('files'), (req, res) => {
    const r = resolvePath(req.params.id, req.query.path || '');
    if (!r) return res.status(404).json({ error: '工作区不存在或路径非法' });
    const moved = [];
    for (const file of (req.files || [])) {
      const originalName = fixFilename(file.originalname);
      const dest = path.join(r.target, originalName);
      fs.copyFileSync(file.path, dest);
      fs.unlinkSync(file.path);
      moved.push(originalName);
    }
    res.json({ ok: true, files: moved });
  });

  app.get('/api/workspaces/:id/download', auth, (req, res) => {
    const r = resolvePath(req.params.id, req.query.path || '');
    if (!r) return res.status(404).json({ error: '工作区不存在或路径非法' });
    try {
      const stat = fs.statSync(r.target);
      if (stat.isDirectory()) return res.status(400).json({ error: '不能下载目录' });
      res.download(r.target);
    } catch { res.status(404).json({ error: '文件不存在' }); }
  });

  app.delete('/api/workspaces/:id/files', auth, (req, res) => {
    const r = resolvePath(req.params.id, req.query.path || '');
    if (!r) return res.status(404).json({ error: '工作区不存在或路径非法' });
    fs.rm(r.target, { recursive: true, force: true }, (err) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ ok: true });
    });
  });
}

// ── WebSocket Terminal ──
function setupWebSocket(wss, sessions) {
  wss.on('connection', (ws, req) => {
    const params = new URL(req.url, 'http://localhost').searchParams;
    const token = params.get('token');
    const workspaceId = params.get('workspaceId');

    if (!token || !sessions[token]) {
      ws.close(4001, 'Unauthorized');
      return;
    }

    const workspaces = loadWorkspaces();
    const workspace = workspaces[workspaceId];
    if (!workspace) {
      ws.close(4002, 'Workspace not found');
      return;
    }

    const cwd = path.resolve(__dirname, workspace.dir);
    const shell = fs.existsSync('/usr/bin/fish') ? '/usr/bin/fish' : (process.env.SHELL || '/bin/bash');

    const ptyProcess = pty.spawn(shell, [], {
      name: 'xterm-256color',
      cols: 80,
      rows: 24,
      cwd: cwd,
      env: { ...process.env, COLORTERM: 'truecolor' }
    });

    ptyProcess.onData((data) => {
      if (ws.readyState === 1) ws.send(data);
    });

    ws.on('message', (msg) => {
      try {
        const data = JSON.parse(msg);
        if (data.type === 'input') ptyProcess.write(data.data);
        else if (data.type === 'resize') {
          try { ptyProcess.resize(data.cols, data.rows); } catch {}
        }
      } catch {}
    });

    const cleanup = () => { try { ptyProcess.kill(); } catch {} };
    ws.on('close', cleanup);
    ptyProcess.onExit(cleanup);
  });
}

// ── Main setup ──
function setup(app, wss, sessions) {
  const auth = authCheck(sessions);
  setupWorkspaceRoutes(app, auth);
  setupFileRoutes(app, auth);
  setupWebSocket(wss, sessions);
}

module.exports = { setup };
