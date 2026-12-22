/**
 * insights.js — builds the Naukri History dashboard data from the bot's files and logs.
 *
 *  applied   : every application (naukri-apply.log + applied-jobs.json)
 *  external  : jobs to apply on the company site yourself + your "done" ticks
 *  qa        : every screening question answered and how (custom / rule / ai / fallback / log)
 *
 * Read-only except for manual-applied.json (the "I applied" checklist).
 */
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const MANUAL_FILE = path.join(ROOT, 'manual-applied.json');

const readJson = (file, def) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return def; } };
const readLines = (file) => { try { return fs.readFileSync(file, 'utf8').split(/\r?\n/); } catch { return []; } };
const clean = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// ── Log timestamps (all written in IST) ──────────────────────────────────────
// "10/23/2026, 11:41:44 AM" | "28 Oct 2026, 9:09 am IST" | "28 Nov 2026, 6:51 pm"
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
function parseLogTime(str) {
  let m = String(str).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4}), (\d{1,2}):(\d{2})(?::(\d{2}))? ([ap]m)/i);
  let y, mo, d, h, mi, se, ap;
  if (m) [, mo, d, y, h, mi, se, ap] = m, mo = Number(mo) - 1;
  else {
    m = String(str).match(/^(\d{1,2}) (\w{3}) (\d{4}), (\d{1,2}):(\d{2})(?::(\d{2}))? ([ap]m)/i);
    if (!m) return null;
    [, d, mo, y, h, mi, se, ap] = m;
    mo = MONTHS[mo.toLowerCase()];
    if (mo == null) return null;
  }
  h = Number(h) % 12 + (/pm/i.test(ap) ? 12 : 0);
  const utc = Date.UTC(Number(y), mo, Number(d), h, Number(mi), Number(se || 0)) - 5.5 * 3600 * 1000;
  return new Date(utc).toISOString();
}
const splitLine = (line) => {
  const m = line.match(/^\[([^\]]+)\]\s?(.*)$/);
  return m ? { at: parseLogTime(m[1]), text: m[2] } : null;
};

