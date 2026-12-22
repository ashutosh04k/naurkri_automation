/**
 * naukri-chatbot.js — answers the questions in Naukri's application chat (.chatbot_Drawer).
 *
 * One question at a time: read it, work out the answer, enter it, click Save, and check that the chat moved on.
 * Without a reliable answer it stops, so the application isn't submitted.
 */
const { recordFailure, exactAnswer } = require('./failed-questions');

const DRAWER = '.chatbot_Drawer';
const MAX_QUESTIONS = 25;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const isSkip = (o) => /^skip\b/i.test(o.trim());
const asksNumber = (q) => /\bhow (many|may|much)\b|\byears? of\b|\bin (years|months|days|lakhs?|lpa)\b/i.test(q);

// What the chat is showing now. null while the page is changing.
const readChat = (page) => page.evaluate((sel) => {
  const seen = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const text = (e) => (e.innerText || '').replace(/\s+/g, ' ').trim();
  const root = [...document.querySelectorAll(sel)].find(seen);
  if (!root) return { open: false };
  const messages = [...root.querySelectorAll('.botItem .botMsg')].map(text).filter(Boolean);
  const labelOf = (i) => { const l = [...root.querySelectorAll('label')].find((x) => x.htmlFor && x.htmlFor === i.id) || i.closest('label'); return l && seen(l) ? text(l) : ''; };
  const labels = (type) => [...root.querySelectorAll(`input[type="${type}"]`)].map(labelOf).filter(Boolean);
  const radios = labels('radio');
  const boxes = labels('checkbox');
  const allChips = [...root.querySelectorAll('[class*="chip" i]')].filter((e) => !e.closest('.chipMsg') && !e.querySelector('[class*="chip" i]')).filter(seen).map(text).filter(Boolean);
  const chips = allChips.some((c) => !/^skip\b/i.test(c)) ? allChips : []; // a lone "Skip this question" sits beside a text box
  const editor = [...root.querySelectorAll('[contenteditable="true"]')].some(seen);
  const fields = [...root.querySelectorAll('input, textarea, select')].filter((e) => seen(e) && !/^(radio|checkbox|file|hidden)$/.test(e.type)).length;
  const kind = radios.length ? 'radio' : boxes.length ? 'checkbox' : chips.length ? 'chip' : fields ? 'other' : editor ? 'text' : 'none';
  return { open: true, count: messages.length, question: messages[messages.length - 1] || '', kind, options: kind === 'radio' ? radios : kind === 'checkbox' ? boxes : kind === 'chip' ? chips : allChips.slice(0, 1) };
}, DRAWER).catch(() => null);

const isChatOpen = async (page) => Boolean((await readChat(page))?.open);

async function waitFor(check, ms) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v || Date.now() >= end) return v;
    await sleep(300);
  }
}

// Works out what to enter: a list of options, or [text]. null if there's no reliable answer.
async function chooseAnswer(chat, resolve) {
  const { question, options, kind } = chat;
  const saved = exactAnswer(question);
  if (saved !== undefined) {
    const values = (Array.isArray(saved) ? saved : [saved]).map((v) => String(v).trim()).filter(Boolean);
    const picked = values.map((v) => options.find((o) => clean(o) === clean(v)));
    if (picked.length && picked.every(Boolean)) return kind === 'checkbox' ? [...new Set(picked)] : [picked[0]];
    if (kind === 'text' && values.length) return [values.join(', ')];
    // The options have changed since you answered: work it out again
  }
  // "Skip this question" is only used if you chose it yourself
  const usable = options.filter((o) => !isSkip(o));
  if (kind !== 'text' && !usable.length) return null;
  const answer = await resolve({ question, options: usable, inputType: kind !== 'text' ? kind : asksNumber(question) ? 'number' : 'text' });
  return answer == null ? null : [answer];
}

