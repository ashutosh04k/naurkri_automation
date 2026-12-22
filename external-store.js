/**
 * external-store.js — company-site jobs found by Auto-Apply: external-jobs.json, plus CSV and HTML copies.
 *
 * Jobs you delete on the dashboard move to external-deleted.json, so the bot doesn't save them again as new.
 */
const fs = require('fs');
const path = require('path');

const EXTERNAL_FILE = path.join(__dirname, 'external-jobs.json');
const EXTERNAL_CSV  = path.join(__dirname, 'external-jobs.csv');
const EXTERNAL_HTML = path.join(__dirname, 'external-jobs.html');
const DELETED_FILE  = path.join(__dirname, 'external-deleted.json');

const formatIST = (d = new Date()) => {
  try {
    return new Date(d).toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      dateStyle: 'medium',
      timeStyle: 'short',
      hour12: true,
    }) + ' IST';
  } catch {
    return new Date(d).toLocaleString();
  }
};

// Written in one step, so the dashboard never reads half a file
function writeFile(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

function readJobs(file) {
  if (!fs.existsSync(file)) return {};
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch {
    // Keep a damaged file: the next save would replace it
    fs.copyFileSync(file, `${file}.damaged`);
    return {};
  }
}

// Keyed by Naukri URL so the same job is never recorded twice across runs
const loadExternal = () => readJobs(EXTERNAL_FILE);
const loadDeleted = () => readJobs(DELETED_FILE);

/** The India date the job was found: YYYY-MM-DD, or 'unknown'. */
function dayOf(job) {
  const t = Number(job.extractedAtTimestamp);
  if (t) return new Date(t + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(job.foundOn || '') ? job.foundOn : 'unknown';
}

/** Deletes every job found on these dates. Returns how many. */
function deleteDays(days) {
  if (!Array.isArray(days) || !days.length || days.length > 1000 || !days.every((d) => d === 'unknown' || /^\d{4}-\d{2}-\d{2}$/.test(d))) throw new Error('Choose at least one date.');
  const wanted = new Set(days);
  const external = loadExternal();
  const gone = Object.entries(external).filter(([, job]) => wanted.has(dayOf(job)));
  if (!gone.length) return 0;
  const at = new Date().toISOString();
  // Recorded as deleted first: if the bot saves at the same moment, it leaves them out too
  writeFile(DELETED_FILE, JSON.stringify({ ...loadDeleted(), ...Object.fromEntries(gone.map(([url, job]) => [url, { ...job, deletedAt: at }])) }, null, 2));
  exportExternal(loadExternal());
  return gone.length;
}

const csvCell = (v = '') => `"${String(v).replace(/"/g, '""')}"`;
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** Saves the jobs, plus the CSV and HTML copies. Jobs you deleted are left out, even if a running bot still has them. */
function exportExternal(jobs) {
  const deleted = loadDeleted();
  const external = Object.fromEntries(Object.entries(jobs).filter(([url]) => !deleted[url]));
  writeFile(EXTERNAL_FILE, JSON.stringify(external, null, 2));

  const rows = Object.values(external)
    .sort((a, b) => (b.extractedAtTimestamp || 0) - (a.extractedAtTimestamp || 0));

  // CSV with Extracted At timestamp
  const headers = ['Title', 'Company', 'Location', 'Experience', 'Extracted At', 'Company Apply Link', 'Naukri Link'];
  const keys    = ['title', 'company', 'location', 'experience', 'extractedAt', 'externalUrl', 'naukriUrl'];
  const csv = [headers, ...rows.map((r) => keys.map((k) => r[k] || r['postedOn'] || ''))]
    .map((row) => row.map(csvCell).join(','))
    .join('\n');
  writeFile(EXTERNAL_CSV, '\uFEFF' + csv);

  // HTML document
  const link = (u, label) => (u ? `<a href="${esc(u)}" target="_blank">${label}</a>` : '<span class="na">not captured</span>');
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>Company-site jobs</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 32px; color: #222; }
  h1 { margin-bottom: 4px; } p.meta { color: #666; margin-top: 0; }
  table { border-collapse: collapse; width: 100%; font-size: 14px; }
  th, td { border-bottom: 1px solid #ddd; padding: 8px 10px; text-align: left; vertical-align: top; }
  th { background: #f5f5f5; position: sticky; top: 0; }
  tr:hover td { background: #fafafa; }
  a { color: #1a5fd0; } .na { color: #aaa; }
  .badge { background: #e0e7ff; color: #3730a3; padding: 2px 6px; border-radius: 4px; font-size: 12px; }
</style></head><body>
<h1>Jobs that apply on company site</h1>
<p class="meta">${rows.length} jobs · last updated ${esc(formatIST())}</p>
<table>
<tr><th>#</th><th>Title</th><th>Company</th><th>Location</th><th>Experience</th><th>Extracted At</th><th>Apply Link</th><th>Naukri</th></tr>
${rows.map((r, i) => `<tr>
  <td>${i + 1}</td><td><b>${esc(r.title)}</b></td><td>${esc(r.company)}</td>
  <td>${esc(r.location)}</td><td>${esc(r.experience)}</td><td><span class="badge">${esc(r.extractedAt || r.foundOn || 'Recent')}</span></td>
  <td>${link(r.externalUrl, 'Company site ↗')}</td><td>${link(r.naukriUrl, 'Listing ↗')}</td>
</tr>`).join('\n')}
</table></body></html>`;
  writeFile(EXTERNAL_HTML, html);
}

module.exports = { loadExternal, loadDeleted, exportExternal, deleteDays, dayOf };
