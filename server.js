/**
 * Web Dashboard Server for Naukri Automation Hub
 * Zero external dependencies (uses standard Node.js http, fs, path, child_process).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { CV, naukriProfileUrl, resumeFileName, dashboardPassword } = require('./config');
const naukriResume = require('./naukri-resume');
const insights = require('./insights');
const failedQuestions = require('./failed-questions');
const externalStore = require('./external-store');

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';

const AUTO_REFRESH_MINS = parseInt(process.env.REFRESH_INTERVAL_MINS, 10) || 60;
const AUTO_REFRESH_MS = AUTO_REFRESH_MINS * 60 * 1000;
let nextCronTimestamp = Date.now() + AUTO_REFRESH_MS;

const AUTO_APPLY_HOURS = parseInt(process.env.APPLY_INTERVAL_HOURS, 10) || 6;
const AUTO_APPLY_MS = AUTO_APPLY_HOURS * 60 * 60 * 1000;
let nextAutoApplyTimestamp = Date.now() + AUTO_APPLY_MS;

const APPLIED_FILE = path.join(__dirname, 'applied-jobs.json');
const EXTERNAL_FILE = path.join(__dirname, 'external-jobs.json');
const EXTERNAL_CSV = path.join(__dirname, 'external-jobs.csv');
const REFRESH_LOG = path.join(__dirname, 'naukri-refresh.log');
const APPLY_LOG = path.join(__dirname, 'naukri-apply.log');

// State
let activeTask = null; // { name, process, startTime }
const sseClients = new Set();

function broadcastSSE(eventType, data) {
  const payload = `event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
}

function logToClients(line, source = 'system') {
  broadcastSSE('log', {
    line: line.toString(),
    source,
    time: new Date().toLocaleTimeString(),
  });
}

function parseAppliedUrl(url) {
  // e.g. https://www.naukri.com/job-listings-software-developer-bajaj-finance-limited-pune-3-to-5-years-221026928670
  try {
    const slug = url.split('/job-listings-')[1] || '';
    const clean = slug.replace(/-\d{12}$/, ''); // drop trailing date/id
    const parts = clean.split('-');
    let exp = '';
    const expIdx = parts.findIndex((p, idx) => p === 'years' || (idx > 0 && parts[idx - 1] === 'to'));
    
    return {
      url,
      slug,
      title: parts.slice(0, 3).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' '),
      rawSlug: clean.replace(/-/g, ' ')
    };
  } catch {
    return { url, slug: url, title: url, rawSlug: url };
  }
}

function getStats() {
  let appliedCount = 0;
  let externalCount = 0;
  let lastRefreshText = 'Never';

  try {
    if (fs.existsSync(APPLIED_FILE)) {
      const data = JSON.parse(fs.readFileSync(APPLIED_FILE, 'utf8'));
      appliedCount = Array.isArray(data) ? data.length : 0;
    }
  } catch {}

  try {
    if (fs.existsSync(EXTERNAL_FILE)) {
      const data = JSON.parse(fs.readFileSync(EXTERNAL_FILE, 'utf8'));
      externalCount = Object.keys(data).length;
    }
  } catch {}

  try {
    if (fs.existsSync(REFRESH_LOG)) {
      const lines = fs.readFileSync(REFRESH_LOG, 'utf8').trim().split('\n');
      if (lines.length > 0) {
        lastRefreshText = lines[lines.length - 1];
      }
    }
  } catch {}

  return {
    appliedCount,
    externalCount,
    lastRefreshText,
    isRunning: Boolean(activeTask),
    currentTask: activeTask ? activeTask.name : null,
    taskStartTime: activeTask ? activeTask.startTime : null,
    nextCronTimestamp,
    autoRefreshIntervalMins: AUTO_REFRESH_MINS,
  };
}

function sortExternalJobs(jobsObj) {
  return Object.values(jobsObj || {}).sort((a, b) => {
    // 1. Primary: Sort by extractedAtTimestamp descending (newest extracted job at the very top)
    const timeA = Number(a.extractedAtTimestamp) || (a.extractedAt ? new Date(a.extractedAt).getTime() : 0) || (a.foundOn ? new Date(a.foundOn).getTime() : 0) || 0;
    const timeB = Number(b.extractedAtTimestamp) || (b.extractedAt ? new Date(b.extractedAt).getTime() : 0) || (b.foundOn ? new Date(b.foundOn).getTime() : 0) || 0;
    if (timeB !== timeA) return timeB - timeA;

    // 2. Secondary fallback: postedOn date
    return (b.postedOn || '').localeCompare(a.postedOn || '');
  });
}

function getData() {
  let appliedList = [];
  let externalList = [];

  try {
    if (fs.existsSync(APPLIED_FILE)) {
      const urls = JSON.parse(fs.readFileSync(APPLIED_FILE, 'utf8'));
      appliedList = (Array.isArray(urls) ? urls : []).map(parseAppliedUrl);
    }
  } catch {}

  try {
    if (fs.existsSync(EXTERNAL_FILE)) {
      const extObj = JSON.parse(fs.readFileSync(EXTERNAL_FILE, 'utf8'));
      externalList = sortExternalJobs(extObj).map((j) => ({ ...j, day: externalStore.dayOf(j) }));
    }
  } catch {}

  // Safe sanitized CV (no sensitive passwords or private auth keys)
  const safeProfile = {
    name: CV.name || 'Candidate',
    email: CV.email || '',
    phone: CV.phone || '',
    location: CV.location || '',
    currentRole: CV.currentRole || '',
    company: CV.company || '',
    education: CV.education || '',
    yearsOfExperience: CV.yearsOfExperience || '',
    skills: CV.skills || '',
    noticePeriod: CV.noticePeriod || '',
    currentSalary: CV.currentSalary || '',
    expectedSalary: CV.expectedSalary || '',
    links: CV.links || '',
    github: CV.github || '',
    linkedin: CV.linkedin || '',
    naukriProfileUrl,
  };

  return {
    profile: safeProfile,
    stats: getStats(),
    appliedList,
    externalList,
  };
}

// True only for a request made on this computer to localhost (not through Render or another device).
// The Host and Origin checks stop other websites open in your browser from using it.
function isLocalRequest(req) {
  const addr = String(req.socket.remoteAddress || '');
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr)) return false;
  if (req.headers['x-forwarded-for']) return false;
  const host = String(req.headers.host || '').replace(/:\d+$/, '');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) return false;
  const origin = req.headers.origin;
  if (origin) {
    try { if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname)) return false; } catch { return false; }
  }
  return true;
}

// Anything that isn't this computer must sign in with DASHBOARD_PASSWORD (any user name).
const MIN_PASSWORD = 12;
const passwordReady = dashboardPassword.length >= MIN_PASSWORD;
const sha256 = (s) => crypto.createHash('sha256').update(s).digest();

function hasPassword(req) {
  const m = /^Basic\s+(\S+)$/i.exec(String(req.headers.authorization || ''));
  if (!passwordReady || !m) return false;
  const pair = Buffer.from(m[1], 'base64').toString('utf8');
  const given = pair.slice(pair.indexOf(':') + 1);
  return crypto.timingSafeEqual(sha256(given), sha256(dashboardPassword));
}

// The browser resends the password by itself, so refuse requests started by other websites.
function fromOtherSite(req) {
  if (!req.headers.origin) return false;
  try { return new URL(req.headers.origin).host !== req.headers.host; } catch { return true; }
}

function runScript(scriptFile, args, taskName, onFinish) {
  if (activeTask) {
    throw new Error(`Another task is already running: ${activeTask.name}`);
  }

  logToClients(`\n------------------------------------------------------------\n[START] ${taskName}\n------------------------------------------------------------\n`, 'system');

  const child = spawn(process.execPath, [path.join(__dirname, scriptFile), ...args], {
    cwd: __dirname,
    env: { ...process.env, FORCE_COLOR: '1' },
  });

  activeTask = {
    name: taskName,
    process: child,
    startTime: new Date().toISOString(),
  };

  broadcastSSE('status', getStats());

  child.stdout.on('data', (d) => {
    const text = d.toString();
    process.stdout.write(text);
    logToClients(text, 'stdout');

    // Live real-time update on dashboard whenever an external job is captured or job applied
    if (text.includes('SAVED EXTERNAL') || text.includes('APPLIED') || text.includes('[Company Site Job Detected]')) {
      broadcastSSE('status', getStats());
      broadcastSSE('data-refresh', getData());
    }
  });

  child.stderr.on('data', (d) => {
    const text = d.toString();
    process.stderr.write(text);
    logToClients(text, 'stderr');
  });

  child.on('close', (code) => {
    const durationSec = Math.round((Date.now() - new Date(activeTask.startTime).getTime()) / 1000);
    logToClients(`\n[FINISH] ${taskName} finished with exit code ${code} (took ${durationSec}s)\n------------------------------------------------------------\n`, 'system');
    activeTask = null;
    broadcastSSE('status', getStats());
    broadcastSSE('data-refresh', getData());
    if (onFinish) onFinish(code);
  });

  child.on('error', (err) => {
    logToClients(`[ERROR] Failed to start process: ${err.message}\n`, 'system');
    activeTask = null;
    broadcastSSE('status', getStats());
    if (onFinish) onFinish(1);
  });
}

function stopCurrentTask() {
  if (!activeTask || !activeTask.process) {
    return { ok: false, message: 'No task currently running.' };
  }
  const taskName = activeTask.name;
  logToClients(`\n[ABORT] Canceling task: ${taskName}...\n`, 'system');
  activeTask.process.kill('SIGINT');
  setTimeout(() => {
    if (activeTask && activeTask.process) {
      activeTask.process.kill('SIGKILL');
    }
  }, 2000);
  return { ok: true, message: `Terminated ${taskName}` };
}

function formatIST(d = new Date()) {
  try {
    return new Date(d).toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      dateStyle: 'medium',
      timeStyle: 'medium',
      hour12: true,
    }) + ' IST';
  } catch {
    return new Date(d).toLocaleString() + ' IST';
  }
}

// HTTP Server
const server = http.createServer((req, res) => {
  let reqUrl;
  try { reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`); } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('Bad request');
    return;
  }
  const pathname = reqUrl.pathname;

  // Enable basic CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // Only the health check is open to everyone; Render and uptime pings need it.
  const isHealth = (pathname === '/health' || pathname === '/api/health') && req.method === 'GET';
  const allowed = isLocalRequest(req) || (hasPassword(req) && !fromOtherSite(req));
  if (!allowed && !isHealth) {
    if (!passwordReady) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`This dashboard is locked. Set DASHBOARD_PASSWORD (at least ${MIN_PASSWORD} characters) and restart to open it from here.`);
      return;
    }
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Naukri dashboard", charset="UTF-8"', 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
    res.end('Password required');
    return;
  }

  // 1. SSE Logs Stream
  if (pathname === '/api/logs/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(':\n\n'); // SSE comment to keep alive
    sseClients.add(res);

    // Initial status event
    res.write(`event: status\ndata: ${JSON.stringify(getStats())}\n\n`);

    const keepAlive = setInterval(() => {
      res.write(': keep-alive\n\n');
    }, 15000);

    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
    return;
  }

  // Health check endpoint for Render monitoring
  if (isHealth) {
    const isBusy = Boolean(activeTask);
    const stats = getStats();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok',
      service: 'Naukri Automation Hub Dashboard & Hourly Cron',
      serverStatus: isBusy ? `BUSY (executing: ${activeTask.name})` : 'HEALTHY & IDLE (waiting for next trigger)',
      currentTimeIST: formatIST(new Date()),
      currentTimeUTC: new Date().toISOString(),
      isCurrentlyAutomating: isBusy,
      currentTask: activeTask ? activeTask.name : null,
      hourlyProfileRefresh: {
        enabled: true,
        intervalMinutes: AUTO_REFRESH_MINS,
        nextScheduledRunIST: formatIST(nextCronTimestamp),
        nextScheduledRunUTC: new Date(nextCronTimestamp).toISOString(),
      },
      sixHourAutoApply: {
        enabled: true,
        intervalHours: AUTO_APPLY_HOURS,
        nextScheduledRunIST: formatIST(nextAutoApplyTimestamp),
        nextScheduledRunUTC: new Date(nextAutoApplyTimestamp).toISOString(),
      },
      ...(allowed ? { lastRunResult: stats.lastRefreshText, appliedJobsCount: stats.appliedCount, externalJobsCount: stats.externalCount } : {}),
      uptimeSeconds: Math.floor(process.uptime()),
    }, null, 2));
    return;
  }

  // Trigger Hourly Refresh on demand via simple GET (ideal for cron-job.org)
  if ((pathname === '/api/cron/run' || pathname === '/refresh-cron') && req.method === 'GET') {
    if (activeTask) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Task "${activeTask.name}" already in progress` }));
      return;
    }
    nextCronTimestamp = Date.now() + AUTO_REFRESH_MS;
    runScript('naukri-profile-refresh.js', [], 'Hourly Cron Refresh');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, message: 'Hourly profile refresh triggered successfully.' }));
    return;
  }

  // Trigger 6-Hour Auto-Apply on demand via simple GET (ideal for cron-job.org every 6 hours)
  if ((pathname === '/api/cron/apply' || pathname === '/apply-cron') && req.method === 'GET') {
    if (activeTask) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Task "${activeTask.name}" already in progress` }));
      return;
    }
    nextAutoApplyTimestamp = Date.now() + AUTO_APPLY_MS;
    runScript('naukri-auto-apply.js', [], '6-Hour Scheduled Auto Apply');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, message: '6-Hour Auto Apply triggered successfully.' }));
    return;
  }

  // 2. Status API
  if (pathname === '/api/status' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
      'Pragma': 'no-cache',
      'Expires': '0',
    });
    res.end(JSON.stringify(getStats()));
    return;
  }

  // 3. Full Data API (profile, applied, external)
  if (pathname === '/api/data' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
      'Pragma': 'no-cache',
      'Expires': '0',
    });
    res.end(JSON.stringify(getData()));
    return;
  }

  // 3a. Resume for the hourly refresh. Only this computer or someone signed in gets this far.
  if (pathname === '/api/resume' || pathname === '/api/resume/file') {
    const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
    if (pathname === '/api/resume' && req.method === 'GET') {
      return send(200, { ...naukriResume.info(), canUpload: true, nextName: naukriResume.uploadName(resumeFileName) });
    }
    if (pathname === '/api/resume/file' && req.method === 'GET') {
      const r = naukriResume.current();
      if (!r || r.problem) return send(404, { error: 'No resume uploaded.' });
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': 'inline; filename="naukri-resume.pdf"', 'Cache-Control': 'no-store' });
      return res.end(r.buf);
    }
    if (pathname === '/api/resume' && req.method === 'POST') {
      if (activeTask && /refresh/i.test(activeTask.name)) {
        req.resume();
        return send(409, { error: 'A profile refresh is running. Upload again when it finishes.' });
      }
      const chunks = [];
      let size = 0;
      let tooBig = false;
      req.on('data', (c) => {
        size += c.length;
        if (size > naukriResume.MAX_BYTES) tooBig = true;
        else chunks.push(c);
      });
      req.on('end', () => {
        try {
          if (tooBig) throw new naukriResume.ResumeError('The PDF is bigger than 2 MB, which is Naukri’s limit.');
          let name = 'resume.pdf';
          try { name = decodeURIComponent(String(req.headers['x-file-name'] || 'resume.pdf')); } catch {}
          naukriResume.save(Buffer.concat(chunks), name);
          logToClients('[RESUME] New resume saved. The next profile refresh uploads it to Naukri.\n', 'system');
          return send(200, { ok: true, ...naukriResume.info(), canUpload: true, nextName: naukriResume.uploadName(resumeFileName) });
        } catch (err) {
          return send(err.code === 400 ? 400 : 500, { error: err.message });
        }
      });
      return;
    }
    req.resume();
    return send(405, { error: 'Method not allowed' });
  }

  // 3b. Custom Answers Q&A API (GET & POST)
  if (pathname === '/api/custom-answers') {
    const customFile = path.join(__dirname, 'custom-answers.json');
    if (req.method === 'GET') {
      let data = {};
      try {
        if (fs.existsSync(customFile)) data = JSON.parse(fs.readFileSync(customFile, 'utf8'));
      } catch {}
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data, null, 2));
      return;
    }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          fs.writeFileSync(customFile, JSON.stringify(parsed, null, 2));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, message: 'Custom answers saved successfully.' }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid JSON payload' }));
        }
      });
      return;
    }
  }

  // 3b-2. History dashboard (insights.html): KPIs, applied, Q&A, apply-manually
  if (pathname === '/api/insights' && req.method === 'GET') {
    try {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(insights.getInsights()));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  if (pathname === '/api/insights/manual' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 10000) req.destroy(); });
    req.on('end', () => {
      try {
        const { key, done } = JSON.parse(body || '{}');
        const doneAt = insights.setManualDone(key, Boolean(done));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, key, doneAt }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // 3c. Questions that stopped Auto-Apply, and your answers (questions.html)
  if (pathname === '/api/questions') {
    const send = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); };
    if (req.method === 'GET') return send(200, failedQuestions.list());
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 20000) req.destroy(); });
      req.on('end', () => {
        try {
          const { question, answer } = JSON.parse(body || '{}');
          failedQuestions.saveAnswer(question, answer);
          send(200, failedQuestions.list());
        } catch (err) {
          send(400, { error: err instanceof SyntaxError ? 'Invalid request' : err.message });
        }
      });
      return;
    }
    return send(405, { error: 'Method not allowed' });
  }

  // 3d. Delete company-site jobs by the date they were found
  if (pathname === '/api/external/delete' && req.method === 'POST') {
    const send = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); };
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 20000) req.destroy(); });
    req.on('end', () => {
      try {
        const deleted = externalStore.deleteDays(JSON.parse(body || '{}').days);
        broadcastSSE('data-refresh', getData());
        send(200, { ok: true, deleted });
      } catch (err) {
        send(400, { error: err instanceof SyntaxError ? 'Invalid request' : err.message });
      }
    });
    return;
  }

  // 4. Download CSV or view generated external-jobs.html
  if (pathname === '/api/export/csv' && req.method === 'GET') {
    if (fs.existsSync(EXTERNAL_CSV)) {
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="external-jobs.csv"',
      });
      fs.createReadStream(EXTERNAL_CSV).pipe(res);
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('CSV file not generated yet.');
    }
    return;
  }

  if (pathname === '/external-jobs.html' && req.method === 'GET') {
    const extHtmlPath = path.join(__dirname, 'external-jobs.html');
    if (fs.existsSync(extHtmlPath)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      fs.createReadStream(extHtmlPath).pipe(res);
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('external-jobs.html not generated yet.');
    }
    return;
  }

  // 5. Actions API
  if (req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        if (pathname === '/api/action/stop') {
          const result = stopCurrentTask();
          res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(result));
          return;
        }

        if (activeTask) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `Task "${activeTask.name}" is already in progress.` }));
          return;
        }

        if (pathname === '/api/action/refresh') {
          runScript('naukri-profile-refresh.js', [], 'Profile Refresh');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, message: 'Profile Refresh started.' }));
          return;
        }

        if (pathname === '/api/action/apply') {
          runScript('naukri-auto-apply.js', [], 'Auto Apply (Live)');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, message: 'Auto Apply started.' }));
          return;
        }

        if (pathname === '/api/action/apply-dry') {
          runScript('naukri-auto-apply.js', ['--dry-run'], 'Auto Apply (Dry Run)');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, message: 'Auto Apply (Dry Run) started.' }));
          return;
        }

        if (pathname === '/api/action/run-all') {
          // Sequentially: 1) Profile Refresh -> 2) Auto Apply
          runScript('naukri-profile-refresh.js', [], 'One-Click Step 1: Profile Refresh', (code) => {
            if (code === 0) {
              logToClients('[ONE-CLICK] Profile refresh succeeded! Proceeding immediately to Step 2: Auto Apply...\n', 'system');
              runScript('naukri-auto-apply.js', [], 'One-Click Step 2: Auto Apply');
            } else {
              logToClients(`[ONE-CLICK] Profile refresh finished with code ${code}. Aborting Auto Apply.\n`, 'system');
            }
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, message: 'One-Click Automation sequence initiated.' }));
          return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Endpoint not found' }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // 6. Serve static files from public/
  let filePath = path.join(__dirname, 'public', pathname === '/' ? 'index.html' : pathname);
  if (!filePath.startsWith(path.join(__dirname, 'public'))) {
    res.writeHead(403);
    res.end('Access denied');
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      filePath = path.join(__dirname, 'public', 'index.html');
    }

    const ext = path.extname(filePath).toLowerCase();
    const mimeTypes = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript',
      '.css': 'text/css',
      '.json': 'application/json',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.svg': 'image/svg+xml',
      '.ico': 'image/x-icon',
    };
    const contentType = mimeTypes[ext] || 'application/octet-stream';

    fs.readFile(filePath, (readErr, content) => {
      if (readErr) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('File not found');
      } else {
        res.writeHead(200, { 'Content-Type': contentType });
        res.end(content);
      }
    });
  });
});

server.listen(PORT, HOST, () => {
  console.log(`\n============================================================`);
  console.log(`🚀 Naukri Automation Hub Dashboard is LIVE!`);
  console.log(`👉 Access URL: http://localhost:${PORT}`);
  console.log(`👉 Network URL: http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}`);
  console.log(`============================================================\n`);

  if (process.env.DISABLE_CRON === 'true') {
    console.log('⏸️  DISABLE_CRON=true — automatic refresh / apply timers are off.');
    return;
  }

  // Hourly Auto-Refresh Cron
  const AUTO_REFRESH_MINS = parseInt(process.env.REFRESH_INTERVAL_MINS, 10) || 60;
  const AUTO_REFRESH_MS = AUTO_REFRESH_MINS * 60 * 1000;

  console.log(`⏱️ Hourly Auto-Refresh Cron active: Runs every ${AUTO_REFRESH_MINS} minutes`);

  // Startup run (8 seconds after server is healthy)
  setTimeout(() => {
    if (!activeTask) {
      console.log('\n[Auto-Cron] Starting initial profile refresh on boot...');
      try {
        runScript('naukri-profile-refresh.js', [], 'Hourly Profile Refresh (Startup)');
      } catch (err) {
        console.error('[Auto-Cron] Startup run failed:', err.message);
      }
    }
  }, 8000);

  // Recurring hourly timer
  setInterval(() => {
    if (!activeTask) {
      console.log('\n[Auto-Cron] Starting scheduled hourly profile refresh...');
      try {
        nextCronTimestamp = Date.now() + AUTO_REFRESH_MS;
        runScript('naukri-profile-refresh.js', [], 'Hourly Profile Refresh');
      } catch (err) {
        console.error('[Auto-Cron] Scheduled run failed:', err.message);
      }
    } else {
      console.log(`\n[Auto-Cron] Task "${activeTask.name}" currently active, skipping this cycle.`);
    }
  }, AUTO_REFRESH_MS);

  // Recurring 6-hour Auto-Apply timer
  console.log(`⏱️ 6-Hour Auto-Apply Cron active: Runs every ${AUTO_APPLY_HOURS} hours`);
  setInterval(() => {
    if (!activeTask) {
      console.log('\n[Auto-Apply-Cron] Starting scheduled 6-hour auto apply...');
      try {
        nextAutoApplyTimestamp = Date.now() + AUTO_APPLY_MS;
        runScript('naukri-auto-apply.js', [], '6-Hour Scheduled Auto Apply');
      } catch (err) {
        console.error('[Auto-Apply-Cron] Scheduled run failed:', err.message);
      }
    } else {
      console.log(`\n[Auto-Apply-Cron] Task "${activeTask.name}" currently active, postponing auto-apply.`);
    }
  }, AUTO_APPLY_MS);
});
