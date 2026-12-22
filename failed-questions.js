/**
 * failed-questions.js — the application questions that stopped Auto-Apply, and your saved answers.
 *
 *  failed-questions.json : question, options, why it stopped, and the jobs it stopped (written by the bot)
 *  custom-answers.json   : your answers, used by naukri-form-ai.js on the next run
 *
 * Reasons: needs-answer (only you can answer) | not-saved (Naukri didn't accept the answer) | unknown-form (the bot can't fill it in)
 */
const fs = require('fs');
const path = require('path');

const FAILED_FILE = path.join(__dirname, 'failed-questions.json');
const ANSWERS_FILE = path.join(__dirname, 'custom-answers.json');
const ANSWERS_SECRET = '/etc/secrets/custom-answers.json'; // Render: used when there's no file here
const HISTORY_FILE = path.join(__dirname, 'qa-history.json');
const MAX_QUESTION = 1000;
const MAX_ANSWER = 500;

const clean = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const readObject = (file) => { try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); return isObject(j) ? j : {}; } catch { return {}; } };
function writeJson(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

const loadAnswers = () => readObject(fs.existsSync(ANSWERS_FILE) ? ANSWERS_FILE : ANSWERS_SECRET);

/** Your saved answer to exactly this question, or undefined. */
function exactAnswer(question) {
  const q = clean(question);
  const hit = q && Object.entries(loadAnswers()).find(([k]) => clean(k) === q);
  return hit ? hit[1] : undefined;
}

/** Records a question that stopped an application. Never throws: this must not break a run. */
function recordFailure({ question, options = [], kind = 'text', reason, detail = '', job = {} }) {
  try {
    const text = String(question || '').trim().slice(0, MAX_QUESTION);
    const key = clean(text);
    if (!key) return;
    const store = readObject(FAILED_FILE);
    const now = new Date().toISOString();
    const e = store[key] || { question: text, options: [], jobs: [], firstSeen: now };
    Object.assign(e, { kind, reason, detail: String(detail).slice(0, 300), lastSeen: now });
    if (options.length) e.options = options.slice(0, 60);
    if (job.url) {
      // One entry per job, newest first: the same job comes up again on every run
      e.jobs = [{ url: job.url, title: job.title || '', company: job.company || '', at: now }, ...e.jobs.filter((j) => j.url !== job.url)].slice(0, 200);
    }
    store[key] = e;
    writeJson(FAILED_FILE, store);
  } catch {}
}

/** Everything the "Questions to answer" page shows. */
function list() {
  const answers = loadAnswers();
  const answered = new Set(Object.keys(answers).map(clean));
  const failed = readObject(FAILED_FILE);
  const needs = [];
  const problems = [];
  for (const [key, e] of Object.entries(failed)) {
    const item = { ...e, count: e.jobs.length || 1, jobs: e.jobs.slice(0, 5) };
    if (e.reason !== 'needs-answer') problems.push({ ...item, saved: answered.has(key) });
    else if (!answered.has(key)) needs.push(item);
  }
  // Earlier runs only counted these, and sometimes stored an option in place of the question: leave those out
  for (const [key, h] of Object.entries(readObject(HISTORY_FILE))) {
    if (failed[key] || answered.has(key) || h.lastSource !== 'unanswered') continue;
    const options = h.options || [];
    if (options.some((o) => clean(o) === key) || key.split(' ').length < 4 || key.startsWith('ieil has taken')) continue; // IEIL: Naukri's legal notice
    needs.push({ question: h.question, options, kind: options.every((o) => /^skip\b/i.test(o)) ? 'text' : h.inputType, reason: 'needs-answer', count: h.sources.unanswered || 1, jobs: [], earlier: true, firstSeen: h.firstSeen, lastSeen: h.lastSeen });
  }
  const order = (a, b) => b.count - a.count || String(b.lastSeen).localeCompare(String(a.lastSeen));
  return {
    needs: needs.sort(order),
    problems: problems.sort(order),
    saved: Object.entries(answers).map(([question, answer]) => ({ question, answer, options: failed[clean(question)]?.options || [], kind: failed[clean(question)]?.kind || 'text' })),
  };
}

/** Saves your answer (text, or a list for tick boxes). An empty answer removes it. */
function saveAnswer(question, answer) {
  const text = typeof question === 'string' ? question.trim() : '';
  if (!clean(text) || text.length > MAX_QUESTION) throw new Error('That question can’t be saved.');
  const values = (Array.isArray(answer) ? answer : [answer]).map((v) => String(v ?? '').trim()).filter(Boolean);
  if (values.some((v) => v.length > MAX_ANSWER)) throw new Error(`Keep the answer under ${MAX_ANSWER} characters.`);
  if (fs.existsSync(ANSWERS_FILE)) {
    // Don't overwrite a file we can't read, e.g. after a hand edit
    try { if (!isObject(JSON.parse(fs.readFileSync(ANSWERS_FILE, 'utf8')))) throw new Error(); } catch { throw new Error('custom-answers.json can’t be read, so nothing was saved. Fix or remove that file first.'); }
  }
  const key = clean(text);
  const answers = Object.fromEntries(Object.entries(loadAnswers()).filter(([k]) => clean(k) !== key));
  if (values.length) answers[text] = Array.isArray(answer) && values.length > 1 ? values : values[0];
  writeJson(ANSWERS_FILE, answers);
}

module.exports = { recordFailure, list, saveAnswer, exactAnswer, loadAnswers };
