const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT || 3000);
const PY_BACKEND_HOST = '127.0.0.1';
const PY_BACKEND_PORT = Number(process.env.BIOTAILR_PDF_PORT || 8001);

// Simple .env parser without external dependencies
function loadEnv() {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    const content = fs.readFileSync(envPath, 'utf8');
    content.split('\n').forEach(line => {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith('#') && trimmed.includes('=')) {
        const [key, ...rest] = trimmed.split('=');
        const val = rest.join('=').trim().replace(/^['"]|['"]$/g, '');
        process.env[key.trim()] = val;
      }
    });
  }
}

loadEnv();

let pythonProc = null;

function checkPythonBackendAlive() {
  return new Promise((resolve) => {
    const req = http.get(
      { host: PY_BACKEND_HOST, port: PY_BACKEND_PORT, path: '/api/pdf/health', timeout: 1200 },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      }
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function ensurePythonBackendStarted() {
  const alive = await checkPythonBackendAlive();
  if (alive) {
    console.log(`[BioTailr] Python PDF Reconstruction backend already running on ${PY_BACKEND_HOST}:${PY_BACKEND_PORT}`);
    return;
  }

  const pyCmd = process.env.BIOTAILR_PYTHON || 'python';
  try {
    pythonProc = spawn(
      pyCmd,
      ['-m', 'uvicorn', 'backend.main:app', '--host', PY_BACKEND_HOST, '--port', String(PY_BACKEND_PORT)],
      {
        cwd: __dirname,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      }
    );

    pythonProc.stdout.on('data', (chunk) => {
      const msg = chunk.toString().trim();
      if (msg) console.log(`[PDF-Engine] ${msg}`);
    });
    pythonProc.stderr.on('data', (chunk) => {
      const msg = chunk.toString().trim();
      if (msg) console.log(`[PDF-Engine] ${msg}`);
    });
    pythonProc.on('exit', (code) => {
      if (code !== null && code !== 0) {
        console.warn(`[PDF-Engine] exited with code ${code}`);
      }
      pythonProc = null;
    });
  } catch (err) {
    console.warn('[PDF-Engine] Could not auto-start Python FastAPI backend:', err.message);
  }
}

function proxyToPythonBackend(req, res) {
  const options = {
    hostname: PY_BACKEND_HOST,
    port: PY_BACKEND_PORT,
    path: req.url,
    method: req.method,
    headers: {
      ...req.headers,
      host: `${PY_BACKEND_HOST}:${PY_BACKEND_PORT}`
    }
  };

  const proxyReq = http.request(options, (proxyRes) => {
    res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
    proxyRes.pipe(res, { end: true });
  });

  proxyReq.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
    }
    res.end(JSON.stringify({
      error: 'PDF Reconstruction backend unavailable',
      detail: err.message
    }));
  });

  req.pipe(proxyReq, { end: true });
}

const MIME_TYPES = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.zip': 'application/zip',
  '.pdf': 'application/pdf'
};

const server = http.createServer((req, res) => {
  let reqPath = decodeURIComponent(req.url.split('?')[0]);

  // Proxy Native PDF Reconstruction / OCR / Export / Validation APIs to FastAPI
  if (reqPath.startsWith('/api/pdf/')) {
    proxyToPythonBackend(req, res);
    return;
  }

  // API endpoint to serve keys loaded from .env
  if (reqPath === '/api/keys') {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store'
    });
    res.end(JSON.stringify({
      geminiKey: process.env.GEMINI_API_KEY || '',
      groqKey: process.env.GROQ_API_KEY || ''
    }));
    return;
  }

  if (reqPath === '/') reqPath = '/index.html';

  let filePath;
  if (reqPath.startsWith('/ext/')) {
    filePath = path.join(__dirname, '..', 'BioTailr-AI-Extension', reqPath.replace('/ext/', ''));
  } else {
    filePath = path.join(__dirname, reqPath);
  }
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
    } else {
      const headers = { 'Content-Type': contentType };
      if (ext === '.html' || ext === '.js' || ext === '.css') {
        headers['Cache-Control'] = 'no-store';
      }
      res.writeHead(200, headers);
      res.end(data);
    }
  });
});

server.listen(PORT, () => {
  console.log(`BioTailr server running at http://localhost:${PORT}`);
  ensurePythonBackendStarted();
});

function cleanupChild() {
  if (pythonProc && !pythonProc.killed) {
    try { pythonProc.kill(); } catch (e) {}
  }
}
process.on('SIGINT', () => { cleanupChild(); process.exit(0); });
process.on('SIGTERM', () => { cleanupChild(); process.exit(0); });
