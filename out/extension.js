"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.activate = activate;
exports.deactivate = deactivate;
const vscode = __importStar(require("vscode"));
const http = __importStar(require("http"));
const https = __importStar(require("https"));
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const child_process_1 = require("child_process");
const VIEW_ID = 'doxygenRemoteScanView';
const POLL_INTERVAL_MS = 30000;
const AUTO_DISCONNECT_MS = 20 * 60 * 1000; // 20 minutes
function activate(context) {
    const provider = new ScanViewProvider(context);
    context.subscriptions.push(vscode.window.registerWebviewViewProvider(VIEW_ID, provider));
}
function deactivate() { }
function apiRequest(method, url, body) {
    return new Promise((resolve, reject) => {
        let parsed;
        try {
            parsed = new URL(url);
        }
        catch {
            return reject(new Error(`Invalid URL: ${url}`));
        }
        const lib = parsed.protocol === 'https:' ? https : http;
        const headers = {};
        let bodyStr;
        if (body !== undefined) {
            bodyStr = JSON.stringify(body);
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = Buffer.byteLength(bodyStr).toString();
        }
        const req = lib.request({
            hostname: parsed.hostname,
            port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
            path: parsed.pathname + parsed.search,
            method, headers, timeout: 10000,
        }, (res) => {
            let raw = '';
            res.on('data', (chunk) => { raw += chunk.toString(); });
            res.on('end', () => {
                const ok = (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300;
                try {
                    resolve({ ok, status: res.statusCode || 0, data: JSON.parse(raw) });
                }
                catch {
                    resolve({ ok, status: res.statusCode || 0, data: raw });
                }
            });
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('Request timeout')); });
        if (bodyStr) {
            req.write(bodyStr);
        }
        req.end();
    });
}
function downloadToFile(url, destPath) {
    return new Promise((resolve, reject) => {
        let parsed;
        try {
            parsed = new URL(url);
        }
        catch {
            return reject(new Error(`Invalid URL: ${url}`));
        }
        const lib = parsed.protocol === 'https:' ? https : http;
        const req = lib.request({
            hostname: parsed.hostname,
            port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
            path: parsed.pathname + parsed.search,
            method: 'GET', timeout: 120000,
        }, (res) => {
            if ((res.statusCode || 0) < 200 || (res.statusCode || 0) >= 300) {
                reject(new Error(`HTTP ${res.statusCode}`));
                return;
            }
            const ws = fs.createWriteStream(destPath);
            res.pipe(ws);
            ws.on('finish', () => { ws.close(); resolve(); });
            ws.on('error', reject);
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('Download timeout')); });
        req.end();
    });
}
// ─── Webview View Provider ──────────────────────────────────────────────────
class ScanViewProvider {
    constructor(ctx) {
        this.ctx = ctx;
        this.connected = false;
        this.lastActivityTime = 0;
        this.submittedJobs = new Set();
        this.downloadedJobs = new Set();
        this.outputPaths = new Map();
    }
    resolveWebviewView(webviewView, _context, _token) {
        this.view = webviewView;
        webviewView.webview.options = { enableScripts: true, localResourceRoots: [] };
        webviewView.webview.html = this.getHtml();
        webviewView.webview.onDidReceiveMessage(async (msg) => {
            switch (msg.type) {
                case 'connect':
                    await this.connect();
                    break;
                case 'disconnect':
                    this.disconnect('manual');
                    break;
                case 'sendScan':
                    await this.handleSendScan(msg.sourcePath);
                    break;
            }
        });
        this.postConnectionState();
        webviewView.onDidDispose(() => { this.stopTimers(); });
    }
    get config() {
        const cfg = vscode.workspace.getConfiguration('doxygenRemoteScan');
        return {
            apiServerUrl: (cfg.get('apiServerUrl') || 'http://localhost:8000').replace(/\/+$/, ''),
            devServerHost: cfg.get('devServerHost') || '',
            devServerUser: cfg.get('devServerUser') || 'anhdt',
        };
    }
    post(msg) { this.view?.webview.postMessage(msg); }
    postConnectionState() {
        this.post({ type: 'connectionState', connected: this.connected, config: this.config });
    }
    // ── Connect / Disconnect ──────────────────────────────────────────────────
    async connect() {
        const { apiServerUrl, devServerHost } = this.config;
        this.post({ type: 'connecting' });
        try {
            const hostParam = devServerHost ? `?remote_host=${encodeURIComponent(devServerHost)}` : '';
            const res = await apiRequest('GET', `${apiServerUrl}/queue${hostParam}`);
            if (!res.ok) {
                vscode.window.showErrorMessage('Cannot connect: API returned an error.');
                this.post({ type: 'connectionState', connected: false, config: this.config });
                return;
            }
        }
        catch (err) {
            vscode.window.showErrorMessage(`Cannot connect to API server: ${err.message}`);
            this.post({ type: 'connectionState', connected: false, config: this.config });
            return;
        }
        this.connected = true;
        this.lastActivityTime = Date.now();
        this.postConnectionState();
        this.pollQueue();
        this.pollTimer = setInterval(() => this.pollQueue(), POLL_INTERVAL_MS);
        this.idleCheckTimer = setInterval(() => this.checkIdle(), 60000);
    }
    disconnect(reason) {
        this.connected = false;
        this.stopTimers();
        this.postConnectionState();
        if (reason === 'idle') {
            vscode.window.showInformationMessage('Doxygen Scan: Auto-disconnected (20 min idle).');
        }
    }
    stopTimers() {
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = undefined;
        }
        if (this.idleCheckTimer) {
            clearInterval(this.idleCheckTimer);
            this.idleCheckTimer = undefined;
        }
    }
    checkIdle() {
        if (this.connected && this.lastActivityTime > 0) {
            if (Date.now() - this.lastActivityTime > AUTO_DISCONNECT_MS) {
                this.disconnect('idle');
            }
        }
    }
    // ── Send scan request ─────────────────────────────────────────────────────
    async handleSendScan(sourcePath) {
        if (!this.connected) {
            return;
        }
        const { apiServerUrl, devServerHost, devServerUser } = this.config;
        if (!devServerHost) {
            vscode.window.showErrorMessage('Doxygen Scan: Please set "doxygenRemoteScan.devServerHost" in Settings.');
            return;
        }
        if (!sourcePath) {
            vscode.window.showErrorMessage('Doxygen Scan: Source code path is required.');
            return;
        }
        this.lastActivityTime = Date.now();
        this.post({ type: 'scanSending' });
        try {
            const res = await apiRequest('POST', `${apiServerUrl}/scan`, {
                remote_host: devServerHost,
                remote_user: devServerUser,
                remote_path: sourcePath,
            });
            if (res.ok) {
                const jobId = res.data.job_id;
                this.submittedJobs.add(jobId);
                vscode.window.showInformationMessage(`Scan submitted (${jobId})`);
                this.post({ type: 'scanSent' });
                await this.pollQueue();
            }
            else {
                vscode.window.showErrorMessage(`Scan failed: ${res.data?.error || `HTTP ${res.status}`}`);
                this.post({ type: 'scanSent' });
            }
        }
        catch (err) {
            vscode.window.showErrorMessage(`API error: ${err.message}`);
            this.post({ type: 'scanSent' });
        }
    }
    // ── Poll queue ────────────────────────────────────────────────────────────
    async pollQueue() {
        if (!this.connected) {
            return;
        }
        const { apiServerUrl, devServerHost } = this.config;
        const hostParam = devServerHost ? `?remote_host=${encodeURIComponent(devServerHost)}` : '';
        try {
            const res = await apiRequest('GET', `${apiServerUrl}/queue${hostParam}`);
            if (!res.ok) {
                this.post({ type: 'queueUpdate', apiError: true, jobs: [], config: this.config });
                return;
            }
            const jobs = res.data.jobs || [];
            for (const job of jobs) {
                if (job.status === 'finished' &&
                    this.submittedJobs.has(job.job_id) &&
                    !this.downloadedJobs.has(job.job_id)) {
                    this.downloadedJobs.add(job.job_id);
                    this.tryDownloadOutput(job.job_id, apiServerUrl);
                }
            }
            const enriched = jobs.map((j) => ({
                ...j,
                local_output_path: this.outputPaths.get(j.job_id) || null,
            }));
            this.post({
                type: 'queueUpdate',
                apiError: false,
                jobs: enriched,
                maxConcurrent: res.data.max_concurrent || 4,
                runningCount: res.data.running_count || 0,
                queuedCount: res.data.queued_count || 0,
                config: this.config,
            });
        }
        catch {
            this.post({ type: 'queueUpdate', apiError: true, jobs: [], config: this.config });
        }
    }
    // ── Download output ───────────────────────────────────────────────────────
    async tryDownloadOutput(jobId, apiServerUrl) {
        const baseDir = this.getOutputBaseDir();
        const outputDir = path.join(baseDir, `output_${jobId}`);
        try {
            fs.mkdirSync(baseDir, { recursive: true });
            const tarPath = path.join(baseDir, `_tmp_${jobId}.tar.gz`);
            await downloadToFile(`${apiServerUrl}/scan/${jobId}/output/download`, tarPath);
            await new Promise((resolve, reject) => {
                (0, child_process_1.exec)(`tar -xzf "${tarPath}" -C "${baseDir}"`, (err) => {
                    if (err) {
                        reject(err);
                    }
                    else {
                        resolve();
                    }
                });
            });
            try {
                fs.unlinkSync(tarPath);
            }
            catch { /* ignore */ }
            this.outputPaths.set(jobId, outputDir);
            vscode.window.showInformationMessage(`Scan output saved: ${outputDir}`);
            this.pollQueue();
            return;
        }
        catch { /* fall back */ }
        try {
            const res = await apiRequest('GET', `${apiServerUrl}/scan/${jobId}`);
            if (res.ok && res.data?.result?.output_txt) {
                fs.mkdirSync(baseDir, { recursive: true });
                const filePath = path.join(baseDir, `output_${jobId}.txt`);
                fs.writeFileSync(filePath, res.data.result.output_txt, 'utf8');
                this.outputPaths.set(jobId, filePath);
                vscode.window.showInformationMessage(`Scan output saved: ${filePath}`);
                this.pollQueue();
            }
        }
        catch { /* ignore */ }
    }
    getOutputBaseDir() {
        const folders = vscode.workspace.workspaceFolders;
        if (folders && folders.length) {
            return path.join(folders[0].uri.fsPath, '.doxygen-scan');
        }
        return path.join(process.env.HOME || process.env.USERPROFILE || '.', '.doxygen-scan');
    }
    // ── Webview HTML ──────────────────────────────────────────────────────────
    getHtml() {
        return /* html */ `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    padding: 12px;
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size);
    color: var(--vscode-foreground);
  }

  .section { margin-bottom: 16px; }
  .section-title {
    font-weight: 600; font-size: 11px; text-transform: uppercase;
    letter-spacing: 0.5px; opacity: 0.6; margin-bottom: 6px;
  }
  .config-line { font-size: 11px; opacity: 0.55; margin-bottom: 2px; word-break: break-all; }

  input[type="text"] {
    width: 100%; padding: 6px 8px;
    border: 1px solid var(--vscode-input-border);
    background: var(--vscode-input-background);
    color: var(--vscode-input-foreground); font-size: 12px;
  }

  button {
    width: 100%; padding: 8px 12px;
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
    border: none; cursor: pointer; font-size: 12px; margin-top: 6px;
  }
  button:hover { background: var(--vscode-button-hoverBackground); }
  button:disabled { opacity: 0.5; cursor: not-allowed; }

  .btn-disconnect {
    background: var(--vscode-button-secondaryBackground, #333);
    color: var(--vscode-button-secondaryForeground, #ccc);
  }
  .btn-disconnect:hover {
    background: var(--vscode-button-secondaryHoverBackground, #444);
  }

  .conn-status {
    display: flex; align-items: center; gap: 6px;
    font-size: 11px; margin-bottom: 8px;
  }
  .dot {
    width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0;
  }
  .dot-on  { background: #16825d; }
  .dot-off { background: #888; }

  .queue-error {
    color: var(--vscode-errorForeground, #f44); font-weight: 600;
    text-align: center; padding: 14px 8px;
    border: 1px dashed var(--vscode-errorForeground, #f44);
    border-radius: 4px; font-size: 13px;
  }

  .separator {
    border: none; border-top: 1px solid var(--vscode-editorWidget-border, #444);
    margin: 12px 0 8px; opacity: 0.4;
  }

  .job-card {
    border: 1px solid var(--vscode-editorWidget-border, #444);
    border-radius: 4px; padding: 8px; margin-bottom: 6px; font-size: 11px;
  }
  .job-header {
    display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px;
  }
  .badge {
    display: inline-block; padding: 1px 6px; border-radius: 3px;
    font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.3px;
  }
  .badge-queued  { background: #a68a00; color: #fff; }
  .badge-running { background: #0078d4; color: #fff; }
  .badge-finished { background: #16825d; color: #fff; }
  .badge-failed  { background: #c72e2e; color: #fff; }

  .job-id { opacity: 0.5; font-family: var(--vscode-editor-font-family); }
  .job-path { word-break: break-all; opacity: 0.75; margin-bottom: 2px; }
  .job-time { opacity: 0.45; font-size: 10px; }
  .job-queue-pos { opacity: 0.7; font-size: 10px; margin-top: 2px; }
  .job-output {
    margin-top: 4px; padding: 4px 6px;
    background: var(--vscode-textBlockQuote-background, #222);
    border-radius: 2px; word-break: break-all;
    font-family: var(--vscode-editor-font-family); font-size: 11px;
  }
  .job-error { margin-top: 4px; color: var(--vscode-errorForeground, #f44); font-size: 10px; }

  .output-box {
    width: 100%; padding: 6px 8px;
    border: 1px solid var(--vscode-input-border);
    background: var(--vscode-input-background);
    color: var(--vscode-input-foreground);
    font-size: 11px; font-family: var(--vscode-editor-font-family);
  }

  .empty { opacity: 0.45; text-align: center; padding: 10px; font-size: 11px; }
  .poll-info { opacity: 0.35; font-size: 10px; text-align: right; margin-top: 4px; }
  .disconnected-hint { opacity: 0.4; text-align: center; padding: 16px 8px; font-size: 11px; }
</style>
</head>
<body>

  <div class="section" id="configSection">
    <div class="config-line" id="cfgServer">Server: ...</div>
    <div class="config-line" id="cfgDev">DevServer: ...</div>
  </div>

  <div class="section">
    <div class="conn-status">
      <span class="dot dot-off" id="connDot"></span>
      <span id="connLabel">Disconnected</span>
    </div>
    <button id="connBtn">Connect</button>
  </div>

  <div id="mainContent" style="display:none;">
    <div class="section">
      <div class="section-title">Source Code Path</div>
      <input type="text" id="sourcePath" placeholder="/path/to/source/on/devserver" />
      <button id="sendBtn">Send Scan Request</button>
    </div>

    <div class="section">
      <div class="section-title">Active Requests <span id="activeBadge"></span></div>
      <div id="activeContainer"><div class="empty">Loading...</div></div>
    </div>

    <hr class="separator" />

    <div class="section">
      <div class="section-title">Completed <span id="completedBadge"></span></div>
      <div id="completedContainer"><div class="empty">Loading...</div></div>
      <div class="poll-info" id="pollInfo"></div>
    </div>

    <div class="section">
      <div class="section-title">Output Path</div>
      <input type="text" id="outputPath" class="output-box" readonly
             placeholder="(will appear after scan completes)" />
    </div>
  </div>

  <div id="disconnectedHint" class="disconnected-hint">
    Click Connect to start monitoring the scan queue.
  </div>

<script>
  var vsc = acquireVsCodeApi();
  var connBtn = document.getElementById('connBtn');
  var connDot = document.getElementById('connDot');
  var connLabel = document.getElementById('connLabel');
  var mainContent = document.getElementById('mainContent');
  var disconnectedHint = document.getElementById('disconnectedHint');
  var sendBtn = document.getElementById('sendBtn');
  var sourceInput = document.getElementById('sourcePath');
  var isConnected = false;

  connBtn.addEventListener('click', function() {
    if (isConnected) {
      vsc.postMessage({ type: 'disconnect' });
    } else {
      connBtn.disabled = true;
      connBtn.textContent = 'Connecting...';
      vsc.postMessage({ type: 'connect' });
    }
  });

  sendBtn.addEventListener('click', function() {
    var p = sourceInput.value.trim();
    if (!p) return;
    sendBtn.disabled = true;
    sendBtn.textContent = 'Sending...';
    vsc.postMessage({ type: 'sendScan', sourcePath: p });
  });

  window.addEventListener('message', function(e) {
    var msg = e.data;
    switch (msg.type) {
      case 'connectionState': applyConnState(msg); break;
      case 'connecting':
        connBtn.disabled = true;
        connBtn.textContent = 'Connecting...';
        break;
      case 'queueUpdate': renderQueue(msg); break;
      case 'scanSending':
        sendBtn.disabled = true;
        sendBtn.textContent = 'Sending...';
        break;
      case 'scanSent':
        sendBtn.disabled = false;
        sendBtn.textContent = 'Send Scan Request';
        break;
    }
  });

  function applyConnState(msg) {
    isConnected = msg.connected;
    connBtn.disabled = false;

    if (msg.config) {
      document.getElementById('cfgServer').textContent =
        'Server: ' + (msg.config.apiServerUrl || '(not set)');
      document.getElementById('cfgDev').textContent =
        'DevServer: ' + (msg.config.devServerUser || '?') +
        '@' + (msg.config.devServerHost || '(not configured)');
    }

    if (isConnected) {
      connDot.className = 'dot dot-on';
      connLabel.textContent = 'Connected';
      connBtn.textContent = 'Disconnect';
      connBtn.className = 'btn-disconnect';
      mainContent.style.display = '';
      disconnectedHint.style.display = 'none';
    } else {
      connDot.className = 'dot dot-off';
      connLabel.textContent = 'Disconnected';
      connBtn.textContent = 'Connect';
      connBtn.className = '';
      mainContent.style.display = 'none';
      disconnectedHint.style.display = '';
    }
  }

  function renderQueue(data) {
    var activeBox = document.getElementById('activeContainer');
    var completedBox = document.getElementById('completedContainer');
    var pollInfo = document.getElementById('pollInfo');
    var outputBox = document.getElementById('outputPath');
    var activeBadge = document.getElementById('activeBadge');
    var completedBadge = document.getElementById('completedBadge');

    if (data.config) {
      document.getElementById('cfgServer').textContent =
        'Server: ' + (data.config.apiServerUrl || '(not set)');
      document.getElementById('cfgDev').textContent =
        'DevServer: ' + (data.config.devServerUser || '?') +
        '@' + (data.config.devServerHost || '(not configured)');
    }

    pollInfo.textContent = 'Updated: ' + fmtUtcTime(new Date().toISOString());
    sendBtn.disabled = false;
    sendBtn.textContent = 'Send Scan Request';

    if (data.apiError) {
      activeBox.innerHTML = '<div class="queue-error">API Server Setting Failed</div>';
      completedBox.innerHTML = '';
      activeBadge.textContent = '';
      completedBadge.textContent = '';
      return;
    }

    var jobs = data.jobs || [];
    var active = [], completed = [];
    for (var i = 0; i < jobs.length; i++) {
      if (jobs[i].status === 'queued' || jobs[i].status === 'running') {
        active.push(jobs[i]);
      } else {
        completed.push(jobs[i]);
      }
    }

    active.sort(function(a, b) {
      var o = { running: 0, queued: 1 };
      var oa = o[a.status] !== undefined ? o[a.status] : 2;
      var ob = o[b.status] !== undefined ? o[b.status] : 2;
      if (oa !== ob) return oa - ob;
      return (a.created_at || '').localeCompare(b.created_at || '');
    });

    completed.sort(function(a, b) {
      return (b.finished_at || b.created_at || '').localeCompare(
             a.finished_at || a.created_at || '');
    });

    activeBadge.textContent = active.length ? '(' + active.length + ')' : '';
    completedBadge.textContent = completed.length ? '(' + completed.length + ')' : '';

    activeBox.innerHTML = active.length
      ? renderCards(active) : '<div class="empty">No active requests</div>';
    completedBox.innerHTML = completed.length
      ? renderCards(completed) : '<div class="empty">No completed requests</div>';

    var latestOutput = '';
    for (var k = 0; k < completed.length; k++) {
      if (completed[k].local_output_path) { latestOutput = completed[k].local_output_path; break; }
    }
    if (latestOutput) { outputBox.value = latestOutput; }
  }

  function renderCards(jobs) {
    var html = '';
    for (var i = 0; i < jobs.length; i++) {
      var j = jobs[i];
      var badgeCls = 'badge badge-' + j.status;
      var time = j.created_at ? fmtUtc(j.created_at) : '';

      html += '<div class="job-card">';
      html += '<div class="job-header">';
      html += '<span class="' + badgeCls + '">' + j.status + '</span>';
      html += '<span class="job-id">#' + esc(j.job_id || '') + '</span>';
      html += '</div>';
      html += '<div class="job-path">' + esc(j.remote_path || '') + '</div>';
      html += '<div class="job-time">' + time + '</div>';

      if (j.status === 'queued' && j.queue_ahead != null && j.queue_ahead > 0) {
        html += '<div class="job-queue-pos">' + j.queue_ahead + ' job(s) ahead</div>';
      }

      if (j.local_output_path) {
        html += '<div class="job-output">' + esc(j.local_output_path) + '</div>';
      }

      if (j.status === 'failed') {
        var errDetail = '';
        if (j.error && typeof j.error === 'object') {
          errDetail = j.error.step ? ' at step: ' + j.error.step : '';
        }
        html += '<div class="job-error">Failed' + esc(errDetail) + '</div>';
      }

      html += '</div>';
    }
    return html;
  }

  function pad2(n) { return n < 10 ? '0' + n : '' + n; }

  function fmtUtc(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' +
           pad2(d.getUTCDate()) + ' ' + pad2(d.getUTCHours()) + ':' +
           pad2(d.getUTCMinutes()) + ':' + pad2(d.getUTCSeconds()) + ' UTC';
  }

  function fmtUtcTime(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    return pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()) + ':' +
           pad2(d.getUTCSeconds()) + ' UTC';
  }

  function esc(s) {
    var d = document.createElement('div');
    d.textContent = s;
    return d.innerHTML;
  }
</script>
</body>
</html>`;
    }
}
//# sourceMappingURL=extension.js.map