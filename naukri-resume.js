/**
 * naukri-resume.js — the resume PDF you upload on the dashboard, which the hourly refresh puts on Naukri.
 *
 * Stored in resume/naukri-resume.pdf, with resume/naukri-resume.json (original name, size, hash, date).
 * Render's free plan deletes it on every restart, so a backup can be kept as the secret file
 * naukri-resume.txt (the PDF as base64 text). The backup is used only when there's no uploaded PDF.
 * With a Render disk, set RESUME_DIR to a folder on it and uploads survive restarts.
 *
 * Only this file is ever uploaded to Naukri, under the name <Your_Name>_<DD-MM-YYYY>.pdf.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DIR = process.env.RESUME_DIR || path.join(__dirname, 'resume');
const FILE = path.join(DIR, 'naukri-resume.pdf');
const META = path.join(DIR, 'naukri-resume.json');
const SECRET_FILES = ['/etc/secrets/naukri-resume.txt', '/etc/secrets/naukri-resume.pdf'];
const TEMPORARY = Boolean(process.env.RENDER) && !process.env.RESUME_DIR; // uploads are lost on restart
const MAX_BYTES = 2 * 1024 * 1024; // Naukri's limit

class ResumeError extends Error {
  constructor(message, code = 400) {
    super(message);
    this.code = code;
  }
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// A complete PDF: starts with %PDF- and has an end marker near the end
function checkPdf(buf) {
  if (!Buffer.isBuffer(buf) || !buf.length) throw new ResumeError('The file is empty.');
  if (buf.length > MAX_BYTES) throw new ResumeError('The PDF is bigger than 2 MB, which is Naukri’s limit.');
  if (buf.subarray(0, 5).toString() !== '%PDF-') throw new ResumeError('That isn’t a PDF. Upload a .pdf file.');
  if (!buf.subarray(-2048).includes('%%EOF')) throw new ResumeError('The PDF looks incomplete. Try exporting it again.');
}

function readMeta() {
  try { return JSON.parse(fs.readFileSync(META, 'utf8')); } catch { return null; }
}

/** Saves the PDF you uploaded on the dashboard. It replaces the previous one. */
function save(buf, originalName) {
  checkPdf(buf);
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const tmp = `${FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, buf, { mode: 0o600 });
  fs.renameSync(tmp, FILE);
  const meta = {
    originalName: path.basename(String(originalName || 'resume.pdf')).replace(/[^\w .()-]+/g, '_').slice(0, 120),
    size: buf.length,
    hash: sha256(buf),
    uploadedAt: new Date().toISOString(),
  };
  fs.writeFileSync(META, JSON.stringify(meta, null, 2), { mode: 0o600 });
  return meta;
}

// The backup from Render's secret files: base64 text, or a real PDF. null if there's none.
function backup() {
  const file = SECRET_FILES.find((f) => fs.existsSync(f));
  if (!file) return null;
  try {
    let buf = fs.readFileSync(file);
    if (buf.subarray(0, 5).toString() !== '%PDF-') {
      const text = buf.toString('utf8').replace(/\s+/g, '');
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) throw new ResumeError('it isn’t base64 text');
      buf = Buffer.from(text, 'base64');
    }
    checkPdf(buf);
    return { source: 'backup', path: file, buf, originalName: 'naukri-resume.pdf', size: buf.length, hash: sha256(buf), uploadedAt: null };
  } catch (err) {
    return { problem: `The backup ${path.basename(file)} on Render can’t be used: ${err.message} Copy it again with the command in the README.` };
  }
}

/**
 * The resume to upload: the dashboard's, or the backup on Render. null if there's none.
 * A dashboard PDF that changed on disk since it was uploaded isn't used.
 */
function current() {
  const meta = readMeta();
  if (fs.existsSync(FILE) && meta) {
    const buf = fs.readFileSync(FILE);
    if (sha256(buf) !== meta.hash) return { problem: 'The saved resume has changed on disk since you uploaded it. Upload it again on the dashboard.' };
    return { source: 'dashboard', path: FILE, buf, ...meta };
  }
  return backup();
}

// For the dashboard: no file contents
function info() {
  const r = current();
  if (!r) return { available: false, temporary: TEMPORARY };
  if (r.problem) return { available: false, temporary: TEMPORARY, problem: r.problem };
  const { buf, path: _p, ...rest } = r;
  let backupState = null; // only matters where uploads are lost on restart
  if (TEMPORARY) {
    const b = r.source === 'backup' ? r : backup();
    backupState = !b ? 'missing' : b.problem ? 'broken' : b.hash === r.hash ? 'same' : 'different';
  }
  return { available: true, temporary: TEMPORARY, backupState, ...rest };
}

// "Ashutosh Kumar" → "Ashutosh_Kumar"
const nameForFile = (name) => String(name || '').normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s-]+/g, '_').slice(0, 60) || 'Resume';

// DD-MM-YYYY in India time
function dateForFile(d = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric' })
    .formatToParts(d).map((p) => [p.type, p.value]));
  return `${parts.day}-${parts.month}-${parts.year}`;
}

const uploadName = (name, d = new Date()) => `${nameForFile(name)}_${dateForFile(d)}.pdf`;

/**
 * A temporary copy of the resume with today's name, e.g. Ashutosh_Kumar_09-12-2026.pdf.
 * Throws if there's no resume. Call remove() afterwards.
 */
function datedCopy(name, d = new Date()) {
  const r = current();
  if (!r) throw new ResumeError('No resume to upload. Upload your PDF on the Naukri dashboard first (on Render, also add the naukri-resume.txt backup).');
  if (r.problem) throw new ResumeError(r.problem);
  checkPdf(r.buf);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'naukri-resume-'));
  const fileName = uploadName(name, d);
  const file = path.join(dir, fileName);
  fs.writeFileSync(file, r.buf, { mode: 0o600 });
  return { path: file, fileName, hash: r.hash, source: r.source, remove: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

module.exports = { save, current, info, datedCopy, uploadName, ResumeError, FILE, MAX_BYTES };
