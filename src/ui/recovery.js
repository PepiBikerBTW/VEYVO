/*
 * ui/recovery.js - the inline 3-tap recovery check-in (concept D graft on concept A "Track").
 *
 *   component 'recoveryCheckin'  props { date = today, variant: 'inline' | 'dialog' | 'readiness', key, headingLevel = 2 }
 *   dialog    'recovery'         params { date? }   the same check-in in a small modal / bottom sheet
 *
 * Sleep stepper (-/+ 0,5 h, tap to type), fatigue 1-10 and muscle soreness 0-10 as square tap rows
 * on desktop; on a phone (<= 760 px) they become full-width 10-segment meters you tap or drag
 * (one 44 px target each), soreness with its own "Žádná" (0) button. Every tap autosaves through
 * app.update(VeyvoStore.upsertRecovery) after a short debounce and a small "Uloženo" tick pops.
 * Once today is logged the check-in collapses to one strip ("Zapsáno · Upravit"). Fatigue >= 8 or
 * soreness >= 7 shows "Dnes dej přednost odpočinku" - the same rule as derived.recoveryAdvice, so
 * the next-run card never contradicts it. There is no required field and no form submission, so
 * the dialog's close button always closes (the 0.3 "x does not close" bug cannot return).
 *
 * 0.6 variant 'readiness' (key-session days, home next card and the plan's next card): ill / pain
 * (Ano | Ne), subjective recovery 1-5 and an optional morning heart rate, stored in the same
 * recoveryLogs entry with the same autosave. The verdict comes from VeyvoPlanner.readiness (falls
 * back to readinessLevel when the planner is not loaded): green "Trénuj podle plánu", yellow
 * "Zkrátit" (default) / "Přesunout o den", red "Lehký běh" / "Volno" (training.overrides).
 *
 * Texts: i18n namespace 'recovery' (cs + en). CSS: styles/pages/recovery.css (prefix rec-).
 * Pure helpers for tests: VeyvoUI.recovery.{ verdict, merge, readinessLevel, readinessChoice, CHOICES }.
 */
