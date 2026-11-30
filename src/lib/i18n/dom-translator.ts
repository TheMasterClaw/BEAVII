// Runtime DOM translator. The site is written in English; when another language is picked, this walks the rendered
// page, collects every visible text node (plus placeholder/title/aria-label/alt), translates them in batches through
// /api/translate, and rewrites them in place. A MutationObserver keeps up with React re-renders, client navigation,
// dialogs and live data, so no page needs translation keys.
//
// It only ever changes a text node's value (never adds, moves or removes nodes), so React's reconciliation stays
// intact: when React writes new English text, the observer sees it and translates it again.
//
// Opt an element out with translate="no", class "notranslate" or data-no-translate.

import { LANGUAGE_BY_CODE, SOURCE_LANGUAGE } from './languages';

const ATTRS = ['placeholder', 'title', 'aria-label', 'alt'] as const;
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'CODE', 'PRE', 'KBD', 'SAMP', 'TEXTAREA', 'SVG', 'MATH', 'TEMPLATE', 'IFRAME', 'CANVAS']);
const OPT_OUT = '[translate="no"], .notranslate, [data-no-translate]';
const HAS_LETTER = /\p{L}/u;
const ONLY_HEX_OR_ADDRESS = /^(0x)?[0-9a-f]{4,}(…|\.\.\.)?([0-9a-f]{2,})?$/i;
const URLISH = /^(https?:\/\/|www\.)\S+$/i;
const ROMAN_NUMERAL = /^[IVXLCDM]+\.?$/;
const BATCH_TEXTS = 60;
const BATCH_CHARS = 16000;
const MAX_LEN = 2000;
const STORAGE_PREFIX = 'i18n:v1:';
const STORAGE_MAX_ENTRIES = 4000;

interface Rec {
  orig: string;
  applied: string;
}

function split(value: string) {
  const lead = value.match(/^\s*/)![0];
  const trail = value.slice(lead.length).match(/\s*$/)![0];
  return { lead, core: value.slice(lead.length, value.length - trail.length), trail };
}

function translatable(core: string) {
  return core.length > 0 && core.length <= MAX_LEN && HAS_LETTER.test(core) && !ONLY_HEX_OR_ADDRESS.test(core) && !URLISH.test(core) && !ROMAN_NUMERAL.test(core);
}

function skipElement(el: Element | null): boolean {
  if (!el) return true;
  if (SKIP_TAGS.has(el.tagName.toUpperCase())) return true;
  if (el.closest(OPT_OUT)) return true;
  if (el.closest('svg, [contenteditable=""], [contenteditable="true"]')) return true;
  // In <head>, only the document title is visible text.
  if (el.closest('head') && el.tagName !== 'TITLE') return true;
  return false;
}

export class DomTranslator {
  private lang = SOURCE_LANGUAGE;
  private textRecs = new WeakMap<Text, Rec>();
  private attrRecs = new WeakMap<Element, Map<string, Rec>>();
  private tracked = new Set<Text>();
  private trackedAttrEls = new Set<Element>();
  private cache = new Map<string, string>();
  private pending = new Set<string>();
  private inflight = new Set<string>();
  private failures = new Map<string, number>();
  private waiting = new Set<Text | Element>();
  private observer: MutationObserver | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private onBusy?: (busy: boolean) => void;

  constructor(opts: { onBusy?: (busy: boolean) => void } = {}) {
    this.onBusy = opts.onBusy;
  }