// Enters the answer and clicks Save. Returns '' if that worked, or what went wrong.
async function enterAnswer(page, chat, values) {
  const root = page.locator(DRAWER).filter({ visible: true }).first();
  const byChip = chat.kind === 'chip' || (chat.kind === 'text' && chat.options.includes(values[0])); // the skip button beside a text box
  if (chat.kind === 'text' && !byChip) {
    const box = root.locator('[contenteditable="true"]').first();
    await box.click();
    await box.fill('');
    await box.pressSequentially(values[0], { delay: 15 });
  } else {
    const missing = await root.evaluate((el, { values: want, kind }) => {
      const text = (e) => (e.innerText || '').replace(/\s+/g, ' ').trim();
      for (const v of want) {
        if (kind === 'chip') {
          const chip = [...el.querySelectorAll('[class*="chip" i]')].filter((e) => !e.closest('.chipMsg') && !e.querySelector('[class*="chip" i]')).find((e) => text(e) === v);
          if (!chip) return v;
          chip.click();
          continue;
        }
        const input = [...el.querySelectorAll(`input[type="${kind}"]`)].find((i) => {
          const l = [...el.querySelectorAll('label')].find((x) => x.htmlFor && x.htmlFor === i.id) || i.closest('label');
          return l && text(l) === v;
        });
        if (!input) return v;
        const label = [...el.querySelectorAll('label')].find((x) => x.htmlFor && x.htmlFor === input.id) || input;
        if (!input.checked) label.click();
        if (!input.checked) return v;
      }
      return null;
    }, { values, kind: byChip ? 'chip' : chat.kind });
    if (missing) return `couldn’t select “${missing}”`;
  }
  const moved = async () => { const n = await readChat(page); return n && (!n.open || n.count > chat.count); };
  const save = root.locator('.send:not(.disabled) .sendMsg').first();
  const ready = await waitFor(async () => (await save.isVisible().catch(() => false)) || (byChip && (await moved())), 4000);
  if (!ready) return 'the Save button stayed off';
  if (await save.isVisible().catch(() => false)) await save.click({ timeout: 4000 }).catch(() => {});
  return (await waitFor(moved, 10000)) ? '' : 'the chat didn’t move on after Save';
}

/**
 * Returns true (applied), false (stuck), or 'needs-answer' (stopped without submitting).
 * resolve: naukri-form-ai's resolveAnswer. isApplied: checks the page behind the chat.
 */
async function answerChat(page, { resolve, isApplied, log, job }) {
  const asked = new Map();
  const stop = (chat, reason, detail) => {
    recordFailure({ question: chat.question || '(no question shown)', options: chat.options || [], kind: chat.kind, reason, detail, job });
    if (reason === 'needs-answer') {
      log(`  NEEDS YOUR ANSWER: "${chat.question.slice(0, 160)}" — not submitting this application`);
      return 'needs-answer';
    }
    log(`  [Chat]: stopped at "${chat.question.slice(0, 160)}" — ${detail}`);
    return false;
  };

  for (let i = 0; i < MAX_QUESTIONS; i++) {
    // Wait for the next question's controls, or for the chat to close
    let chat = null;
    await waitFor(async () => { chat = await readChat(page); return chat && (!chat.open || (chat.question && chat.kind !== 'none')); }, 12000);
    if (!chat || !chat.open) {
      const done = await waitFor(() => isApplied().catch(() => false), 10000);
      if (!done) log('  [Chat]: closed without a confirmation from Naukri');
      return Boolean(done);
    }
    if (chat.kind === 'none') {
      if (/thank you|successfully|submitted/i.test(chat.question) && i > 0 && await waitFor(async () => !(await isChatOpen(page)) && isApplied().catch(() => false), 10000)) return true;
      return stop(chat, 'unknown-form', 'the bot found nothing to answer with');
    }
    if (chat.kind === 'other') return stop(chat, 'unknown-form', 'this kind of field isn’t supported yet');

    const times = (asked.get(chat.question) || 0) + 1;
    asked.set(chat.question, times);
    log(`  [Chat ${i + 1}]: "${chat.question.slice(0, 160)}"${chat.options.length ? ` [${chat.options.join(' | ').slice(0, 200)}]` : ''}`);
    if (times > 1) return stop(chat, 'not-saved', 'Naukri asked again, so it didn’t accept the answer');

    const values = await chooseAnswer(chat, resolve);
    if (!values) return stop(chat, 'needs-answer', '');
    log(`  [Chat ${i + 1}]: answering "${values.join(' | ')}"`);
    const problem = await enterAnswer(page, chat, values).catch((err) => String(err.message).split('\n')[0]);
    if (problem) return stop(chat, 'not-saved', `${problem} (answer: ${values.join(' | ')})`);
  }
  log(`  [Chat]: more than ${MAX_QUESTIONS} questions, stopping`);
  return false;
}

module.exports = { answerChat, isChatOpen, readChat };
