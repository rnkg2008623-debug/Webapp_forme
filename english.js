// English(ネオンのときだけ): 単語を CSV(English, meaning)で取り込んで、取り込みごとに「ボックス」(ラベルと日時つき)に分ける。
// ボックスを選ぶと、カードのクイズ(中央に問題、下に4択)で復習できる。単語ごとに、答えた回数・正解数・正解率を記録して、Statistic で見られる。
// 背景はWebGPU(白黒のゴシックの大聖堂)。データは、このブラウザに、アカウントごとに保存する。
import { createGpuView } from './gpu-view.js?v=134';
import { WGSL } from './physics-bg.js?v=134';
import { t, getLang } from './i18n.js?v=134';
import { readSafe, writeSafe, restoreFromCloud } from './safe-store.js?v=134';

const host = document.getElementById('english-view');
const stage = document.getElementById('english-stage');
const $ = id => document.getElementById(id);
const rid = () => Math.random().toString(36).slice(2, 9);
const MAX_WORDS_BOX = 3000, MAX_BOXES = 200, MAX_LEN = 120;
const LOCALES = { ja: 'ja-JP', en: 'en-GB', zh: 'zh-CN' };
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const shuffle = a => { const x = [...a]; for (let i = x.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [x[i], x[j]] = [x[j], x[i]]; } return x; };