  setLanguage(lang: string) {
    if (!LANGUAGE_BY_CODE.has(lang)) lang = SOURCE_LANGUAGE;
    if (lang === this.lang) return;
    this.stop();
    this.restore();
    this.lang = lang;

    const html = document.documentElement;
    html.lang = lang;
    html.dir = LANGUAGE_BY_CODE.get(lang)?.rtl ? 'rtl' : 'ltr';
    if (lang === SOURCE_LANGUAGE) return;

    this.loadCache();
    this.scan(document.documentElement);
    this.observer = new MutationObserver((muts) => this.onMutations(muts));
    this.observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: [...ATTRS],
    });
  }

  destroy() {
    this.stop();
    this.restore();
    this.lang = SOURCE_LANGUAGE;
  }

  private stop() {
    this.observer?.disconnect();
    this.observer = null;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.pending.clear();
    this.waiting.clear();
    this.failures.clear();
    this.saveNow();
  }

  /** Put every translated string back to its English original. */
  private restore() {
    for (const node of this.tracked) {
      const rec = this.textRecs.get(node);
      if (rec && node.nodeValue === rec.applied) node.nodeValue = rec.orig;
    }
    for (const el of this.trackedAttrEls) {
      for (const [name, rec] of this.attrRecs.get(el) ?? []) {
        if (el.getAttribute(name) === rec.applied) el.setAttribute(name, rec.orig);
      }
    }
    this.tracked.clear();
    this.trackedAttrEls.clear();
    this.textRecs = new WeakMap();
    this.attrRecs = new WeakMap();
    this.cache.clear();
    this.inflight.clear();
  }

  private onMutations(muts: MutationRecord[]) {
    for (const m of muts) {
      if (m.type === 'characterData') this.handleText(m.target as Text);
      else if (m.type === 'attributes') this.handleAttr(m.target as Element, m.attributeName!);
      else m.addedNodes.forEach((n) => this.scan(n));
    }
    this.scheduleFlush();
  }

  private scan(root: Node) {
    if (root.nodeType === Node.TEXT_NODE) {
      this.handleText(root as Text);
      return;
    }
    if (root.nodeType !== Node.ELEMENT_NODE) return;
    const el = root as Element;
    if (skipElement(el)) return;

    const walker = document.createTreeWalker(el, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => {
        if (n.nodeType === Node.ELEMENT_NODE) {
          const e = n as Element;
          if (SKIP_TAGS.has(e.tagName.toUpperCase()) || e.matches(OPT_OUT) || e.tagName.toLowerCase() === 'svg') {
            return NodeFilter.FILTER_REJECT;
          }
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    for (let n: Node | null = walker.currentNode; n; n = walker.nextNode()) {
      if (n.nodeType === Node.TEXT_NODE) this.handleText(n as Text, true);
      else for (const a of ATTRS) if ((n as Element).hasAttribute(a)) this.handleAttr(n as Element, a, true);
    }
    this.scheduleFlush();
  }

  private handleText(node: Text, parentChecked = false) {
    const value = node.nodeValue ?? '';
    let rec = this.textRecs.get(node);
    if (rec && value === rec.applied) {
      if (value !== rec.orig) return; // our own write
    } else {
      if (!parentChecked && skipElement(node.parentElement)) return;
      rec = { orig: value, applied: value };
    }
    const { lead, core, trail } = split(rec.orig);
    if (!translatable(core)) return;
    this.textRecs.set(node, rec);
    this.tracked.add(node);

    const tr = this.cache.get(core);
    if (tr !== undefined) {
      const next = lead + tr + trail;
      rec.applied = next;
      if (node.nodeValue !== next) node.nodeValue = next;
    } else {
      rec.applied = value;
      this.request(core);
      this.waiting.add(node);
    }
  }

  private handleAttr(el: Element, name: string, parentChecked = false) {
    const value = el.getAttribute(name);
    if (value == null) return;
    let recs = this.attrRecs.get(el);
    let rec = recs?.get(name);
    if (rec && value === rec.applied) {
      if (value !== rec.orig) return;
    } else {
      if (!parentChecked && skipElement(el)) return;
      rec = { orig: value, applied: value };
    }
    const core = rec.orig.trim();
    if (!translatable(core)) return;
    if (!recs) this.attrRecs.set(el, (recs = new Map()));
    recs.set(name, rec);
    this.trackedAttrEls.add(el);

    const tr = this.cache.get(core);
    if (tr !== undefined) {
      rec.applied = tr;
      if (value !== tr) el.setAttribute(name, tr);
    } else {
      rec.applied = value;
      this.request(core);
      this.waiting.add(el);
    }
  }

  private request(core: string) {
    if (!this.inflight.has(core) && (this.failures.get(core) ?? 0) < 3) this.pending.add(core);
  }

  private scheduleFlush(delay = 40) {
    if (this.flushTimer || this.pending.size === 0) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, delay);
  }

  private async flush() {
    const lang = this.lang;
    const all = [...this.pending];
    this.pending.clear();
    if (!all.length) return;

    const batches: string[][] = [];
    let cur: string[] = [];
    let chars = 0;
    for (const t of all) {
      if (cur.length && (cur.length >= BATCH_TEXTS || chars + t.length > BATCH_CHARS)) {
        batches.push(cur);
        cur = [];
        chars = 0;
      }
      cur.push(t);
      chars += t.length;
      this.inflight.add(t);
    }
    if (cur.length) batches.push(cur);

    this.onBusy?.(true);
    await Promise.all(
      batches.map(async (texts) => {
        try {
          const res = await fetch('/api/translate', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ target: lang, texts }),
          });
          if (!res.ok) throw new Error(String(res.status));
          const data: { translations: string[] } = await res.json();
          if (lang !== this.lang) return;
          texts.forEach((t, i) => {
            const tr = data.translations[i];
            if (typeof tr === 'string') this.cache.set(t, tr);
          });
        } catch {
          if (lang !== this.lang) return;
          for (const t of texts) this.failures.set(t, (this.failures.get(t) ?? 0) + 1);
        } finally {
          for (const t of texts) this.inflight.delete(t);
        }
      })
    );
    if (lang !== this.lang) return;
    this.onBusy?.(this.pending.size > 0);

    // Re-apply to everything that was waiting; failed strings get re-queued (up to 3 tries).
    const waiting = [...this.waiting];
    this.waiting.clear();
    for (const n of waiting) {
      if (!n.isConnected) continue;
      if (n.nodeType === Node.TEXT_NODE) this.handleText(n as Text, true);
      else for (const a of ATTRS) if ((n as Element).hasAttribute(a)) this.handleAttr(n as Element, a, true);
    }
    this.pruneDetached();
    this.scheduleSave();
    this.scheduleFlush(this.failures.size ? 4000 : 40);
  }

  private pruneDetached() {
    for (const n of this.tracked) if (!n.isConnected) this.tracked.delete(n);
    for (const e of this.trackedAttrEls) if (!e.isConnected) this.trackedAttrEls.delete(e);
  }

  private loadCache() {
    this.cache.clear();
    try {
      const raw = localStorage.getItem(STORAGE_PREFIX + this.lang);
      if (raw) for (const [k, v] of Object.entries(JSON.parse(raw) as Record<string, string>)) this.cache.set(k, v);
    } catch {
      /* corrupt or unavailable storage: start empty */
    }
  }

  private scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.saveNow(), 1000);
  }

  private saveNow() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (this.lang === SOURCE_LANGUAGE || this.cache.size === 0) return;
    try {
      const entries = [...this.cache].slice(-STORAGE_MAX_ENTRIES);
      localStorage.setItem(STORAGE_PREFIX + this.lang, JSON.stringify(Object.fromEntries(entries)));
    } catch {
      /* quota exceeded: keep the in-memory cache only */
    }
  }
}