(function (root) {
  'use strict';

  const UI = root.VeyvoUI;
  const app = UI.app;
  const I18n = root.VeyvoI18n;
  const Store = root.VeyvoStore;
  const Runs = root.VeyvoRuns;
  const Format = root.VeyvoFormat;
  const dom = UI.dom, h = dom.h, fmt = UI.fmt, icons = UI.icons, motion = UI.motion, charts = UI.charts;
  const doc = root.document;

  const SAVE_DELAY = 550;     // ms after the last tap
  const SAVED_SHOW = 2600;    // how long the "Uloženo" tick stays
  const FIELDS = ['sleepHours', 'fatigue', 'soreness'];
  const READY_FIELDS = ['readiness', 'ill', 'pain', 'restingHr'];
  const ALL_FIELDS = FIELDS.concat(READY_FIELDS);
  /** Override kinds the readiness verdict offers, by level (yellow: the first is the derived default). */
  const CHOICES = Object.freeze({ yellow: Object.freeze(['shorten', 'move']), red: Object.freeze(['easy', 'rest']) });
  const CHOICE_KINDS = Object.freeze(['shorten', 'move', 'easy', 'rest']);

  // ================================================================ texts (namespace 'recovery')
  const MESSAGES = {
    cs: {
      title: 'Regenerace dnes',
      titleDate: 'Regenerace {date}',
      dialogTitle: 'Regenerace',
      ask: 'Jak se dnes cítíš?',
      askDate: 'Spánek, únava a bolest svalů za tento den.',
      autosave: 'Ukládá se samo po každém ťuknutí.',
      fatigueLow: 'minimální',
      fatigueHigh: 'maximální',
      sorenessLow: 'žádná',
      sorenessHigh: 'silná',
      none: 'Žádná',
      noneAria: 'Bolest svalů 0, žádná',
      outOf: '/10',
      valueOf: '{n} z 10',
      notSet: 'nezapsáno',
      saved: 'Uloženo',
      logged: 'Zapsáno',
      edit: 'Upravit',
      editAria: 'Upravit regeneraci',
      done: 'Hotovo',
      verdict: 'Dnes dej přednost odpočinku.',
      reasonFatigue: 'Únava {n}/10',
      reasonSoreness: 'bolest svalů {n}/10',
      reasonSorenessFirst: 'Bolest svalů {n}/10',
      sleepAria: 'Spánek v hodinách',
      sliderHint: 'Ťukni nebo táhni',
      error: 'Regeneraci se nepodařilo uložit: {message}',
      ready: {
        title: 'Připravenost na dnešek',
        ask: 'Cítíš se nemocně nebo tě něco bolí?',
        ill: 'Nemoc',
        pain: 'Bolest',
        illAria: 'Cítíš se nemocně?',
        painAria: 'Bolí tě něco?',
        recovery: 'Jak jsi na tom se zotavením?',
        recoveryLow: '1 vůbec',
        recoveryHigh: '5 výborně',
        hr: 'Ranní tep',
        hrAria: 'Ranní tep v tepech za minutu',
        optional: 'nepovinné',
        empty: 'Odpověz na otázky a uvidíš, jak dnes trénovat.',
        verdict: {
          green: 'Trénuj podle plánu.',
          yellow: 'Zkrať hlavní část asi o třetinu.',
          yellowTest: 'Test dnes zaběhni, jen když se po rozklusu cítíš dobře. Jinak ho odlož.',
          yellowMove: 'Zkrať hlavní část asi o třetinu, nebo ji přesuň o den.',
          red: 'Dnes jen lehký běh nebo volno.'
        },
        choice: { shorten: 'Zkrátit', move: 'Přesunout o den', easy: 'Lehký běh', rest: 'Volno' },
        choiceLabel: 'Jak dnes trénovat',
        saved: {
          shorten: 'Hlavní část je zkrácená.',
          move: 'Trénink je přesunutý na zítřek.',
          easy: 'Dnes poběžíš jen lehce.',
          rest: 'Dnes máš volno.'
        },
        why: 'Proč: {list}.',
        reason: {
          ill: 'cítíš se nemocně',
          pain: 'něco tě bolí',
          readiness: 'slabé zotavení {n}/5',
          fatigue: 'únava {n}/10',
          soreness: 'bolest svalů {n}/10',
          restingHr: 'ranní tep je nad tvým průměrem',
          efficiency: 'lehké běhy tě stojí víc tepu než obvykle',
          hardRun: 'poslední běh byl na tvoje poměry hodně těžký',
          runPain: 'při běhu v posledních dnech se ozvala bolest',
          runPainMild: 'při běhu v posledních dnech se ozvala mírná bolest',
          recentIll: 'v posledních dnech tu byla nemoc',
          recentPain: 'v posledních dnech tě něco bolelo'
        }
      }
    },
    en: {
      title: 'Recovery today',
      titleDate: 'Recovery {date}',
      dialogTitle: 'Recovery',
      ask: 'How do you feel today?',
      askDate: 'Sleep, fatigue and muscle soreness for this day.',
      autosave: 'Saves itself after every tap.',
      fatigueLow: 'minimal',
      fatigueHigh: 'maximal',
      sorenessLow: 'none',
      sorenessHigh: 'severe',
      none: 'None',
      noneAria: 'Muscle soreness 0, none',
      outOf: '/10',
      valueOf: '{n} of 10',
      notSet: 'not logged',
      saved: 'Saved',
      logged: 'Logged',
      edit: 'Edit',
      editAria: 'Edit recovery',
      done: 'Done',
      verdict: 'Put rest first today.',
      reasonFatigue: 'Fatigue {n}/10',
      reasonSoreness: 'muscle soreness {n}/10',
      reasonSorenessFirst: 'Muscle soreness {n}/10',
      sleepAria: 'Sleep in hours',
      sliderHint: 'Tap or drag',
      error: 'Recovery could not be saved: {message}',
      ready: {
        title: 'Readiness for today',
        ask: 'Do you feel ill or does anything hurt?',
        ill: 'Illness',
        pain: 'Pain',
        illAria: 'Do you feel ill?',
        painAria: 'Does anything hurt?',
        recovery: 'How recovered do you feel?',
        recoveryLow: '1 not at all',
        recoveryHigh: '5 fully',
        hr: 'Morning heart rate',
        hrAria: 'Morning heart rate in beats per minute',
        optional: 'optional',
        empty: 'Answer the questions to see how to train today.',
        verdict: {
          green: 'Train as planned.',
          yellow: 'Shorten the main set by about a third.',
          yellowTest: 'Run the test today only if you feel good after the warm-up. Otherwise postpone it.',
          yellowMove: 'Shorten the main set by about a third, or move it by a day.',
          red: 'Only an easy run or rest today.'
        },
        choice: { shorten: 'Shorten', move: 'Move by a day', easy: 'Easy run', rest: 'Rest' },
        choiceLabel: 'How to train today',
        saved: {
          shorten: 'The main set is shortened.',
          move: 'The session is moved to tomorrow.',
          easy: 'Only an easy run today.',
          rest: 'Rest day today.'
        },
        why: 'Why: {list}.',
        reason: {
          ill: 'you feel ill',
          pain: 'something hurts',
          readiness: 'low recovery {n}/5',
          fatigue: 'fatigue {n}/10',
          soreness: 'muscle soreness {n}/10',
          restingHr: 'your morning heart rate is above your average',
          efficiency: 'easy runs cost more heart rate than usual',
          hardRun: 'your last run was very hard for you',
          runPain: 'you had pain on a run in the last few days',
          runPainMild: 'you had mild pain on a run in the last few days',
          recentIll: 'you were ill in the last few days',
          recentPain: 'something hurt in the last few days'
        }
      }
    }
  };
  I18n.register('recovery', MESSAGES);
  const t = (key, params) => app.t('recovery.' + key, params);
  const tc = (key, params) => app.t('common.' + key, params);

  // ================================================================ pure helpers
  const isNum = v => typeof v === 'number' && Number.isFinite(v);
  /** Same rule as app.derived().recoveryAdvice (0.3 journal.js): fatigue >= 8 or soreness >= 7. */
  function verdict(values) {
    const v = values || {};
    const fatigue = isNum(v.fatigue) && v.fatigue >= 8 ? v.fatigue : null;
    const soreness = isNum(v.soreness) && v.soreness >= 7 ? v.soreness : null;
    return fatigue !== null || soreness !== null ? { code: 'rest', fatigue, soreness } : null;
  }
  /**
   * Logged values overlaid with not-yet-saved taps (a field set to null in `pending` is cleared).
   * fields: the 3-tap fields by default, ALL_FIELDS with the 0.6 readiness answers.
   */
  function merge(log, pendingFields, fields) {
    const out = {};
    const p = pendingFields || {};
    (fields || FIELDS).forEach(f => {
      if (Object.prototype.hasOwnProperty.call(p, f)) out[f] = p[f];
      else if (f === 'ill' || f === 'pain') out[f] = log && typeof log[f] === 'boolean' ? log[f] : null;
      else out[f] = log && isNum(log[f]) ? log[f] : null;
    });
    return out;
  }
  /**
   * readinessLevel(values) -> { level: 'green'|'yellow'|'red', reasons: [{ code, n? }] } | null.
   * The rules of VeyvoPlanner.PARAMS.readiness that need only today's answers (used when the planner
   * is not loaded): ill or pain -> red; fatigue >= 8 or soreness >= 7 -> red; recovery <= 2 -> yellow.
   * null while nothing is answered. The resting-HR and efficiency signals need history (planner only).
   */
  function readinessLevel(values) {
    const v = values || {};
    const answered = typeof v.ill === 'boolean' || typeof v.pain === 'boolean' || isNum(v.readiness) || isNum(v.restingHr) ||
      isNum(v.fatigue) || isNum(v.soreness);
    if (!answered) return null;
    const red = [], yellow = [];
    if (v.ill === true) red.push({ code: 'ill' });
    if (v.pain === true) red.push({ code: 'pain' });
    if (isNum(v.fatigue) && v.fatigue >= 8) red.push({ code: 'fatigue', n: v.fatigue });
    if (isNum(v.soreness) && v.soreness >= 7) red.push({ code: 'soreness', n: v.soreness });
    if (isNum(v.readiness) && v.readiness <= 2) yellow.push({ code: 'readiness', n: v.readiness });
    if (red.length) return { level: 'red', reasons: red };
    if (yellow.length) return { level: 'yellow', reasons: yellow };
    return { level: 'green', reasons: [] };
  }
  /** The runner's choice for a date from training.overrides (latest wins), else the level's default. */
  function readinessChoice(overrides, date, level) {
    const own = (overrides || []).filter(o => o && o.date === date && CHOICE_KINDS.indexOf(o.kind) >= 0);
    const options = CHOICES[level] || [];
    for (let i = own.length - 1; i >= 0; i--) if (options.indexOf(own[i].kind) >= 0) return { kind: own[i].kind, explicit: true };
    return level === 'yellow' ? { kind: 'shorten', explicit: false } : { kind: null, explicit: false };
  }

  // ================================================================ session state (per app run)
  const pending = new Map();      // date -> { field: value } waiting for the debounced save
  const editing = new Set();      // dates opened for editing (stay expanded after a save)
  let saveTimer = null;
  let savedAt = 0, savedDate = null;
  let lastError = null;
  let animateDate = null;         // the next build of this date plays the expand/collapse motion
  let hideTimer = null;

  function logFor(date) {
    const s = app.state();
    return (s && s.recoveryLogs || []).find(l => l.date === date) || null;
  }
  function valuesFor(date) { return merge(logFor(date), pending.get(date)); }
  function allValuesFor(date) { return merge(logFor(date), pending.get(date), ALL_FIELDS); }
  /** Last logged sleep before this date: the stepper starts from it (real data), else 7,5 h. */
  function sleepStart(date) {
    const logs = (app.state().recoveryLogs || []).filter(l => l.date < date && isNum(l.sleepHours));
    return logs.length ? logs[logs.length - 1].sleepHours : 7.5;
  }

  function setValue(date, field, value, rootEl) {
    const p = Object.assign({}, pending.get(date) || {});
    p[field] = value;
    pending.set(date, p);
    if (FIELDS.indexOf(field) >= 0) editing.add(date);   // a readiness answer does not reopen the 3-tap strip
    lastError = null;
    if (rootEl) paintLive(rootEl);
    doc.querySelectorAll('[data-rec-root]').forEach(el => { if (el !== rootEl && el._recProps && el._recProps.date === date) paintLive(el); });
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flush, SAVE_DELAY);
  }

  /** Saves every pending date now (also on navigation, "Hotovo" and dialog close). */
  function flush() {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!pending.size || !app.isReady()) return;
    const started = Date.now();
    const today = app.today();
    for (const [date, fields] of Array.from(pending.entries())) {
      pending.delete(date);
      const next = merge(logFor(date), fields, ALL_FIELDS);
      const empty = ALL_FIELDS.every(f => next[f] === null);
      const before = { at: savedAt, date: savedDate };
      savedAt = Date.now();
      savedDate = date;
      let r;
      if (empty) r = logFor(date) ? app.update(s => Store.deleteRecovery(s, date), { reason: 'recovery' }) : { ok: true };
      else r = app.update(s => Store.upsertRecovery(s, Object.assign({ date }, fields), { today }), { reason: 'recovery' });
      if (!r.ok) {
        savedAt = before.at;
        savedDate = before.date;
        lastError = t('error', { message: (r.errors || []).map(c => (I18n.has('store.error.' + c) ? app.t('store.error.' + c) : c)).join(' ') || app.t('ui.errors.unknown') });
      }
    }
    announce(lastError || t('saved'));
    // Instances that the page re-render did not replace (e.g. inside the dialog) refresh themselves.
    doc.querySelectorAll('[data-rec-root]').forEach(el => { if ((el._recBuiltAt || 0) < started) refreshInPlace(el); });
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      doc.querySelectorAll('[data-rec-root] .rec-status.is-saved').forEach(el => {
        el.classList.remove('is-saved');
        const label = el.querySelector('.rec-status-t');
        if (label) label.textContent = t('logged');
      });
    }, SAVED_SHOW);
  }

  app.on('navigate', () => { flush(); editing.clear(); });
  // The last tap must not wait for the timer when the window closes, the app quits for an update or
  // Android sends the WebView to the background (it may be killed there). Saving is synchronous.
  if (root && typeof root.addEventListener === 'function') root.addEventListener('pagehide', flush);
  if (doc && typeof doc.addEventListener === 'function') doc.addEventListener('visibilitychange', () => { if (doc.hidden) flush(); });

  /** The visible status is rebuilt on every save, so screen readers hear a persistent live region
   *  (inside the top dialog when one is open, because everything else is inert then). */
  function announce(text) {
    const top = app.dialogs.top();
    const host = top && top.el ? top.el : doc.body;
    let region = host.querySelector(':scope > .rec-live');
    if (!region) { region = h('div.sr-only.rec-live', { role: 'status', 'aria-live': 'polite' }); host.append(region); }
    region.textContent = '';
    setTimeout(() => { region.textContent = text; }, 60);
  }

  // ================================================================ building blocks
  function heading(level, attrs, text) { return h('h' + (level === 3 ? 3 : 2), attrs, text); }

  function statusNode(date, logged) {
    const fresh = savedDate === date && Date.now() - savedAt < SAVED_SHOW;
    const node = h('span', { class: ['rec-status', fresh ? 'is-saved' : null, fresh && Date.now() - savedAt < 600 ? 'is-fresh' : null] },
      h('span.rec-tick', { 'aria-hidden': 'true' }, icons.get('check', { size: 12 })),
      h('span.rec-status-t', fresh ? t('saved') : logged ? t('logged') : ''));
    if (!fresh && !logged) node.hidden = true;
    return node;
  }

  function verdictNode(values) {
    const v = verdict(values);
    const el = h('p.rec-verdict', { role: 'status' });
    fillVerdict(el, v);
    return el;
  }
  function fillVerdict(el, v) {
    if (!v) { el.hidden = true; el.replaceChildren(); el._key = ''; return; }
    const parts = [];
    if (v.fatigue !== null) parts.push(t('reasonFatigue', { n: v.fatigue }));
    if (v.soreness !== null) parts.push(parts.length ? t('reasonSoreness', { n: v.soreness }) : t('reasonSorenessFirst', { n: v.soreness }));
    const key = parts.join('|');
    const wasHidden = el.hidden;
    el.hidden = false;
    if (el._key === key) return;
    el._key = key;
    dom.mount(el, icons.get('warning', { size: 16 }), h('b', t('verdict')), h('span', fmt.typo(parts.join(', ') + '.')));
    if (wasHidden && el.isConnected && !motion.prefersReduced() && typeof el.animate === 'function') {
      el.animate([{ opacity: 0, transform: 'translateY(-4px)' }, { opacity: 1, transform: 'none' }], { duration: 240, easing: 'cubic-bezier(.2, .8, .2, 1)' });
    }
  }

  function readout(value) {
    return h('span.num.rec-v', isNum(value) ? String(value) : '–', h('small', t('outOf')));
  }
  function paintReadout(el, value) {
    if (!el) return;
    el.firstChild.textContent = isNum(value) ? String(value) : '–';
    el.classList.toggle('is-empty', !isNum(value));
  }

  /**
   * Phone: a full-width 10-segment meter (role="slider") you tap or drag; arrows, Home/End and
   * PageUp/PageDown work from the keyboard. onInput while dragging, onChange on release / key.
   */
  function segSlider(o) {
    const min = o.min, max = o.max;
    const n = max - min + 1;
    let value = isNum(o.value) && o.value >= min ? o.value : null;
    const cells = [];
    for (let i = 0; i < n; i++) cells.push(h('i', { style: { '--i': i } }));
    const el = h('div.rec-seg', {
      role: 'slider', tabindex: '0', 'aria-label': o.label, 'aria-valuemin': String(min), 'aria-valuemax': String(max),
      'data-key': o.key, title: t('sliderHint')
    }, h('span.rec-seg-cells', cells));
    function paint() {
      cells.forEach((c, i) => { c.classList.toggle('on', value !== null && min + i <= value); c.classList.toggle('is-cur', value !== null && min + i === value); });
      if (value === null) { el.removeAttribute('aria-valuenow'); el.setAttribute('aria-valuetext', t('notSet')); }
      else { el.setAttribute('aria-valuenow', String(value)); el.setAttribute('aria-valuetext', t('valueOf', { n: value })); }
    }
    function set(v, commit) {
      const next = Math.max(min, Math.min(max, v));
      const changedValue = next !== value;
      value = next;
      if (changedValue) { paint(); if (o.onInput) o.onInput(value); }
      if (commit && (changedValue || o.commitSame)) o.onChange(value);
    }
    function fromX(x) {
      const r = el.getBoundingClientRect();
      const f = r.width ? (x - r.left) / r.width : 0;
      return min + Math.max(0, Math.min(n - 1, Math.floor(f * n)));
    }
    // A tap sets the value on release; a horizontal drag scrubs live. A vertical swipe scrolls the
    // page (touch-action: pan-y) and its pointercancel restores the previous value.
    let dragging = false, moved = false, startValue = null, startX = 0;
    el.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      dragging = true; moved = false;
      startValue = value; startX = e.clientX;
      try { el.setPointerCapture(e.pointerId); } catch (err) { /* not capturable */ }
    });
    el.addEventListener('pointermove', e => {
      if (!dragging) return;
      if (!moved && Math.abs(e.clientX - startX) < 4) return;
      moved = true;
      set(fromX(e.clientX), false);
    });
    el.addEventListener('pointerup', e => {
      if (!dragging) return;
      dragging = false;
      set(fromX(e.clientX), false);
      if (value !== startValue && value !== null) o.onChange(value);
    });
    el.addEventListener('pointercancel', () => {
      if (!dragging) return;
      dragging = false;
      if (value !== startValue) { value = startValue; paint(); if (o.onInput) o.onInput(value); }
    });
    el.addEventListener('keydown', e => {
      const base = value === null ? min - 1 : value;
      const map = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1, PageUp: 3, PageDown: -3 };
      let next = null;
      if (map[e.key]) next = base + map[e.key];
      else if (e.key === 'Home') next = min;
      else if (e.key === 'End') next = max;
      if (next === null) return;
      e.preventDefault();
      set(Math.max(min, next), true);
    });
    paint();
    el.setValue = v => { value = isNum(v) && v >= min ? v : null; paint(); };
    return el;
  }

  // ================================================================ the check-in
  function build(props) {
    if (props && props.variant === 'readiness') return buildReadiness(props);
    const p = Object.assign({ variant: 'inline', key: 'rec', headingLevel: 2 }, props || {});
    const today = app.today();
    const date = Runs.isDateKey(p.date) && p.date <= today ? p.date : today;
    const isToday = date === today;
    const log = logFor(date);
    const logged = !!log;
    const values = valuesFor(date);
    const phone = app.isPhone();
    const inDialog = p.variant === 'dialog';
    const open = inDialog || !logged || editing.has(date);
    const animate = animateDate === date;
    if (animate) animateDate = null;
    const titleId = dom.uid('rec-t');
    const key = p.key;

    const rootEl = h('section', {
      class: ['rec', open ? 'is-open' : 'is-closed', phone ? 'is-phone' : null, inDialog ? 'rec-in-dialog' : null, animate ? 'rec-anim' : null],
      'data-rec-root': '', 'aria-labelledby': inDialog ? null : titleId
    });
    rootEl._recProps = Object.assign({}, p, { date });
    rootEl._recBuiltAt = Date.now();

    const title = isToday ? t('title') : t('titleDate', { date: fmt.date(date, 'short') });
    const status = statusNode(date, logged);
    const end = h('div.rec-end', inDialog ? null : status);
    if (!open) {
      end.append(h('button.btn.btn-ghost.btn-sm.rec-edit', {
        type: 'button', 'data-key': key + '-edit', 'aria-label': t('editAria'),
        onClick: () => { editing.add(date); animateDate = date; const next = refreshInPlace(rootEl); focusFirst(next); }
      }, icons.get('edit'), t('edit')));
    } else if (logged && !inDialog) {
      end.append(h('button.btn.btn-secondary.btn-sm.rec-done', {
        type: 'button', 'data-key': key + '-done',
        onClick: () => { flush(); editing.delete(date); animateDate = date; const next = refreshInPlace(rootEl); const b = next && next.querySelector('.rec-edit'); if (b) b.focus({ preventScroll: true }); }
      }, t('done')));
    }
    const head = h('div.rec-head',
      inDialog ? null : heading(p.headingLevel, { class: 'eyebrow rec-title', id: titleId }, title),
      open && !inDialog ? h('span.rec-ask', isToday ? t('ask') : t('askDate')) : null,
      end);
    rootEl.append(head);

    if (!open) {
      rootEl.append(summaryStrip(values));
    } else {
      rootEl.append(editor(rootEl, date, values, key, phone));
      if (inDialog || !logged) rootEl.append(h('div.rec-foot', h('p.rec-hint', icons.get('check', { size: 13 }), t('autosave')), inDialog ? status : null));
    }
    rootEl.append(verdictNode(values));
    const err = h('p.rec-error', { role: 'alert', hidden: !lastError }, lastError ? [icons.get('warning', { size: 15 }), h('span', lastError)] : null);
    rootEl.append(err);
    return rootEl;
  }

  function summaryStrip(v) {
    const item = (label, valueNode) => h('div.rec-item', h('span.rec-l', label), valueNode);
    const scaleVal = (n, label) => h('span.rec-sum', charts.meter(isNum(n) ? n : 0, 10, { label: label + ' ' + (isNum(n) ? t('valueOf', { n }) : t('notSet')) }), readout(n));
    return h('div.rec-strip',
      item(tc('field.sleep'), h('span.num.rec-v', isNum(v.sleepHours) ? Format.number(v.sleepHours, { maxDecimals: 1 }) : '–', h('small', ' ' + I18n.t('common.unit.h')))),
      item(tc('field.fatigue'), scaleVal(v.fatigue, tc('field.fatigue'))),
      item(tc('field.soreness'), scaleVal(v.soreness, tc('field.soreness'))));
  }

  function editor(rootEl, date, v, key, phone) {
    const sleepId = dom.uid('rec-sleep');
    const stepper = app.components.create('stepper', {
      value: v.sleepHours, min: 0, max: 24, step: 0.5, decimals: 1, unit: I18n.t('common.unit.h'), start: sleepStart(date),
      label: t('sleepAria'), id: sleepId, key: key + '-sleep',
      onChange: val => setValue(date, 'sleepHours', val, rootEl)
    });
    stepper.classList.add('rec-stepper');
    if (stepper.input) stepper.input.placeholder = Format.number(sleepStart(date), { minDecimals: 1, maxDecimals: 1 });
    const sleep = h('div.rec-item.rec-sleep', h('label.rec-l', { for: sleepId }, tc('field.sleep')), stepper);

    const fatigueRead = readout(v.fatigue);
    const sorenessRead = readout(v.soreness);
    fatigueRead.classList.add('rec-read-fatigue');
    sorenessRead.classList.add('rec-read-soreness');
    paintReadout(fatigueRead, v.fatigue);
    paintReadout(sorenessRead, v.soreness);
    const fLabelId = dom.uid('rec-f'), sLabelId = dom.uid('rec-s');
    let fatigueControl, sorenessControl;
    if (!phone) {
      fatigueControl = app.components.create('scale', {
        min: 1, max: 10, value: v.fatigue, fill: true, key: key + '-fatigue', label: tc('field.fatigue'),
        lowLabel: t('fatigueLow'), highLabel: t('fatigueHigh'),
        onChange: val => { paintReadout(fatigueRead, val); setValue(date, 'fatigue', val, rootEl); }
      });
      sorenessControl = app.components.create('scale', {
        min: 0, max: 10, value: v.soreness, fill: true, key: key + '-soreness', label: tc('field.soreness'),
        lowLabel: t('sorenessLow'), highLabel: t('sorenessHigh'),
        onChange: val => { paintReadout(sorenessRead, val); setValue(date, 'soreness', val, rootEl); }
      });
    } else {
      fatigueControl = h('div.rec-seg-wrap',
        segSlider({ min: 1, max: 10, value: v.fatigue, label: tc('field.fatigue'), key: key + '-fatigue',
          onInput: val => paintReadout(fatigueRead, val), onChange: val => setValue(date, 'fatigue', val, rootEl) }),
        h('div.scale-ends', { 'aria-hidden': 'true' }, h('span', t('fatigueLow')), h('span', t('fatigueHigh'))));
      let slider = null;
      const zero = h('button.rec-zero', {
        type: 'button', 'data-key': key + '-soreness:0', 'aria-pressed': v.soreness === 0 ? 'true' : 'false', 'aria-label': t('noneAria'),
        onClick: () => { zero.setAttribute('aria-pressed', 'true'); slider.setValue(null); paintReadout(sorenessRead, 0); setValue(date, 'soreness', 0, rootEl); }
      }, t('none'));
      slider = segSlider({ min: 1, max: 10, value: v.soreness, label: tc('field.soreness'), key: key + '-soreness',
        onInput: val => {
          const keep = val === null ? valuesFor(date).soreness === 0 : false;
          zero.setAttribute('aria-pressed', keep ? 'true' : 'false');
          paintReadout(sorenessRead, val === null && keep ? 0 : val);
        },
        onChange: val => setValue(date, 'soreness', val, rootEl) });
      sorenessControl = h('div.rec-seg-wrap',
        h('div.rec-seg-row', zero, slider),
        h('div.scale-ends', { 'aria-hidden': 'true' }, h('span'), h('span', t('sorenessHigh'))));
    }
    const fatigue = h('div.rec-item.rec-fatigue', h('div.rec-l-row', h('span.rec-l', { id: fLabelId }, tc('field.fatigue')), fatigueRead), fatigueControl);
    const soreness = h('div.rec-item.rec-soreness', h('div.rec-l-row', h('span.rec-l', { id: sLabelId }, tc('field.soreness')), sorenessRead), sorenessControl);
    return h('div.rec-grid', sleep, fatigue, soreness);
  }

  // ================================================================ 0.6 readiness check (key-session days)
  /** The plan session on a date (derived.plan / weekStrip), or null. */
  function planSessionFor(d, date) {
    const strip = (d.weekStrip || []).find(x => x.date === date && x.planSession);
    if (strip) return strip.planSession;
    const p = d.plan;
    if (!p) return null;
    if (p.today && p.today.date === date) return p.today;
    for (const w of p.weeks || []) for (const day of w.days || []) if (day.date === date && day.session) return day.session;
    return null;
  }
  /** Verdict for a date with the not-yet-saved answers: VeyvoPlanner.readiness when loaded, else readinessLevel. */
  function liveReadiness(date) {
    const values = allValuesFor(date);
    const Planner = root.VeyvoPlanner;
    let d = null;
    try { d = app.derived(); } catch (err) { d = null; }
    const session = d ? planSessionFor(d, date) : null;
    if (Planner && typeof Planner.readiness === 'function' && session && d) {
      try {
        const st = app.state();
        const own = Object.assign({}, logFor(date) || { date, sleepHours: null, fatigue: null, soreness: null, note: '' }, values, { date });
        const logs = (st.recoveryLogs || []).filter(l => l.date !== date).concat([own]).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
        const r = Planner.readiness({ recoveryLogs: logs, runs: d.runs || st.runHistory || [], today: date, session, assessment: d.fitness || null, safety: (st.training || {}).safety || null });
        if (r && r.level) {
          const answered = READY_FIELDS.some(f => values[f] !== null) || values.fatigue !== null || values.soreness !== null;
          return answered || r.level !== 'green' ? { level: r.level, reasons: (r.reasons || []).map(c => (typeof c === 'string' ? { code: c } : c)), session, choices: choicesOf(session, r, d) } : null;
        }
      } catch (err) { console.error('readiness', err); }
    }
    const local = readinessLevel(values);
    return local ? Object.assign(local, { session, choices: choicesOf(session, local, d) }) : null;
  }
  /** What the runner may choose today (VeyvoPlanner.readinessChoices); "move" only when tomorrow really takes it. */
  function choicesOf(session, verdictNow, d) {
    const Planner = root.VeyvoPlanner;
    if (!session && d && d.plan) return []; // the plan has nothing today (an ill day): nothing to shorten or swap
    if (!session || !Planner || typeof Planner.readinessChoices !== 'function') return (CHOICES[verdictNow.level] || []).slice();
    const list = Planner.readinessChoices(session, verdictNow);
    if (list.indexOf('move') < 0 || typeof Planner.moveTargets !== 'function') return list;
    const targets = Planner.moveTargets({ materialized: d.plan, date: session.date });
    const tomorrow = Runs.addDays(session.date, 1);
    return targets.allowed.some(x => x.date === tomorrow) ? list : list.filter(x => x !== 'move');
  }
  /** The headline: a race and a test have their own (they are never shortened or moved by a tired day). */
  function verdictText(v) {
    const type = v.session ? (v.session.softened && v.session.softened.from) || v.session.type : null;
    const key = (type === 'race' || type === 'tuneUp') && v.level !== 'green' ? (v.level === 'red' ? 'redRace' : 'yellowRace')
      : (type === 'timeTrial' || type === 'talkTest') && v.level === 'red' ? 'redTest' : null;
    if (key && I18n.has('planner.readiness.' + key)) return app.t('planner.readiness.' + key) + '.';
    if ((type === 'timeTrial' || type === 'talkTest') && v.level === 'yellow') return t('ready.verdict.yellowTest');
    return t('ready.verdict.' + (v.level === 'yellow' && v.choices.indexOf('move') >= 0 ? 'yellowMove' : v.level));
  }
  function reasonText(r, values) {
    const code = r && r.code;
    if (!code) return '';
    const n = isNum(r.n) ? r.n : code === 'readiness' ? values.readiness : code === 'fatigue' ? values.fatigue : code === 'soreness' ? values.soreness : null;
    if (I18n.has('recovery.ready.reason.' + code)) return t('ready.reason.' + code, { n: n === null || n === undefined ? '' : n });
    if (code === 'lowReadiness') return t('ready.reason.readiness', { n: values.readiness });
    if (I18n.has('planner.readiness.reason.' + code)) return app.t('planner.readiness.reason.' + code, r.params || {});
    return '';
  }

  function chooseReadiness(date, kind) {
    const today = app.today();
    const r = app.update(s => {
      let st = s;
      // one readiness choice per date: drop the other ones first
      CHOICE_KINDS.forEach(k => {
        if (k === kind) return;
        const res = Store.removeOverride ? Store.removeOverride(st, date, k) : null;
        if (res && res.ok) st = res.state;
      });
      const input = { date, kind, reason: 'readiness' };
      if (kind === 'move') input.to = Runs.addDays(date, 1);
      const res = Store.addOverride ? Store.addOverride(st, input, { today }) : { ok: false, errors: ['override-invalid'] };
      return res.ok ? res.state : res;
    }, { reason: 'readiness-choice', toast: t('ready.saved.' + kind), undo: true });
    if (!r.ok) app.toast(t('error', { message: (r.errors || []).map(c => (I18n.has('store.error.' + c) ? app.t('store.error.' + c) : c)).join(' ') }), { kind: 'error' });
  }

  function fillReady(el, date, key) {
    const v = liveReadiness(date);
    const values = allValuesFor(date);
    const sig = v ? v.level + '|' + v.reasons.map(r => r.code).join(',') + '|' + v.choices.join(',') + '|' + (v.session ? v.session.type : '') : '';
    if (el._sig === sig && el._sigOverrides === overridesSig(date)) return;
    el._sig = sig;
    el._sigOverrides = overridesSig(date);
    el.className = 'rec-ready-verdict' + (v ? ' is-' + v.level : ' is-empty');
    if (!v) { dom.mount(el, h('p.rec-ready-empty', t('ready.empty'))); return; }
    const reasons = v.reasons.map(r => reasonText(r, values)).filter(Boolean);
    const parts = [
      h('p.rec-ready-line', h('span.rec-ready-dot', { 'aria-hidden': 'true' }), h('b', verdictText(v))),
      reasons.length ? h('p.rec-ready-why', fmt.typo(t('ready.why', { list: reasons.join(', ') }))) : null
    ];
    const options = v.choices;
    if (options.length && v.session) {
      const st = app.state();
      const own = readinessChoice(st.training && st.training.overrides, date, v.level);
      // a shortened main set is what the plan does by itself on a yellow day; nothing else is chosen for the runner
      const current = options.indexOf(own.kind) >= 0 ? own : { kind: null, explicit: false };
      const buttons = options.map(kind => h('button', {
        type: 'button', class: ['btn', 'btn-sm', current.kind === kind ? 'btn-secondary' : 'btn-ghost', 'rec-ready-choice'],
        'aria-pressed': current.kind === kind ? 'true' : 'false', 'data-key': key + '-choice:' + kind,
        onClick: () => { if (!(current.kind === kind && current.explicit)) { flush(); chooseReadiness(date, kind); } }
      }, current.kind === kind ? icons.get('check', { size: 14 }) : null, t('ready.choice.' + kind)));
      parts.push(h('div.rec-ready-choices', { role: 'group', 'aria-label': t('ready.choiceLabel') }, buttons));
    }
    dom.mount(el, parts);
    if (el.isConnected && !motion.prefersReduced() && typeof el.animate === 'function' && el._painted) {
      el.animate([{ opacity: 0.4 }, { opacity: 1 }], { duration: 220, easing: 'cubic-bezier(.2, .8, .2, 1)' });
    }
    el._painted = true;
  }
  function overridesSig(date) {
    const st = app.state();
    return JSON.stringify(((st && st.training && st.training.overrides) || []).filter(o => o.date === date));
  }

  function yesNo(date, field, label, aria, key, value, rootEl) {
    const id = dom.uid('rec-yn');
    const seg = app.components.create('segmented', {
      options: [{ value: 'yes', label: tc('button.yes') }, { value: 'no', label: tc('button.no') }],
      value: value === true ? 'yes' : value === false ? 'no' : null,
      label: aria, key: key,
      onChange: v => setValue(date, field, v === 'yes', rootEl)
    });
    seg.classList.add('rec-yn');
    return h('div.rec-ready-yn', h('span.rec-l', { id }, label), seg);
  }

  function buildReadiness(props) {
    const p = Object.assign({ key: 'rec-ready', headingLevel: 3 }, props || {});
    const today = app.today();
    const date = Runs.isDateKey(p.date) && p.date <= today ? p.date : today;
    const key = p.key;
    const v = allValuesFor(date);
    const titleId = dom.uid('rec-t');
    const rootEl = h('section', { class: ['rec', 'rec-ready', 'is-open', app.isPhone() ? 'is-phone' : null], 'data-rec-root': '', 'aria-labelledby': titleId });
    rootEl._recProps = Object.assign({}, p, { date, variant: 'readiness' });
    rootEl._recBuiltAt = Date.now();

    const status = statusNode(date, !!logFor(date) && READY_FIELDS.some(f => logFor(date)[f] !== null && logFor(date)[f] !== undefined));
    rootEl.append(h('div.rec-head', heading(p.headingLevel, { class: 'eyebrow rec-title', id: titleId }, t('ready.title')), h('div.rec-end', status)));

    const ask = h('div.rec-item.rec-ready-ask',
      h('span.rec-l', t('ready.ask')),
      h('div.rec-ready-yns',
        yesNo(date, 'ill', t('ready.ill'), t('ready.illAria'), key + '-ill', v.ill, rootEl),
        yesNo(date, 'pain', t('ready.pain'), t('ready.painAria'), key + '-pain', v.pain, rootEl)));
    const recLabel = dom.uid('rec-r');
    const scale = app.components.create('scale', {
      min: 1, max: 5, value: v.readiness, fill: true, key: key + '-readiness', label: t('ready.recovery'),
      lowLabel: t('ready.recoveryLow'), highLabel: t('ready.recoveryHigh'),
      onChange: val => setValue(date, 'readiness', val, rootEl)
    });
    scale.classList.add('rec-ready-scale');
    const recovery = h('div.rec-item.rec-ready-rec', h('span.rec-l', { id: recLabel }, t('ready.recovery')), scale);
    const hrId = dom.uid('rec-hr');
    const lastHr = (app.state().recoveryLogs || []).filter(l => l.date < date && isNum(l.restingHr));
    const stepper = app.components.create('stepper', {
      value: v.restingHr, min: 30, max: 120, step: 1, decimals: 0, unit: I18n.t('common.unit.bpm'),
      start: lastHr.length ? lastHr[lastHr.length - 1].restingHr : 60,
      label: t('ready.hrAria'), id: hrId, key: key + '-hr',
      onChange: val => setValue(date, 'restingHr', val, rootEl)
    });
    stepper.classList.add('rec-stepper');
    const hr = h('div.rec-item.rec-ready-hr', h('label.rec-l', { for: hrId }, t('ready.hr'), h('span.rec-opt', ' · ' + t('ready.optional'))), stepper);
    rootEl.append(h('div.rec-ready-grid', ask, recovery, hr));

    const verdictEl = h('div.rec-ready-verdict', { 'aria-live': 'polite' });
    fillReady(verdictEl, date, key);
    rootEl.append(verdictEl);
    const err = h('p.rec-error', { role: 'alert', hidden: !lastError }, lastError ? [icons.get('warning', { size: 15 }), h('span', lastError)] : null);
    rootEl.append(err);
    return rootEl;
  }

  /** Live repaint between saves: only the verdict line (the controls paint themselves). */
  function paintLive(rootEl) {
    if (!rootEl || !rootEl.isConnected) return;
    const date = rootEl._recProps && rootEl._recProps.date;
    if (rootEl._recProps && rootEl._recProps.variant === 'readiness') {
      const ready = rootEl.querySelector('.rec-ready-verdict');
      if (ready) fillReady(ready, date, rootEl._recProps.key);
      const e = rootEl.querySelector('.rec-error');
      if (e && !lastError) { e.hidden = true; e.replaceChildren(); }
      return;
    }
    const el = rootEl.querySelector('.rec-verdict');
    if (el) fillVerdict(el, verdict(valuesFor(date)));
    const err = rootEl.querySelector('.rec-error');
    if (err && !lastError) { err.hidden = true; err.replaceChildren(); }
  }

  function focusFirst(el) {
    if (!el) return;
    const target = el.querySelector('.rec-fatigue .scale [tabindex="0"]') || el.querySelector('.rec-fatigue .rec-seg') || el.querySelector('.rec-done');
    if (target) target.focus({ preventScroll: true });
  }

  /** Rebuilds one instance where it stands (keeps keyboard focus by data-key). */
  function refreshInPlace(el) {
    if (!el || !el.isConnected || !el._recProps) return null;
    const active = doc.activeElement;
    const key = active && el.contains(active) ? active.getAttribute('data-key') : null;
    const next = build(el._recProps);
    el.replaceWith(next);
    if (key) {
      const target = next.querySelector('[data-key="' + (root.CSS && CSS.escape ? CSS.escape(key) : key) + '"]');
      if (target) target.focus({ preventScroll: true });
    }
    return next;
  }

  app.components.register('recoveryCheckin', props => build(props));

  app.dialogs.register('recovery', {
    open(params) {
      const today = app.today();
      const p = params || {};
      const date = Runs.isDateKey(p.date) && p.date <= today ? p.date : today;
      const body = build({ date, variant: 'dialog', key: 'rec-dlg' });
      const done = h('button.btn.btn-primary', { type: 'button', 'data-key': 'rec-dlg-close' }, tc('button.done'));
      const d = app.dialogs.create({
        title: t('dialogTitle'), eyebrow: date === today ? tc('today') : fmt.date(date, 'long'),
        size: 'sm', kind: 'modal', className: 'rec-dlg', body, actions: [done],
        initialFocus: body.querySelector('.scale [tabindex="0"], .rec-seg') || done,
        onClose: () => flush()
      });
      done.addEventListener('click', () => d.close());
      return d;
    }
  });

  UI.recovery = { verdict, merge, flush, readinessLevel, readinessChoice, CHOICES, FIELDS, READY_FIELDS, ALL_FIELDS };
})(globalThis);