// ---- CSV ----
// 1行に「English, meaning」。区切りは、カンマ / タブ / セミコロン。"" で囲めば、中にカンマや改行を入れられる
export function parseCsv(text) {
  const src = String(text).replace(/^﻿/, '');
  const first = src.split(/\r?\n/).find(l => l.trim()) || '';
  const delim = first.includes('\t') ? '\t' : (first.match(/,/g) || []).length >= (first.match(/;/g) || []).length ? ',' : ';';
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q) { if (c === '"') { if (src[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"' && cell === '') q = true;
    else if (c === delim) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && src[i + 1] === '\n') i++; row.push(cell); cell = ''; rows.push(row); row = []; }
    else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.map(r => r.map(x => x.trim())).filter(r => r.some(x => x));
}
const HEADER_EN = /^(english|word|words|term|terms|en|vocab|front|question|q|問題|表|単語|英語)$/i, HEADER_MEAN = /^(meaning|meanings|japanese|translation|definition|means|back|answer|a|答え|裏|ja|意味|日本語|訳)$/i;
export function wordsFromCsv(text) {
  let rows = parseCsv(text), skipped = 0, header = false;
  if (rows.length && HEADER_EN.test(rows[0][0] || '') && HEADER_MEAN.test(rows[0][1] || '')) { rows = rows.slice(1); header = true; }
  const seen = new Set(), words = [];
  for (const r of rows) {
    const en = (r[0] || '').slice(0, MAX_LEN), mean = (r[1] || '').slice(0, MAX_LEN);
    if (!en || !mean) { skipped++; continue; }
    const k = `${en.toLowerCase()}\u0001${mean}`; if (seen.has(k)) { skipped++; continue; } seen.add(k);
    words.push({ id: rid(), en, mean, n: 0, ok: 0, last: 0, streak: 0 });
  }
  return { words, skipped, header };
}

// ---- データ ----
let uid = '';
// 構造: セクション(自分で作れる。最初は English)→ ボックス → 単語。いまのセクションの箱は、data.boxes で読み書きする
const store = { sections: [], cur: '' };
const sec = () => store.sections.find(x => x.id === store.cur) || store.sections[0];
const data = { get boxes() { return sec().boxes; }, set boxes(v) { sec().boxes = v; } };
const MAX_SECTIONS = 30;
const key = () => `eng:v1:${uid}`;
const cleanBoxes = list => (Array.isArray(list) ? list : []).slice(0, MAX_BOXES).map(b => ({
  id: String(b.id || rid()), title: String(b.title || '').slice(0, 60), label: String(b.label || '').slice(0, 40), at: Number(b.at) || Date.now(),
  words: (Array.isArray(b.words) ? b.words : []).slice(0, MAX_WORDS_BOX).map(w => ({ id: String(w.id || rid()), en: String(w.en || '').slice(0, MAX_LEN), mean: String(w.mean || '').slice(0, MAX_LEN),
    n: Math.max(0, Math.floor(+w.n) || 0), ok: Math.max(0, Math.min(Math.floor(+w.n) || 0, Math.floor(+w.ok) || 0)), last: Number(w.last) || 0, streak: Math.max(0, Math.floor(+w.streak) || 0) })).filter(w => w.en && w.mean) }));
const emptyEg = d => !(Array.isArray(d.sections) && d.sections.some(x => x && Array.isArray(x.boxes) && x.boxes.length)) && !(Array.isArray(d.boxes) && d.boxes.length);
function load() {
  let secs = [], cur = '';
  try {
    const d = readSafe(key(), emptyEg);
    if (d && Array.isArray(d.sections)) { secs = d.sections.slice(0, MAX_SECTIONS).map(x => ({ id: String(x.id || rid()), name: String(x.name || '').slice(0, 30) || 'FlashCard', boxes: cleanBoxes(x.boxes) })); cur = d.cur; }
    else if (d && Array.isArray(d.boxes)) secs = [{ id: rid(), name: 'English', boxes: cleanBoxes(d.boxes) }];   // 前の形(セクションなし)→ English セクションへ
  } catch { /* 無視 */ }
  if (!secs.length) secs = [{ id: rid(), name: 'English', boxes: [] }];
  store.sections = secs; store.cur = secs.some(x => x.id === cur) ? cur : secs[0].id;
}
const save = () => writeSafe(key(), { v: 2, sections: store.sections, cur: store.cur }, { cloud: 'flashcard', uid });
const allWords = () => data.boxes.flatMap(b => b.words);
const acc = w => (w.n ? w.ok / w.n : null);
const pct = v => (v === null ? '–' : `${Math.round(v * 100)}%`);
const fmtDT = ms => new Intl.DateTimeFormat(LOCALES[getLang()] || 'en-GB', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(ms));
const fmtD = ms => (ms ? new Intl.DateTimeFormat(LOCALES[getLang()] || 'en-GB', { month: 'short', day: 'numeric' }).format(new Date(ms)) : '–');
const sum = (arr, f) => arr.reduce((s, x) => s + f(x), 0);
const boxName = b => b.title || b.label || t('eg.noLabel');
const boxStat = b => { const n = sum(b.words, w => w.n), ok = sum(b.words, w => w.ok); return { n, ok, acc: n ? ok / n : null, seen: b.words.filter(w => w.n).length, mastered: b.words.filter(w => w.n >= 3 && w.ok / w.n >= 0.8).length }; };

// ---- 状態 ----
let tab = 'boxes', setupId = '', quiz = null, statBox = 'all', statSort = 'acc', statDir = 1, statQ = '', statShow = 100, impText = '', impLabel = '', impTitle = '', impMsg = '';
const sparkle = '<svg class="eg-spark" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 0l2.2 8.800L24 12l-9.800 3.200L12 24l-2.200-8.800L0 12l9.800-3.200z"/></svg>';

// ---- クイズ ----
function buildQuestion(w, dir, box) {
  const text = (x, d) => (d === 'en2m' ? x.mean : x.en);
  const ans = text(w, dir), seen = new Set([ans]), picks = [];
  const pool = [...shuffle(box.words.filter(x => x.id !== w.id)), ...shuffle(allWords().filter(x => x.id !== w.id && !box.words.includes(x)))];
  for (const x of pool) { const s = text(x, dir); if (seen.has(s)) continue; seen.add(s); picks.push(s); if (picks.length === 3) break; }
  return { id: w.id, dir, ask: dir === 'en2m' ? w.en : w.mean, ans, choices: shuffle([ans, ...picks]), picked: -1 };
}
function startQuiz(boxId, opt) {
  const box = data.boxes.find(b => b.id === boxId); if (!box) return;
  let list = box.words;
  if (opt.mode === 'weak') { const weak = list.filter(w => w.n < 3 || w.ok / w.n < 0.7); if (weak.length) list = weak; }
  list = shuffle(list); if (opt.count > 0) list = list.slice(0, opt.count);
  const qs = list.map(w => buildQuestion(w, opt.dir === 'mixed' ? (Math.random() < 0.5 ? 'en2m' : 'm2en') : opt.dir, box));
  quiz = { boxId, qs, i: 0, correct: 0, missed: [], done: false };
  setupId = ''; render();
}
function answer(k) {
  const q = quiz.qs[quiz.i]; if (!q || q.picked >= 0 || k < 0 || k >= q.choices.length) return;
  q.picked = k;
  const w = data.boxes.find(b => b.id === quiz.boxId)?.words.find(x => x.id === q.id);
  const right = q.choices[k] === q.ans;
  if (w) { w.n++; w.last = Date.now(); if (right) { w.ok++; w.streak++; } else w.streak = 0; save(); }
  if (right) quiz.correct++; else quiz.missed.push({ ask: q.ask, ans: q.ans, picked: q.choices[k] });
  render();
  if (right) setTimeout(() => { if (quiz && quiz.qs[quiz.i] === q && !quiz.done) nextQ(); }, 450);   // 正解は、「正解」の表示だけで、すぐ次の問題へ
}
function nextQ() {
  if (!quiz) return;
  const q = quiz.qs[quiz.i]; if (!q || q.picked < 0) return;
  if (quiz.i + 1 >= quiz.qs.length) quiz.done = true; else quiz.i++;
  render();
}

// ---- 描画 ----
const tabsHtml = () => `<div class="eg-tabs" role="tablist">${[['boxes', t('eg.tabBoxes')], ['import', t('eg.tabImport')], ['stats', t('eg.tabStats')]].map(([k, l]) => `<button type="button" role="tab" data-tab="${k}" class="${tab === k && !quiz ? 'on' : ''}">${esc(l)}</button>`).join('')}</div>`;
function secBarHtml() {
  if (quiz) return '';
  const btns = store.sections.map(x => `<button type="button" class="eg-sec${x.id === store.cur ? ' on' : ''}" data-sec="${x.id}" title="${esc(t('eg.renameSecHint'))}"><span>${esc(x.name)}</span></button>`).join('');
  return `<div class="eg-secs" role="tablist" aria-label="${esc(t('eg.sections'))}">${btns}<button type="button" class="eg-sec add" data-addsec aria-label="${esc(t('eg.addSection'))}" title="${esc(t('eg.addSection'))}">+</button>${store.sections.length > 1 ? `<button type="button" class="eg-secdel" data-delsec title="${esc(t('eg.deleteSection'))}">${esc(t('eg.deleteSection'))}</button>` : ''}</div>`;
}
function boxesHtml() {
  if (!data.boxes.length) return `<div class="eg-empty"><p>${esc(t('eg.noBoxes'))}</p><button type="button" class="eg-pill solid" data-tab="import">${esc(t('eg.goImport'))}</button></div>`;
  const list = [...data.boxes].sort((a, b) => b.at - a.at);
  let lastDay = '';
  return list.map(b => {
    const day = new Intl.DateTimeFormat(LOCALES[getLang()] || 'en-GB', { year: 'numeric', month: 'long', day: 'numeric' }).format(new Date(b.at)), s = boxStat(b);
    const head = day !== lastDay ? `<h3 class="eg-day">${esc(day)}</h3>` : ''; lastDay = day;
    return `${head}<article class="eg-box" data-box="${b.id}"><div class="eg-boxtop"><h4 title="${esc(t('eg.renameHint'))}" data-rename="${b.id}">${esc(boxName(b))}${b.title && b.label ? ` <span class="eg-chip">${esc(b.label)}</span>` : ''}</h4><time>${esc(fmtDT(b.at))}</time></div>
      <div class="eg-boxnums"><span><b>${b.words.length}</b>${esc(t('eg.words'))}</span><span><b>${pct(s.acc)}</b>${esc(t('eg.accuracy'))}</span><span><b>${s.mastered}</b>${esc(t('eg.mastered'))}</span><span><b>${fmtN(s.n)}</b>${esc(t('eg.answers'))}</span></div>
      <div class="eg-bar"><i style="width:${b.words.length ? s.mastered / b.words.length * 100 : 0}%"></i></div>
      <div class="eg-boxbtns"><button type="button" class="eg-pill solid sm" data-study="${b.id}" ${b.words.length >= 2 ? '' : 'disabled'}>${esc(t('eg.study'))}</button><button type="button" class="eg-pill sm" data-resetbox="${b.id}">${esc(t('eg.resetStats'))}</button><button type="button" class="eg-pill sm danger" data-delbox="${b.id}">${esc(t('eg.deleteBox'))}</button></div></article>`;
  }).join('');
}
const fmtN = n => Number(n).toLocaleString();
function setupHtml() {
  const b = data.boxes.find(x => x.id === setupId); if (!b) return '';
  const sel = (id, opts, cur) => `<select id="${id}">${opts.map(([v, l]) => `<option value="${v}" ${String(v) === String(cur) ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
  return `<div class="eg-setup"><h3>${esc(boxName(b))} <small>${b.words.length} ${esc(t('eg.words'))}</small></h3>
    <label>${esc(t('eg.dir'))}${sel('eg-dir', [['en2m', t('eg.dirEn')], ['m2en', t('eg.dirMean')], ['mixed', t('eg.dirMixed')]], 'en2m')}</label>
    <label>${esc(t('eg.mode'))}${sel('eg-mode', [['all', t('eg.modeAll')], ['weak', t('eg.modeWeak')]], 'all')}</label>
    <label>${esc(t('eg.count'))}${sel('eg-count', [[10, '10'], [20, '20'], [50, '50'], [0, t('eg.countAll')]], Math.min(20, b.words.length) === b.words.length ? 0 : 20)}</label>
    <div class="eg-btns"><button type="button" class="eg-pill solid" data-start="${b.id}">${esc(t('eg.start'))}</button><button type="button" class="eg-pill" data-cancel>${esc(t('eg.cancel'))}</button></div></div>`;
}
function quizHtml() {
  if (quiz.done) {
    const n = quiz.qs.length, rate = n ? Math.round(quiz.correct / n * 100) : 0;
    const missed = quiz.missed.length ? `<h4>${esc(t('eg.missed'))}</h4><ul class="eg-missed">${quiz.missed.map(m => `<li><b>${esc(m.ask)}</b><span>${esc(m.ans)}</span><em>${esc(m.picked)}</em></li>`).join('')}</ul>` : `<p class="eg-perfect">${esc(t('eg.perfect'))}</p>`;
    return `<div class="eg-result"><h3>${esc(t('eg.result'))}</h3><div class="eg-score"><b>${quiz.correct}</b> / ${n}<small>${rate}%</small></div>${missed}<div class="eg-btns"><button type="button" class="eg-pill solid" data-retry>${esc(t('eg.retry'))}</button><button type="button" class="eg-pill" data-quit>${esc(t('eg.backBoxes'))}</button></div></div>`;
  }
  const q = quiz.qs[quiz.i], answered = q.picked >= 0, w = data.boxes.find(b => b.id === quiz.boxId)?.words.find(x => x.id === q.id);
  const choices = q.choices.map((c, k) => { const cls = !answered ? '' : c === q.ans ? ' right' : k === q.picked ? ' wrong' : ' dim'; return `<button type="button" class="eg-choice${cls}" data-pick="${k}" ${answered ? 'disabled' : ''}><kbd>${k + 1}</kbd><span>${esc(c)}</span></button>`; }).join('');
  const right = answered && q.choices[q.picked] === q.ans;
  const fb = answered && !right ? `<p class="eg-fb ng">${esc(t('eg.wrong', { a: q.ans }))}${w ? ` <small>${esc(t('eg.wordStat', { n: w.n, a: pct(acc(w)) }))}</small>` : ''}</p>` : '';
  return `<div class="eg-quizbar"><button type="button" class="eg-pill sm" data-quit>${esc(t('eg.quit'))}</button><div class="eg-prog"><i style="width:${(quiz.i + (answered ? 1 : 0)) / quiz.qs.length * 100}%"></i></div><span>${right ? `<b class="eg-ok">${esc(t('eg.right'))}</b> ` : ''}${quiz.i + 1} / ${quiz.qs.length} · ${quiz.correct} ✓</span></div>
    <div class="eg-card" data-dir="${q.dir}"><small>${esc(q.dir === 'en2m' ? t('eg.askEn') : t('eg.askMean'))}</small><div class="eg-q">${esc(q.ask)}</div></div>
    ${fb}<div class="eg-choices">${choices}</div>
    <div class="eg-next">${answered && !right ? `<button type="button" class="eg-pill solid" data-next>${esc(quiz.i + 1 >= quiz.qs.length ? t('eg.finish') : t('eg.next'))} <kbd>Enter</kbd></button>` : right ? '' : `<span class="eg-hint">${esc(t('eg.keyHint'))}</span>`}</div>`;
}
function importHtml() {
  return `<div class="eg-import"><h3>${esc(t('eg.importTitle'))}</h3><p class="eg-note">${esc(t('eg.importNote'))}</p>
    <pre class="eg-sample">English,meaning\nabandon,見捨てる\nambiguous,あいまいな</pre>
    <label class="eg-f"><span>${esc(t('eg.boxTitle'))}</span><input id="eg-title" maxlength="60" value="${esc(impTitle)}" placeholder="${esc(t('eg.titlePh'))}"></label>
    <label class="eg-f"><span>${esc(t('eg.label'))}</span><input id="eg-label" maxlength="40" value="${esc(impLabel)}" placeholder="${esc(t('eg.labelPh'))}"></label>
    <label class="eg-f"><span>${esc(t('eg.paste'))}</span><textarea id="eg-text" rows="9" placeholder="English,meaning">${esc(impText)}</textarea></label>
    <div class="eg-btns"><label class="eg-pill file">${esc(t('eg.chooseFile'))}<input id="eg-file" type="file" accept=".csv,.tsv,.txt,text/csv,text/plain" hidden></label><button type="button" class="eg-pill solid" id="eg-import">${esc(t('eg.import'))}</button></div>
    <p class="eg-preview" id="eg-preview"></p><p class="eg-msg" id="eg-msg" role="status" ${impMsg ? '' : 'hidden'}>${esc(impMsg)}</p></div>`;
}
function statsHtml() {
  const words = statBox === 'all' ? allWords() : (data.boxes.find(b => b.id === statBox)?.words || []);
  const n = sum(words, w => w.n), ok = sum(words, w => w.ok), seen = words.filter(w => w.n).length, mastered = words.filter(w => w.n >= 3 && w.ok / w.n >= 0.8).length;
  const q = statQ.trim().toLowerCase();
  let rows = words.map(w => ({ w, box: data.boxes.find(b => b.words.includes(w)) })).filter(r => !q || r.w.en.toLowerCase().includes(q) || r.w.mean.toLowerCase().includes(q));
  const val = { acc: r => (acc(r.w) === null ? 2 : acc(r.w)), n: r => r.w.n, ok: r => r.w.ok, wrong: r => r.w.n - r.w.ok, en: r => r.w.en.toLowerCase(), last: r => r.w.last }[statSort];
  rows.sort((a, b) => { const x = val(a), y = val(b); return (x < y ? -1 : x > y ? 1 : 0) * statDir; });
  const shown = rows.slice(0, statShow);
  const th = (k, l) => `<th><button type="button" data-sort="${k}" class="${statSort === k ? 'on' : ''}">${esc(l)}${statSort === k ? (statDir > 0 ? ' ▲' : ' ▼') : ''}</button></th>`;
  const boxRows = [...data.boxes].sort((a, b) => b.at - a.at).map(b => { const s = boxStat(b); return `<tr><td>${esc(boxName(b))}${b.title && b.label ? ` <span class="eg-chip">${esc(b.label)}</span>` : ''}</td><td>${esc(fmtD(b.at))}</td><td>${b.words.length}</td><td>${s.n}</td><td>${pct(s.acc)}</td><td>${s.mastered}</td></tr>`; }).join('');
  return `<div class="eg-stats"><div class="eg-cards"><div><b>${fmtN(words.length)}</b><span>${esc(t('eg.words'))}</span></div><div><b>${fmtN(seen)}</b><span>${esc(t('eg.seen'))}</span></div><div><b>${fmtN(n)}</b><span>${esc(t('eg.answers'))}</span></div><div><b>${pct(n ? ok / n : null)}</b><span>${esc(t('eg.accuracy'))}</span></div><div><b>${fmtN(mastered)}</b><span>${esc(t('eg.mastered'))}</span></div></div>
    <p class="eg-note">${esc(t('eg.masteredNote'))}</p>
    ${data.boxes.length ? `<h3>${esc(t('eg.perBox'))}</h3><div class="eg-tablewrap"><table class="eg-table"><thead><tr><th>${esc(t('eg.boxTitle'))}</th><th>${esc(t('eg.importedAt'))}</th><th>${esc(t('eg.words'))}</th><th>${esc(t('eg.answers'))}</th><th>${esc(t('eg.accuracy'))}</th><th>${esc(t('eg.mastered'))}</th></tr></thead><tbody>${boxRows}</tbody></table></div>` : ''}
    <h3>${esc(t('eg.perWord'))}</h3><div class="eg-filters"><select id="eg-statbox"><option value="all">${esc(t('eg.allBoxes'))}</option>${[...data.boxes].sort((a, b) => b.at - a.at).map(b => `<option value="${b.id}" ${b.id === statBox ? 'selected' : ''}>${esc(boxName(b))} · ${esc(fmtD(b.at))}</option>`).join('')}</select><input id="eg-statq" type="search" value="${esc(statQ)}" placeholder="${esc(t('eg.search'))}"></div>
    <div class="eg-tablewrap"><table class="eg-table words"><thead><tr>${th('en', t('eg.front'))}<th>${esc(t('eg.meaning'))}</th>${th('n', t('eg.answers'))}${th('ok', t('eg.correct'))}${th('wrong', t('eg.incorrect'))}${th('acc', t('eg.accuracy'))}${th('last', t('eg.lastAns'))}</tr></thead><tbody>${shown.map(({ w }) => { const a = acc(w); return `<tr><td class="en">${esc(w.en)}</td><td>${esc(w.mean)}</td><td>${w.n}</td><td>${w.ok}</td><td>${w.n - w.ok}</td><td class="accell"><span class="eg-mini"><i style="width:${a === null ? 0 : a * 100}%" class="${a !== null && a < 0.7 ? 'low' : ''}"></i></span>${pct(a)}</td><td>${esc(fmtD(w.last))}</td></tr>`; }).join('') || `<tr><td colspan="7" class="none">${esc(t('eg.noWords'))}</td></tr>`}</tbody></table></div>
    ${rows.length > shown.length ? `<div class="eg-btns"><button type="button" class="eg-pill sm" data-more>${esc(t('eg.more', { n: rows.length - shown.length }))}</button></div>` : ''}</div>`;
}
function render() {
  const keepScroll = stage.scrollTop;
  let body;
  if (quiz) body = quizHtml(); else if (setupId) body = setupHtml(); else body = tab === 'boxes' ? boxesHtml() : tab === 'import' ? importHtml() : statsHtml();
  stage.innerHTML = `<div class="eg-page"><header class="eg-head">${sparkle}<div><h2>Flash<em>Card</em></h2><p>${esc(t('eg.sub'))}</p></div>${tabsHtml()}</header>${secBarHtml()}${body}</div>`;
  stage.scrollTop = keepScroll;
  if (tab === 'import' && !quiz && !setupId) updatePreview();
}
function updatePreview() {
  const ta = $('eg-text'), pv = $('eg-preview'); if (!ta || !pv) return;
  const r = wordsFromCsv(ta.value);
  pv.textContent = ta.value.trim() ? t('eg.found', { n: r.words.length, s: r.skipped }) : '';
}
async function readFile(file) {
  const buf = await file.arrayBuffer();
  let s = new TextDecoder('utf-8').decode(buf);
  if (s.includes('�')) { try { s = new TextDecoder('shift_jis').decode(buf); } catch { /* そのまま */ } }   // Excel の日本語CSV(Shift-JIS)
  return s;
}

function wire() {
  stage.addEventListener('click', e => {
    const q = sel => e.target.closest(sel);
    let x;
    if ((x = q('[data-sec]'))) {
      if (e.detail >= 2) { const sc = store.sections.find(z => z.id === x.dataset.sec); const v = (prompt(t('eg.renameSection'), sc?.name || '') ?? '').trim().slice(0, 30); if (sc && v) { sc.name = v; save(); render(); } return; }
      if (x.dataset.sec !== store.cur) { store.cur = x.dataset.sec; statBox = 'all'; statQ = ''; statShow = 100; impText = ''; impLabel = ''; impTitle = ''; setupId = ''; save(); render(); } return;
    }
    if (q('[data-addsec]')) {
      if (store.sections.length >= MAX_SECTIONS) return;
      const v = (prompt(t('eg.newSection'), '') ?? '').trim().slice(0, 30); if (!v) return;
      const n = { id: rid(), name: v, boxes: [] }; store.sections.push(n); store.cur = n.id; statBox = 'all'; statQ = ''; tab = 'boxes'; setupId = ''; save(); render(); return;
    }
    if (q('[data-delsec]')) { if (store.sections.length > 1 && confirm(t('eg.confirmDelSection', { n: sec().name }))) { store.sections = store.sections.filter(z => z.id !== store.cur); store.cur = store.sections[0].id; statBox = 'all'; setupId = ''; tab = 'boxes'; save(); render(); } return; }
    if ((x = q('[data-tab]'))) { tab = x.dataset.tab; quiz = null; setupId = ''; impMsg = ''; render(); return; }
    if ((x = q('[data-study]'))) { setupId = x.dataset.study; render(); return; }
    if ((x = q('[data-start]'))) { const o = { dir: $('eg-dir').value, mode: $('eg-mode').value, count: Number($('eg-count').value) }; startQuiz(x.dataset.start, o); if (quiz) quiz.opt = o; return; }
    if (q('[data-cancel]')) { setupId = ''; render(); return; }
    if ((x = q('[data-pick]'))) { answer(Number(x.dataset.pick)); return; }
    if (q('[data-next]')) { nextQ(); return; }
    if (q('[data-quit]')) { quiz = null; setupId = ''; render(); return; }
    if (q('[data-retry]')) { const b = quiz.boxId, o = quiz.opt || { dir: 'en2m', mode: 'all', count: 20 }; startQuiz(b, o); quiz.opt = o; return; }
    if ((x = q('[data-delbox]'))) { if (confirm(t('eg.confirmDel'))) { data.boxes = data.boxes.filter(b => b.id !== x.dataset.delbox); save(); render(); } return; }
    if ((x = q('[data-resetbox]'))) { if (confirm(t('eg.confirmReset'))) { const b = data.boxes.find(b2 => b2.id === x.dataset.resetbox); b?.words.forEach(w => { w.n = 0; w.ok = 0; w.last = 0; w.streak = 0; }); save(); render(); } return; }
    if ((x = q('[data-rename]'))) { if (e.detail >= 2) { const b = data.boxes.find(b2 => b2.id === x.dataset.rename); const v = (prompt(t('eg.renamePrompt'), b ? boxName(b) : '') ?? '').trim().slice(0, 60); if (b && v) { b.title = v; save(); render(); } } return; }
    if ((x = q('[data-sort]'))) { const k = x.dataset.sort; if (statSort === k) statDir = -statDir; else { statSort = k; statDir = k === 'en' ? 1 : (k === 'acc' ? 1 : -1); } render(); return; }
    if (q('[data-more]')) { statShow += 200; render(); return; }
    if (q('#eg-import')) { doImport(); }
  });
  stage.addEventListener('input', e => {
    if (e.target.id === 'eg-text') { impText = e.target.value; updatePreview(); }
    else if (e.target.id === 'eg-label') impLabel = e.target.value;
    else if (e.target.id === 'eg-title') impTitle = e.target.value;
    else if (e.target.id === 'eg-statq') { statQ = e.target.value; const pos = e.target.selectionStart; statShow = 100; render(); const i = $('eg-statq'); i.focus(); i.setSelectionRange(pos, pos); }
  });
  stage.addEventListener('change', async e => {
    if (e.target.id === 'eg-statbox') { statBox = e.target.value; statShow = 100; render(); }
    else if (e.target.id === 'eg-file') { const f = e.target.files[0]; if (!f) return; impText = await readFile(f); if (!impTitle) impTitle = f.name.replace(/\.[^.]+$/, '').slice(0, 60); e.target.value = ''; render(); }
  });
  document.addEventListener('keydown', e => {
    if (document.body.dataset.view !== 'english' || !quiz || quiz.done || e.target.closest('input, textarea, select')) return;
    if (e.key >= '1' && e.key <= '4') { answer(Number(e.key) - 1); e.preventDefault(); }
    else if (e.key === 'Enter' || e.key === ' ') { if (quiz.qs[quiz.i].picked >= 0) { nextQ(); e.preventDefault(); } }
  });
  window.addEventListener('langchange', () => render());
}
function doImport() {
  const title = $('eg-title').value.trim().slice(0, 60), label = $('eg-label').value.trim().slice(0, 40), text = $('eg-text').value;
  const r = wordsFromCsv(text);
  const say = s => { impMsg = s; const m = $('eg-msg'); if (m) { m.textContent = s; m.hidden = !s; } };
  if (!r.words.length) return say(t('eg.importNone'));
  if (data.boxes.length >= MAX_BOXES) return say(t('eg.tooManyBoxes'));
  const words = r.words.slice(0, MAX_WORDS_BOX);
  data.boxes.push({ id: rid(), title: title || label || t('eg.defaultLabel'), label: title ? label : '', at: Date.now(), words });
  if (!save()) { data.boxes.pop(); return say(t('eg.saveFail')); }
  const n = words.length, s = r.skipped + (r.words.length - n); impText = ''; impLabel = ''; impTitle = ''; impMsg = t('eg.imported', { n, s });
  tab = 'boxes'; render();
  const m = document.createElement('p'); m.className = 'eg-msg ok'; m.textContent = impMsg; stage.querySelector('.eg-page').insertBefore(m, stage.querySelector('.eg-page > :nth-child(2)')); impMsg = '';
}

let punch = -10;
const view = createGpuView(WGSL, now => {
  const x = Math.min(1, Math.max(0, (now - punch) / 1.1));
  return [0, 0, now - punch, x < 1 ? Math.sin(Math.PI * x) * 0.9 : 0];
});
export const english = { start: () => { punch = performance.now() / 1000; return view.start(host); }, stop: () => view.stop() };


// ================= FlashCard 2: ふつうのフラッシュカード =================
// FlashCard(4択)とは、別のデータ。セクション・ボックス・単語は、ここで自分で入れる(保存先も別)。
// カードをクリックして裏返し、答えを見て、合っていたかどうかを自分で決める。
const host2 = document.getElementById('flash2-view'), stage2 = document.getElementById('flash2-stage');
const store2 = { sections: [], cur: '' };
const sec2 = () => store2.sections.find(x => x.id === store2.cur) || store2.sections[0];
const key2 = () => `eng2:v1:${uid}`;
function load2() {
  let secs = [], cur = '';
  try {
    const d = readSafe(key2(), emptyEg);
    if (d && Array.isArray(d.sections)) { secs = d.sections.slice(0, MAX_SECTIONS).map(x => ({ id: String(x.id || rid()), name: String(x.name || '').slice(0, 30) || 'FlashCard 2', boxes: cleanBoxes(x.boxes) })); cur = d.cur; }
  } catch { /* 無視 */ }
  if (!secs.length) secs = [{ id: rid(), name: t('f2.defaultSection'), boxes: [] }];
  store2.sections = secs; store2.cur = secs.some(x => x.id === cur) ? cur : secs[0].id;
}
const save2 = () => writeSafe(key2(), { v: 1, sections: store2.sections, cur: store2.cur }, { cloud: 'flashcard2', uid });
let fs = null, fsetup = '', ftab = 'boxes', fImpTitle = '', fImpLabel = '', fImpText = '', fImpMsg = '';
function fStart(boxId, opt) {
  const box = sec2().boxes.find(b => b.id === boxId); if (!box) return;
  let list = box.words;
  if (opt.mode === 'weak') { const weak = list.filter(w => w.n < 3 || w.ok / w.n < 0.7); if (weak.length) list = weak; }
  list = shuffle(list); if (opt.count > 0) list = list.slice(0, opt.count);
  fs = { boxId, cards: list.map(w => ({ id: w.id, dir: opt.dir === 'mixed' ? (Math.random() < 0.5 ? 'f2b' : 'b2f') : opt.dir })), i: 0, flipped: false, right: 0, missed: [], done: false, opt };
  fsetup = ''; render2();
}
function fFlip() { if (fs && !fs.done) { fs.flipped = !fs.flipped; render2(); } }
function fJudge(ok) {
  if (!fs || fs.done || !fs.flipped) return;
  const c = fs.cards[fs.i], w = sec2().boxes.find(b => b.id === fs.boxId)?.words.find(x => x.id === c.id);
  if (w) { w.n++; w.last = Date.now(); if (ok) { w.ok++; w.streak++; } else w.streak = 0; save2(); }
  if (ok) fs.right++; else fs.missed.push(c.id);
  if (fs.i + 1 >= fs.cards.length) fs.done = true; else { fs.i++; fs.flipped = false; }
  render2();
}
const f2Tabs = () => `<div class="eg-tabs" role="tablist">${[['boxes', t('eg.tabBoxes')], ['import', t('eg.tabImport')]].map(([k, l]) => `<button type="button" role="tab" data-ftab="${k}" class="${ftab === k && !fs ? 'on' : ''}">${esc(l)}</button>`).join('')}</div>`;
function secBar2() {
  if (fs) return '';
  const btns = store2.sections.map(x => `<button type="button" class="eg-sec${x.id === store2.cur ? ' on' : ''}" data-sec="${x.id}" title="${esc(t('eg.renameSecHint'))}"><span>${esc(x.name)}</span></button>`).join('');
  return `<div class="eg-secs">${btns}<button type="button" class="eg-sec add" data-addsec title="${esc(t('eg.addSection'))}">+</button>${store2.sections.length > 1 ? `<button type="button" class="eg-secdel" data-delsec>${esc(t('eg.deleteSection'))}</button>` : ''}</div>`;
}
function f2Boxes() {
  const boxes = sec2().boxes;
  if (!boxes.length) return `<div class="eg-empty"><p>${esc(t('f2.noBoxes'))}</p><button type="button" class="eg-pill solid" data-ftab="import">${esc(t('eg.goImport'))}</button></div>`;
  return [...boxes].sort((a, b) => b.at - a.at).map(b => { const s = boxStat(b);
    return `<article class="eg-box"><div class="eg-boxtop"><h4 data-frename="${b.id}" title="${esc(t('eg.renameHint'))}">${esc(boxName(b))}${b.title && b.label ? ` <span class="eg-chip">${esc(b.label)}</span>` : ''}</h4><time>${esc(fmtDT(b.at))}</time></div>
      <div class="eg-boxnums"><span><b>${b.words.length}</b>${esc(t('eg.words'))}</span><span><b>${pct(s.acc)}</b>${esc(t('eg.accuracy'))}</span><span><b>${s.mastered}</b>${esc(t('eg.mastered'))}</span><span><b>${fmtN(s.n)}</b>${esc(t('eg.answers'))}</span></div>
      <div class="eg-bar"><i style="width:${b.words.length ? s.mastered / b.words.length * 100 : 0}%"></i></div>
      <div class="eg-boxbtns"><button type="button" class="eg-pill solid sm" data-fstudy="${b.id}" ${b.words.length ? '' : 'disabled'}>${esc(t('eg.study'))}</button><button type="button" class="eg-pill sm" data-fresetbox="${b.id}">${esc(t('eg.resetStats'))}</button><button type="button" class="eg-pill sm danger" data-fdelbox="${b.id}">${esc(t('eg.deleteBox'))}</button></div></article>`; }).join('');
}
function f2Import() {
  return `<div class="eg-import"><h3>${esc(t('eg.importTitle'))}</h3><p class="eg-note">${esc(t('eg.importNote'))}</p>
    <pre class="eg-sample">English,meaning\nabandon,見捨てる\nambiguous,あいまいな</pre>
    <label class="eg-f"><span>${esc(t('eg.boxTitle'))}</span><input id="f2-title" maxlength="60" value="${esc(fImpTitle)}" placeholder="${esc(t('eg.titlePh'))}"></label>
    <label class="eg-f"><span>${esc(t('eg.label'))}</span><input id="f2-label" maxlength="40" value="${esc(fImpLabel)}" placeholder="${esc(t('eg.labelPh'))}"></label>
    <label class="eg-f"><span>${esc(t('eg.paste'))}</span><textarea id="f2-text" rows="9" placeholder="English,meaning">${esc(fImpText)}</textarea></label>
    <div class="eg-btns"><label class="eg-pill file">${esc(t('eg.chooseFile'))}<input id="f2-file" type="file" accept=".csv,.tsv,.txt,text/csv,text/plain" hidden></label><button type="button" class="eg-pill solid" data-fimport>${esc(t('eg.import'))}</button></div>
    <p class="eg-preview" id="f2-preview"></p><p class="eg-msg" id="f2-msg" role="status" ${fImpMsg ? '' : 'hidden'}>${esc(fImpMsg)}</p></div>`;
}
function f2Preview() { const ta = $('f2-text'), pv = $('f2-preview'); if (!ta || !pv) return; const r = wordsFromCsv(ta.value); pv.textContent = ta.value.trim() ? t('eg.found', { n: r.words.length, s: r.skipped }) : ''; }
function f2DoImport() {
  const title = $('f2-title').value.trim().slice(0, 60), label = $('f2-label').value.trim().slice(0, 40), r = wordsFromCsv($('f2-text').value);
  const say = s => { fImpMsg = s; const m = $('f2-msg'); if (m) { m.textContent = s; m.hidden = !s; } };
  if (!r.words.length) return say(t('eg.importNone'));
  if (sec2().boxes.length >= MAX_BOXES) return say(t('eg.tooManyBoxes'));
  const words = r.words.slice(0, MAX_WORDS_BOX);
  sec2().boxes.push({ id: rid(), title: title || label || t('eg.defaultLabel'), label: title ? label : '', at: Date.now(), words });
  if (!save2()) { sec2().boxes.pop(); return say(t('eg.saveFail')); }
  fImpText = ''; fImpLabel = ''; fImpTitle = ''; fImpMsg = ''; ftab = 'boxes'; render2();
  const m = document.createElement('p'); m.className = 'eg-msg ok'; m.textContent = t('eg.imported', { n: words.length, s: r.skipped }); stage2.querySelector('.eg-page').insertBefore(m, stage2.querySelector('.eg-page > :nth-child(3)'));
}
function f2Setup() {
  const b = sec2().boxes.find(x => x.id === fsetup); if (!b) return '';
  const sel = (id, opts, cur) => `<select id="${id}">${opts.map(([v, l]) => `<option value="${v}" ${String(v) === String(cur) ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
  return `<div class="eg-setup"><h3>${esc(boxName(b))} <small>${b.words.length} ${esc(t('eg.words'))}</small></h3>
    <label>${esc(t('eg.dir'))}${sel('f2-dir', [['f2b', t('eg.dirEn')], ['b2f', t('eg.dirMean')], ['mixed', t('eg.dirMixed')]], 'f2b')}</label>
    <label>${esc(t('eg.mode'))}${sel('f2-mode', [['all', t('eg.modeAll')], ['weak', t('eg.modeWeak')]], 'all')}</label>
    <label>${esc(t('eg.count'))}${sel('f2-count', [[10, '10'], [20, '20'], [50, '50'], [0, t('eg.countAll')]], b.words.length <= 20 ? 0 : 20)}</label>
    <div class="eg-btns"><button type="button" class="eg-pill solid" data-fgo="${b.id}">${esc(t('eg.start'))}</button><button type="button" class="eg-pill" data-fcancel>${esc(t('eg.cancel'))}</button></div></div>`;
}
function f2Session() {
  const box = sec2().boxes.find(b => b.id === fs.boxId);
  if (!box) { fs = null; return f2Boxes(); }
  if (fs.done) {
    const n = fs.cards.length, byId = Object.fromEntries(box.words.map(w => [w.id, w]));
    const missed = fs.missed.length ? `<h4>${esc(t('eg.missed'))}</h4><ul class="eg-missed">${fs.missed.map(id => byId[id] ? `<li><b>${esc(byId[id].en)}</b><span>${esc(byId[id].mean)}</span><em></em></li>` : '').join('')}</ul>` : `<p class="eg-perfect">${esc(t('f2.allKnown'))}</p>`;
    return `<div class="eg-result"><h3>${esc(t('eg.result'))}</h3><div class="eg-score"><b>${fs.right}</b> / ${n}<small>${n ? Math.round(fs.right / n * 100) : 0}%</small></div>${missed}
      <div class="eg-btns">${fs.missed.length ? `<button type="button" class="eg-pill solid" data-fretrymiss>${esc(t('f2.retryMissed'))}</button>` : ''}<button type="button" class="eg-pill${fs.missed.length ? '' : ' solid'}" data-fretry>${esc(t('eg.retry'))}</button><button type="button" class="eg-pill" data-fquit>${esc(t('eg.backBoxes'))}</button></div></div>`;
  }
  const c = fs.cards[fs.i], w = box.words.find(x => x.id === c.id); if (!w) { fs = null; return f2Boxes(); }
  const front = c.dir === 'f2b' ? w.en : w.mean, back = c.dir === 'f2b' ? w.mean : w.en;
  return `<div class="eg-quizbar"><button type="button" class="eg-pill sm" data-fquit>${esc(t('eg.quit'))}</button><div class="eg-prog"><i style="width:${(fs.i + (fs.flipped ? 0.5 : 0)) / fs.cards.length * 100}%"></i></div><span>${fs.i + 1} / ${fs.cards.length} · ${fs.right} ✓</span></div>
    <div class="f2-scene"><button type="button" class="f2-card${fs.flipped ? ' flipped' : ''}" data-fflip aria-label="${esc(t('f2.flip'))}"><span class="f2-face f2-front"><small>${esc(t('f2.front'))}</small><b>${esc(front)}</b><em>${esc(t('f2.tapFlip'))}</em></span><span class="f2-face f2-back"><small>${esc(t('f2.back'))}</small><b>${esc(back)}</b></span></button></div>
    <div class="f2-judge${fs.flipped ? ' on' : ''}"><p>${esc(t('f2.ask'))}</p><div class="eg-btns"><button type="button" class="eg-pill bad" data-fno ${fs.flipped ? '' : 'disabled'}>✗ ${esc(t('f2.no'))} <kbd>←</kbd></button><button type="button" class="eg-pill good" data-fyes ${fs.flipped ? '' : 'disabled'}>✓ ${esc(t('f2.yes'))} <kbd>→</kbd></button></div></div>`;
}
function render2() {
  if (!stage2) return;
  const keep = stage2.scrollTop;
  const body = fs ? f2Session() : fsetup ? f2Setup() : ftab === 'import' ? f2Import() : f2Boxes();
  stage2.innerHTML = `<div class="eg-page"><header class="eg-head">${sparkle}<div><h2>Flash<em>Card 2</em></h2><p>${esc(t('f2.sub'))}</p></div>${f2Tabs()}</header>${secBar2()}${body}</div>`;
  stage2.scrollTop = keep;
  if (ftab === 'import' && !fs && !fsetup) f2Preview();
}
function wire2() {
  if (!stage2) return;
  stage2.addEventListener('click', e => {
    const q = sel => e.target.closest(sel); let x;
    if ((x = q('[data-ftab]'))) { ftab = x.dataset.ftab; fs = null; fsetup = ''; fImpMsg = ''; render2(); return; }
    if ((x = q('[data-sec]'))) {
      if (e.detail >= 2) { const sc = store2.sections.find(z => z.id === x.dataset.sec); const v = (prompt(t('eg.renameSection'), sc?.name || '') ?? '').trim().slice(0, 30); if (sc && v) { sc.name = v; save2(); render2(); } return; }
      if (x.dataset.sec !== store2.cur) { store2.cur = x.dataset.sec; fsetup = ''; fImpText = ''; fImpTitle = ''; fImpLabel = ''; save2(); render2(); } return;
    }
    if (q('[data-addsec]')) { if (store2.sections.length >= MAX_SECTIONS) return; const v = (prompt(t('eg.newSection'), '') ?? '').trim().slice(0, 30); if (!v) return; const n = { id: rid(), name: v, boxes: [] }; store2.sections.push(n); store2.cur = n.id; ftab = 'boxes'; fsetup = ''; save2(); render2(); return; }
    if (q('[data-delsec]')) { if (store2.sections.length > 1 && confirm(t('eg.confirmDelSection', { n: sec2().name }))) { store2.sections = store2.sections.filter(z => z.id !== store2.cur); store2.cur = store2.sections[0].id; fsetup = ''; ftab = 'boxes'; save2(); render2(); } return; }
    if ((x = q('[data-fstudy]'))) { fsetup = x.dataset.fstudy; render2(); return; }
    if (q('[data-fcancel]')) { fsetup = ''; render2(); return; }
    if ((x = q('[data-fgo]'))) { fStart(x.dataset.fgo, { dir: $('f2-dir').value, mode: $('f2-mode').value, count: Number($('f2-count').value) }); return; }
    if ((x = q('[data-fdelbox]'))) { if (confirm(t('eg.confirmDel'))) { sec2().boxes = sec2().boxes.filter(b => b.id !== x.dataset.fdelbox); save2(); render2(); } return; }
    if ((x = q('[data-fresetbox]'))) { if (confirm(t('eg.confirmReset'))) { sec2().boxes.find(b => b.id === x.dataset.fresetbox)?.words.forEach(w => { w.n = 0; w.ok = 0; w.last = 0; w.streak = 0; }); save2(); render2(); } return; }
    if ((x = q('[data-frename]'))) { if (e.detail >= 2) { const b = sec2().boxes.find(z => z.id === x.dataset.frename); const v = (prompt(t('eg.renamePrompt'), b ? boxName(b) : '') ?? '').trim().slice(0, 60); if (b && v) { b.title = v; save2(); render2(); } } return; }
    if (q('[data-fimport]')) { f2DoImport(); return; }
    if (q('[data-fflip]')) { fFlip(); return; }
    if (q('[data-fyes]')) { fJudge(true); return; }
    if (q('[data-fno]')) { fJudge(false); return; }
    if (q('[data-fquit]')) { fs = null; fsetup = ''; render2(); return; }
    if (q('[data-fretry]')) { fStart(fs.boxId, fs.opt); return; }
    if (q('[data-fretrymiss]')) { const ids = new Set(fs.missed), box = sec2().boxes.find(b => b.id === fs.boxId); const cards = shuffle(box.words.filter(w => ids.has(w.id))).map(w => ({ id: w.id, dir: fs.opt.dir === 'mixed' ? (Math.random() < 0.5 ? 'f2b' : 'b2f') : fs.opt.dir })); fs = { boxId: fs.boxId, cards, i: 0, flipped: false, right: 0, missed: [], done: false, opt: fs.opt }; render2(); }
  });
  stage2.addEventListener('input', e => {
    if (e.target.id === 'f2-text') { fImpText = e.target.value; f2Preview(); }
    else if (e.target.id === 'f2-label') fImpLabel = e.target.value;
    else if (e.target.id === 'f2-title') fImpTitle = e.target.value;
  });
  stage2.addEventListener('change', async e => {
    if (e.target.id !== 'f2-file') return;
    const f = e.target.files[0]; if (!f) return; fImpText = await readFile(f); if (!fImpTitle) fImpTitle = f.name.replace(/\.[^.]+$/, '').slice(0, 60); e.target.value = ''; render2();
  });
  document.addEventListener('keydown', e => {
    if (document.body.dataset.view !== 'flash2' || !fs || fs.done || e.target.closest('input, textarea, select')) return;
    if (e.key === ' ' || e.key === 'Enter' || e.key === 'ArrowUp' || e.key === 'ArrowDown') { fFlip(); e.preventDefault(); }
    else if (e.key === 'ArrowRight' || e.key === '1') { fJudge(true); e.preventDefault(); }
    else if (e.key === 'ArrowLeft' || e.key === '2') { fJudge(false); e.preventDefault(); }
  });
  window.addEventListener('langchange', () => render2());
}
const view2 = createGpuView(WGSL, now => { const x = Math.min(1, Math.max(0, (now - punch) / 1.1)); return [0, 0, now - punch, x < 1 ? Math.sin(Math.PI * x) * 0.9 : 0]; });
export const flash2 = { start: () => { punch = performance.now() / 1000; return view2.start(host2); }, stop: () => view2.stop() };

export function mountEnglish(user) {
  uid = user.uid; load(); load2(); render(); render2(); wire(); wire2();
  restoreFromCloud('flashcard', key(), uid, emptyEg, () => { load(); render(); });
  restoreFromCloud('flashcard2', key2(), uid, emptyEg, () => { load2(); render2(); });
}