// "job-listings-software-developer-bajaj-finance-limited-pune-3-to-5-years-221026928670" → readable text
function naukriSlugTitle(url) {
  const slug = (String(url).split('/job-listings-')[1] || '').replace(/-\d{6,}$/, '');
  const words = slug.replace(/-\d+-to-\d+-years$/, '').split('-').filter(Boolean);
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

// ── Naukri ───────────────────────────────────────────────────────────────────
function naukriFromLog() {
  const applied = new Map(); // url → record
  const qa = [];
  let current = null;        // last "Applying to: Title @ Company..."
  let question = null;
  let seenInJob = new Set(); // the chatbot re-logs a question on every retry: count it once per job
  for (const line of readLines(path.join(ROOT, 'naukri-apply.log'))) {
    const p = splitLine(line);
    if (!p) continue;
    const t = p.text.trim();
    let m;
    if ((m = t.match(/^Applying to: (.*) @ (.*?)\.\.\.$/))) { current = { title: m[1], company: m[2] }; seenInJob = new Set(); continue; }
    if ((m = t.match(/^APPLIED \[\d+\/\d+\]: (\S+)/))) {
      const url = m[1];
      if (!applied.has(url)) {
        applied.set(url, {
          platform: 'naukri', url,
          title: current ? current.title : naukriSlugTitle(url),
          company: current ? current.company : '',
          appliedAt: p.at, via: 'naukri',
        });
      }
      current = null;
      continue;
    }
    if (/^(SKIP|SAVED EXTERNAL|DRY-RUN)/.test(t)) { current = null; continue; }
    if ((m = t.match(/Active question context: "(.*?)"?$/))) { question = m[1].replace(/"$/, '').trim(); continue; }
    if (question && (m = t.match(/(?:Selected chip|Selected radio|Selecting dropdown option|Typing answer into input[^:]*): "(.*)"$/))) {
      const k = clean(question);
      if (!/^general questionnaire$/i.test(question) && !seenInJob.has(k)) {
        seenInJob.add(k);
        qa.push({ platform: 'naukri', question, answer: m[1], at: p.at });
      }
      continue;
    }
  }
  // applied-jobs.json is the source of truth for "applied"; add anything the log missed
  for (const url of readJson(path.join(ROOT, 'applied-jobs.json'), [])) {
    if (!applied.has(url)) applied.set(url, { platform: 'naukri', url, title: naukriSlugTitle(url), company: '', appliedAt: null, via: 'naukri' });
  }
  return { applied: [...applied.values()], qa };
}

function naukriExternal() {
  return Object.values(readJson(path.join(ROOT, 'external-jobs.json'), {})).map((j) => ({
    platform: 'naukri',
    key: `naukri:${j.naukriUrl}`,
    title: j.title, company: j.company, location: j.location,
    applyUrl: j.externalUrl && j.externalUrl !== j.naukriUrl ? j.externalUrl : '',
    listingUrl: j.naukriUrl,
    savedAt: j.extractedAtTimestamp ? new Date(j.extractedAtTimestamp).toISOString() : (j.foundOn ? new Date(j.foundOn).toISOString() : null),
    site: siteOf(j.externalUrl),
    status: 'to-apply', note: j.experience || '',
  }));
}

function siteOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

// ── Q&A merge ────────────────────────────────────────────────────────────────
// Priority per question: qa-history.json (exact source) > ai-questions.json (ai/fallback) > log lines (source unknown)
function buildQa(logQa) {
  const out = new Map();
  const put = (key, e) => out.set(key, { platform: 'naukri', ...e });

  for (const q of logQa) {
    const key = clean(q.question);
    if (!key) continue;
    const e = out.get(key) || { question: q.question, answers: {}, sources: {}, count: 0, firstSeen: q.at, lastSeen: q.at, options: [] };
    e.count += 1;
    e.answers[q.answer] = (e.answers[q.answer] || 0) + 1;
    e.sources.log = (e.sources.log || 0) + 1;
    e.lastAnswer = q.answer;
    e.lastSource = 'log';
    if (q.at && (!e.lastSeen || q.at > e.lastSeen)) e.lastSeen = q.at;
    if (q.at && (!e.firstSeen || q.at < e.firstSeen)) e.firstSeen = q.at;
    put(key, e);
  }

  for (const [key, a] of Object.entries(readJson(path.join(ROOT, 'ai-questions.json'), {}))) {
    const fallback = a.fallbackCount || 0;
    const answers = Object.fromEntries(Object.entries(a.answers || {}).map(([k, v]) => [k.replace(/ \(fallback\)$/, ''), v]));
    const last = Object.keys(answers)[0] || '';
    put(key, {
      question: a.question, answers, count: a.count || 0, options: a.options || [],
      sources: { ...(a.count - fallback > 0 ? { ai: a.count - fallback } : {}), ...(fallback ? { fallback } : {}) },
      lastAnswer: last, lastSource: fallback >= (a.count || 0) ? 'fallback' : 'ai',
      firstSeen: a.firstSeen, lastSeen: a.lastSeen,
    });
  }

  const history = readJson(path.join(ROOT, 'qa-history.json'), {});
  for (const [key, h] of Object.entries(history)) put(key, { ...h });

  // Some log lines hold a shortened question — drop them when the full question is tracked
  const tracked = Object.keys(history).concat(Object.keys(readJson(path.join(ROOT, 'ai-questions.json'), {})));
  for (const [key, e] of out) {
    if (e.lastSource === 'log' && !history[key] && tracked.some((t) => t !== key && t.startsWith(key) && key.length >= 20)) out.delete(key);
  }
  return [...out.values()];
}

// ── Public ───────────────────────────────────────────────────────────────────
function getInsights() {
  const data = naukriFromLog();
  const external = naukriExternal();
  const manual = readJson(MANUAL_FILE, {});
  return {
    generatedAt: new Date().toISOString(),
    applied: data.applied.sort((a, b) => String(b.appliedAt || '').localeCompare(String(a.appliedAt || ''))),
    external: external
      .map((j) => ({ ...j, doneAt: manual[j.key] || null }))
      .sort((a, b) => String(b.savedAt || '').localeCompare(String(a.savedAt || ''))),
    qa: buildQa(data.qa).sort((a, b) => (b.count || 0) - (a.count || 0)),
  };
}

function setManualDone(key, done) {
  if (!key || typeof key !== 'string') throw new Error('key required');
  const manual = readJson(MANUAL_FILE, {});
  if (done) manual[key] = new Date().toISOString();
  else delete manual[key];
  fs.writeFileSync(MANUAL_FILE, JSON.stringify(manual, null, 2));
  return manual[key] || null;
}

module.exports = { getInsights, setManualDone, parseLogTime };
