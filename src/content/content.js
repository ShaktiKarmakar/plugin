/**
 * On-demand content script: accessibility-tree snapshots with stable element refs,
 * natural-language element finding, form filling, readable text extraction,
 * element geometry for trusted (CDP) input, visual highlight feedback and
 * synthetic-event fallbacks (including React/Vue controlled inputs).
 *
 * Injected repeatedly by the service worker; the guard keeps one instance (and one
 * ref registry) per document so refs stay stable between calls.
 */

(() => {
  if (window.__tabSocketInjected) return;
  window.__tabSocketInjected = true;

  // Refs are "ref_<tag>_<n>". The tag is random per document, so a ref issued on an earlier
  // page (or another tab) can never resolve to an unrelated element here. Nothing is written
  // into the page DOM: the WeakRef map in this isolated world is the only source of truth.
  const DOC_TAG = Array.from(crypto.getRandomValues(new Uint8Array(3)), (b) =>
    String.fromCharCode(97 + (b % 26))
  ).join('');
  const PICK_ATTR = 'data-tabsocket-pick';
  let refSeq = 0;
  const refByEl = new WeakMap();
  const elByRef = new Map(); // number -> WeakRef<Element>

  // ------------------------------------------------------------------ refs

  function refFor(el) {
    let n = refByEl.get(el);
    if (!n) {
      n = ++refSeq;
      refByEl.set(el, n);
      elByRef.set(n, typeof WeakRef === 'function' ? new WeakRef(el) : { deref: () => el });
    }
    return `ref_${DOC_TAG}_${n}`;
  }

  /** -> { n, stale }. Bare "ref_12" / 12 are accepted for this document only. */
  function parseRef(ref, elementId) {
    if (ref !== undefined && ref !== null && ref !== '') {
      const text = String(ref).trim();
      const tagged = text.match(/^ref_([a-z]{3})_(\d+)$/);
      if (tagged) return { n: Number(tagged[2]), stale: tagged[1] !== DOC_TAG };
      const bare = text.match(/^(?:ref_)?(\d+)$/);
      return { n: bare ? Number(bare[1]) : NaN, stale: false };
    }
    if (elementId !== undefined && elementId !== null) return { n: Number(elementId), stale: false };
    return { n: NaN, stale: false };
  }

  function resolveRef(ref, elementId) {
    const { n, stale } = parseRef(ref, elementId);
    if (stale || !Number.isFinite(n)) return null;
    const el = elByRef.get(n)?.deref();
    if (el && el.isConnected) return el;
    if (!el) elByRef.delete(n);
    return null;
  }

  function sweepRefs() {
    for (const [n, weak] of elByRef) {
      const el = weak.deref();
      if (!el || !el.isConnected) elByRef.delete(n);
    }
  }

  function missingRef(ref, elementId) {
    const label = ref || (elementId !== undefined ? `ref_${elementId}` : '(none)');
    if (parseRef(ref, elementId).stale) {
      return {
        ok: false,
        stale_ref: true,
        error: `The page changed since ${label} was issued (navigation or reload). Call read_page or find again to get fresh refs.`,
      };
    }
    return {
      ok: false,
      error: `Element ${label} not found. It may have been removed; call read_page or find again to get fresh refs.`,
    };
  }

  /** Tags one element with a single-use token so the service worker can hand it to CDP. */
  function markElement({ ref, element_id, token } = {}) {
    const el = resolveRef(ref, element_id);
    if (!el) return missingRef(ref, element_id);
    if (typeof token !== 'string' || !/^[\w-]{16,64}$/.test(token)) return { ok: false, error: 'Bad token.' };
    el.setAttribute(PICK_ATTR, token);
    setTimeout(() => {
      if (el.getAttribute(PICK_ATTR) === token) el.removeAttribute(PICK_ATTR);
    }, 5000);
    return { ok: true };
  }

  // ------------------------------------------------------------------ roles & names

  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'checkbox', 'radio',
    'switch', 'slider', 'spinbutton', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
    'option', 'treeitem',
  ]);

  const LANDMARK_ROLES = new Set([
    'banner', 'navigation', 'main', 'contentinfo', 'complementary', 'form', 'search',
    'region', 'dialog', 'alertdialog', 'alert', 'status',
  ]);

  const STRUCTURE_ROLES = new Set([
    'heading', 'list', 'listitem', 'table', 'row', 'cell', 'columnheader', 'rowheader',
    'img', 'image', 'paragraph', 'figure', 'article', 'menu', 'menubar', 'tablist',
    'tabpanel', 'toolbar', 'tree', 'grid', 'group',
  ]);

  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'PATH', 'META', 'LINK', 'HEAD']);

  function implicitRole(el) {
    const tag = el.tagName;
    switch (tag) {
      case 'A':
        return el.hasAttribute('href') ? 'link' : null;
      case 'BUTTON':
      case 'SUMMARY':
        return 'button';
      case 'INPUT': {
        const type = (el.getAttribute('type') || 'text').toLowerCase();
        if (type === 'hidden') return null;
        if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
        if (type === 'checkbox') return 'checkbox';
        if (type === 'radio') return 'radio';
        if (type === 'range') return 'slider';
        if (type === 'number') return 'spinbutton';
        if (type === 'search') return 'searchbox';
        if (type === 'file') return 'button';
        return 'textbox';
      }
      case 'TEXTAREA':
        return 'textbox';
      case 'SELECT':
        return el.multiple || Number(el.size) > 1 ? 'listbox' : 'combobox';
      case 'OPTION':
        return 'option';
      case 'H1': case 'H2': case 'H3': case 'H4': case 'H5': case 'H6':
        return 'heading';
      case 'IMG':
        return el.getAttribute('alt') === '' ? null : 'img';
      case 'NAV': return 'navigation';
      case 'MAIN': return 'main';
      case 'HEADER': return el.closest('article,section,main,aside,nav') ? null : 'banner';
      case 'FOOTER': return el.closest('article,section,main,aside,nav') ? null : 'contentinfo';
      case 'ASIDE': return 'complementary';
      case 'FORM': return 'form';
      case 'SECTION': return el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby') ? 'region' : null;
      case 'ARTICLE': return 'article';
      case 'DIALOG': return 'dialog';
      case 'UL': case 'OL': return 'list';
      case 'LI': return 'listitem';
      case 'TABLE': return 'table';
      case 'TR': return 'row';
      case 'TD': return 'cell';
      case 'TH': return 'columnheader';
      case 'LABEL': return 'label';
      case 'P': return 'paragraph';
      case 'FIGURE': return 'figure';
      case 'IFRAME': return 'iframe';
      default:
        break;
    }
    if (el.isContentEditable && (el.getAttribute('contenteditable') !== null)) return 'textbox';
    return null;
  }

  function getRole(el) {
    const explicit = el.getAttribute('role');
    if (explicit) {
      const first = explicit.trim().split(/\s+/)[0];
      if (first && first !== 'presentation' && first !== 'none') return first;
    }
    return implicitRole(el);
  }

  function cleanText(str, maxLen = 120) {
    const normalized = String(str ?? '').replace(/\s+/g, ' ').trim();
    if (normalized.length <= maxLen) return normalized;
    return `${normalized.slice(0, maxLen - 1)}…`;
  }

  function textOfIds(ids) {
    return ids
      .split(/\s+/)
      .map((id) => document.getElementById(id))
      .filter(Boolean)
      .map((n) => n.innerText || n.textContent || '')
      .join(' ');
  }

  function accessibleName(el, role) {
    const aria = el.getAttribute('aria-label');
    if (aria && aria.trim()) return cleanText(aria, 100);
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const t = textOfIds(labelledBy);
      if (t.trim()) return cleanText(t, 100);
    }
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      if (el.id) {
        try {
          const lbl = el.getRootNode().querySelector?.(`label[for="${CSS.escape(el.id)}"]`);
          if (lbl?.innerText?.trim()) return cleanText(lbl.innerText, 100);
        } catch {
          // ignore
        }
      }
      const wrapping = el.closest('label');
      if (wrapping?.innerText?.trim()) return cleanText(wrapping.innerText, 100);
      const type = (el.getAttribute('type') || '').toLowerCase();
      if (['submit', 'button', 'reset'].includes(type) && el.value) return cleanText(el.value, 100);
      const ph = el.getAttribute('placeholder');
      if (ph) return cleanText(ph, 100);
      // Never fall back to a select's option text or an input's value as its name.
      return cleanText(el.getAttribute('title') || el.getAttribute('name') || '', 100);
    }
    if (tag === 'IMG') return cleanText(el.getAttribute('alt') || el.getAttribute('title') || '', 100);
    if (tag === 'IFRAME') return cleanText(el.getAttribute('title') || el.getAttribute('src') || '', 100);
    if (role && (INTERACTIVE_ROLES.has(role) || role === 'heading' || role === 'label' || role === 'cell' ||
      role === 'columnheader' || role === 'listitem' || role === 'paragraph' || role === 'option')) {
      const t = el.innerText ?? el.textContent ?? '';
      if (t.trim()) return cleanText(t, role === 'paragraph' ? 200 : 100);
    }
    const title = el.getAttribute('title');
    if (title) return cleanText(title, 100);
    return '';
  }

  function isInteractive(el, role) {
    if (role && INTERACTIVE_ROLES.has(role)) return true;
    if (el.isContentEditable && el.getAttribute('contenteditable') !== null) return true;
    if (el.hasAttribute('onclick')) return true;
    const tabindex = el.getAttribute('tabindex');
    if (tabindex !== null && Number(tabindex) >= 0 && el.tagName !== 'BODY') return true;
    return false;
  }

  function isVisible(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (el.hidden) return false;
    // Fast path: checkVisibility runs in native C++ without allocating a CSSStyleDeclaration.
    // Only fall back to getComputedStyle when false, to rescue display: contents containers.
    if (typeof el.checkVisibility === 'function') {
      if (el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return true;
      const style = window.getComputedStyle(el);
      return (
        style.display === 'contents' &&
        style.visibility !== 'hidden' &&
        style.visibility !== 'collapse' &&
        parseFloat(style.opacity) !== 0
      );
    }
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
      return false;
    }
    if (parseFloat(style.opacity) === 0) return false;
    return true;
  }

  function hasBox(el) {
    const rect = el.getBoundingClientRect();
    return rect.width > 1 && rect.height > 1;
  }

  function inViewport(el) {
    const r = el.getBoundingClientRect();
    return r.bottom > 0 && r.right > 0 && r.top < window.innerHeight && r.left < window.innerWidth;
  }

  function elementState(el, role) {
    const parts = [];
    const tag = el.tagName;
    if (role === 'heading') {
      const level = el.getAttribute('aria-level') || (/^H(\d)$/.exec(tag) || [])[1];
      if (level) parts.push(`level=${level}`);
    }
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'checkbox' || type === 'radio') {
        parts.push(el.checked ? 'checked' : 'unchecked');
      } else if (type === 'password') {
        if (el.value) parts.push('value="••••••"');
      } else if (!['submit', 'button', 'reset', 'image'].includes(type)) {
        if (type !== 'text' && tag === 'INPUT') parts.push(`type=${type}`);
        if (el.value) parts.push(`value="${cleanText(el.value, 60)}"`);
        const ph = el.getAttribute('placeholder');
        if (ph) parts.push(`placeholder="${cleanText(ph, 50)}"`);
      }
      if (el.required) parts.push('required');
    } else if (tag === 'SELECT') {
      const selected = Array.from(el.selectedOptions || []).map((o) => o.text.trim());
      if (selected.length) parts.push(`selected="${cleanText(selected.join(', '), 60)}"`);
      parts.push(`options=${el.options.length}`);
    } else if (el.isContentEditable && el.getAttribute('contenteditable') !== null) {
      const t = cleanText(el.innerText, 60);
      if (t) parts.push(`value="${t}"`);
    }
    const ariaChecked = el.getAttribute('aria-checked');
    if (ariaChecked && tag !== 'INPUT') parts.push(ariaChecked === 'true' ? 'checked' : `checked=${ariaChecked}`);
    const expanded = el.getAttribute('aria-expanded');
    if (expanded) parts.push(expanded === 'true' ? 'expanded' : 'collapsed');
    if (el.getAttribute('aria-selected') === 'true') parts.push('selected');
    if (el.getAttribute('aria-pressed') === 'true') parts.push('pressed');
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') parts.push('disabled');
    if (tag === 'A' && el.getAttribute('href')) {
      parts.push(`href="${cleanText(el.getAttribute('href'), 80)}"`);
    }
    return parts;
  }

  function directText(el) {
    let t = '';
    for (const child of el.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) t += child.textContent;
    }
    return cleanText(t, 160);
  }

  /** Open or closed shadow root. Extensions may read closed roots; page scripts cannot. */
  function shadowOf(el) {
    if (el.shadowRoot) return el.shadowRoot;
    try {
      return chrome.dom?.openOrClosedShadowRoot?.(el) || null;
    } catch {
      return null;
    }
  }

  function childElements(el) {
    const kids = [];
    const shadow = shadowOf(el);
    // Our own overlay and approval card are not page content.
    if (shadow && el.tagName !== 'OMNI-AGENT-OVERLAY' && el.tagName !== 'TABSOCKET-APPROVAL') kids.push(...shadow.children);
    if (el.tagName === 'SLOT') {
      kids.push(...(el.assignedElements?.({ flatten: true }) || []));
    }
    kids.push(...el.children);
    if (el.tagName === 'IFRAME') {
      try {
        const body = el.contentDocument?.body;
        if (body) kids.push(body);
      } catch {
        // cross-origin iframe: not reachable from the content script
      }
    }
    return kids;
  }

  // ------------------------------------------------------------------ read_page

  function readPage({ filter = 'all', ref_id, depth, max_chars } = {}) {
    const maxDepth = Math.max(1, Math.min(60, Number(depth) || 25));
    const budget = Math.max(2000, Math.min(60000, Number(max_chars) || 20000));
    const interactiveOnly = filter === 'interactive';

    sweepRefs();
    let root = document.body || document.documentElement;
    if (ref_id) {
      root = resolveRef(ref_id);
      if (!root) return missingRef(ref_id);
    }

    const lines = [];
    let used = 0;
    let truncated = false;
    let count = 0;

    const push = (line) => {
      if (truncated) return false;
      if (used + line.length + 1 > budget) {
        truncated = true;
        return false;
      }
      lines.push(line);
      used += line.length + 1;
      return true;
    };

    const maxRawDepth = Math.max(maxDepth * 4, 120);

    function walk(el, level, treeDepth) {
      if (truncated || level > maxDepth || treeDepth > maxRawDepth) return;
      if (SKIP_TAGS.has(el.tagName)) return;
      if (el.getAttribute?.('aria-hidden') === 'true') return;
      if (!isVisible(el)) return;

      const role = getRole(el);
      const interactive = isInteractive(el, role);
      let emitted = false;

      if (interactive) {
        if (hasBox(el)) {
          const name = accessibleName(el, role);
          const state = elementState(el, role);
          if (!inViewport(el)) state.push('offscreen');
          const label = role || el.tagName.toLowerCase();
          push(`${'  '.repeat(level)}- ${label}${name ? ` "${name}"` : ''} [${refFor(el)}]${state.length ? ` ${state.join(' ')}` : ''}`);
          count += 1;
          emitted = true;
        }
        // Do not descend into simple controls; their text is already the name.
        // Generic clickable containers (tabindex/onclick divs) and composites are expanded.
        const simpleControl =
          role && INTERACTIVE_ROLES.has(role) && !['combobox', 'listbox', 'tree'].includes(role);
        if (simpleControl && !shadowOf(el) && !el.querySelector?.('input,select,textarea,button')) {
          return;
        }
      } else if (!interactiveOnly) {
        const name = role ? accessibleName(el, role) : '';
        if (role && (LANDMARK_ROLES.has(role) || STRUCTURE_ROLES.has(role) || role === 'iframe')) {
          const leaf = ['heading', 'img', 'image', 'paragraph', 'label', 'cell', 'columnheader', 'rowheader'].includes(role);
          const state = elementState(el, role);
          push(`${'  '.repeat(level)}- ${role}${name ? ` "${name}"` : ''} [${refFor(el)}]${state.length ? ` ${state.join(' ')}` : ''}`);
          count += 1;
          emitted = true;
          if (leaf && !el.querySelector?.('a[href],button,input,select,textarea,[role],[contenteditable],[tabindex]')) return;
        } else {
          const text = directText(el);
          if (text && text.length > 1) {
            push(`${'  '.repeat(level)}- text "${text}"`);
          }
        }
      }

      const nextLevel = emitted ? level + 1 : level;
      for (const child of childElements(el)) {
        walk(child, nextLevel, treeDepth + 1);
        if (truncated) return;
      }
    }

    walk(root, 0, 0);

    return {
      ok: true,
      url: location.href,
      title: document.title,
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        scrollY: Math.round(window.scrollY),
        scrollHeight: document.documentElement.scrollHeight,
      },
      doc_tag: DOC_TAG,
      elementCount: count,
      truncated,
      ...(truncated
        ? { hint: 'Output truncated. Use filter="interactive", ref_id=<a region ref>, or a larger max_chars.' }
        : {}),
      tree: lines.join('\n'),
    };
  }

  // ------------------------------------------------------------------ what changed
  // Before an action the background takes a mark; after it, asks for the difference. The
  // agent then sees "this appeared, that went away, this value changed" without re-reading.

  let changeMark = null; // { url, title, items: Map<refNumber, line>, text: Map<line, count> }

  function interactiveItems() {
    const items = new Map();
    const stack = [document.body || document.documentElement];
    let seen = 0;
    while (stack.length && items.size < 1500 && seen < 20000) {
      const el = stack.pop();
      seen += 1;
      if (!el || SKIP_TAGS.has(el.tagName)) continue;
      if (el.getAttribute?.('aria-hidden') === 'true' || !isVisible(el)) continue;
      const role = getRole(el);
      const notable = isInteractive(el, role) || role === 'dialog' || role === 'alertdialog' || role === 'alert' || role === 'status' || role === 'heading';
      if (notable && hasBox(el)) {
        const name = accessibleName(el, role);
        const state = elementState(el, role).join(' ');
        const n = Number(refFor(el).split('_').pop());
        items.set(n, { head: `${role || el.tagName.toLowerCase()}${name ? ` "${name}"` : ''}`, state, ref: refFor(el) });
      }
      const kids = childElements(el);
      for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
    }
    return items;
  }

  function markChanges() {
    changeMark = { url: location.href, title: document.title, items: interactiveItems() };
    return { ok: true, doc_tag: DOC_TAG };
  }

  function diffChanges({ max = 12 } = {}) {
    const before = changeMark;
    const now = { url: location.href, title: document.title, items: interactiveItems() };
    changeMark = now;
    if (!before) return { ok: true, doc_tag: DOC_TAG, fresh: true, url: now.url, title: now.title };
    const added = [];
    const removed = [];
    const changed = [];
    for (const [n, item] of now.items) {
      const old = before.items.get(n);
      if (!old) added.push(`${item.head} [${item.ref}]${item.state ? ` ${item.state}` : ''}`);
      else if (old.head !== item.head || old.state !== item.state) {
        changed.push(
          old.head !== item.head
            ? `${old.head} is now ${item.head} [${item.ref}]${item.state ? ` ${item.state}` : ''}`
            : `${item.head} [${item.ref}]: ${old.state || '(no state)'} -> ${item.state || '(no state)'}`
        );
      }
    }
    for (const [n, item] of before.items) {
      if (!now.items.has(n)) removed.push(item.head);
    }
    const total = added.length + removed.length + changed.length;
    const urlChanged = before.url !== now.url;
    if (!total && !urlChanged && before.title === now.title) return { ok: true, doc_tag: DOC_TAG, changes: 'none' };
    const cut = (list) => (list.length > max ? [...list.slice(0, max), `(${list.length - max} more)`] : list);
    return {
      ok: true,
      doc_tag: DOC_TAG,
      changes: {
        ...(urlChanged ? { url: now.url } : {}),
        ...(before.title !== now.title ? { title: now.title } : {}),
        ...(added.length ? { appeared: cut(added) } : {}),
        ...(removed.length ? { gone: cut(removed) } : {}),
        ...(changed.length ? { changed: cut(changed) } : {}),
      },
    };
  }

  // ------------------------------------------------------------------ replay locators
  // A recorded step must find "the same control" on a later visit, when refs are different.
  // A locator describes the control the way a person would (role and name) plus the stable
  // attributes developers give it; ids that look generated are left out.

  function stableId(el) {
    const id = el.id || '';
    return id && id.length <= 40 && !/\d{4,}|[0-9a-f]{8,}|^:r/i.test(id) ? id : '';
  }

  function locatorKey(el) {
    const role = getRole(el) || el.tagName.toLowerCase();
    return { role, name: cleanText(accessibleName(el, getRole(el)), 120) };
  }

  function candidatesByRole(role) {
    const out = [];
    const stack = [document.body || document.documentElement];
    let seen = 0;
    while (stack.length && seen < 20000) {
      const el = stack.pop();
      seen += 1;
      if (!el || SKIP_TAGS.has(el.tagName) || !isVisible(el)) continue;
      if ((getRole(el) || el.tagName.toLowerCase()) === role && hasBox(el)) out.push(el);
      const kids = childElements(el);
      for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
    }
    return out;
  }

  function describeRef({ ref, element_id } = {}) {
    const el = resolveRef(ref, element_id);
    if (!el) return missingRef(ref, element_id);
    const key = locatorKey(el);
    const twins = candidatesByRole(key.role).filter((c) => locatorKey(c).name === key.name);
    let hrefPath = '';
    if (el.tagName === 'A') {
      try {
        hrefPath = new URL(el.href).pathname;
      } catch {
        hrefPath = '';
      }
    }
    const locator = {
      role: key.role,
      name: key.name,
      ...(stableId(el) ? { id: stableId(el) } : {}),
      ...(el.getAttribute('name') ? { name_attr: el.getAttribute('name') } : {}),
      ...(el.getAttribute('data-testid') || el.getAttribute('data-test') ? { test_id: el.getAttribute('data-testid') || el.getAttribute('data-test') } : {}),
      ...(el.getAttribute('placeholder') ? { placeholder: cleanText(el.getAttribute('placeholder'), 80) } : {}),
      ...(el.tagName === 'INPUT' ? { type: (el.getAttribute('type') || 'text').toLowerCase() } : {}),
      ...(hrefPath ? { href_path: hrefPath } : {}),
      ...(twins.length > 1 ? { nth: Math.max(0, twins.indexOf(el)), of: twins.length } : {}),
    };
    return { ok: true, locator };
  }

  function locate({ locator } = {}) {
    if (!locator?.role) return { ok: false, error: 'Bad locator.' };
    const wantName = String(locator.name || '');
    const scored = [];
    for (const el of candidatesByRole(locator.role)) {
      const name = locatorKey(el).name;
      let score = 0;
      let anchored = false;
      if (wantName && name === wantName) {
        score += 4;
        anchored = true;
      } else if (wantName && name.toLowerCase() === wantName.toLowerCase()) {
        score += 3;
        anchored = true;
      }
      if (locator.test_id && (el.getAttribute('data-testid') || el.getAttribute('data-test')) === locator.test_id) {
        score += 4;
        anchored = true;
      }
      if (locator.id && el.id === locator.id) {
        score += 3;
        anchored = true;
      }
      if (locator.name_attr && el.getAttribute('name') === locator.name_attr) {
        score += 2;
        anchored = true;
      }
      if (locator.placeholder && cleanText(el.getAttribute('placeholder') || '', 80) === locator.placeholder) {
        score += 1.5;
        anchored = anchored || !wantName;
      }
      if (locator.href_path && el.tagName === 'A') {
        try {
          if (new URL(el.href).pathname === locator.href_path) score += 2;
        } catch {
          // not a URL
        }
      }
      if (locator.type && el.tagName === 'INPUT' && (el.getAttribute('type') || 'text').toLowerCase() === locator.type) score += 0.5;
      if (!wantName && !locator.id && !locator.test_id && !locator.name_attr && !locator.placeholder) anchored = true; // unnamed control: position decides
      if (anchored) scored.push({ el, score });
    }
    if (!scored.length) return { ok: false, error: `No ${locator.role}${wantName ? ` named "${wantName}"` : ''} on the page.` };
    const best = Math.max(...scored.map((c) => c.score));
    const top = scored.filter((c) => c.score === best).map((c) => c.el);
    let el = top[0];
    if (top.length > 1) {
      if (typeof locator.nth !== 'number' || top.length !== locator.of) {
        return { ok: false, error: `${top.length} controls match ${locator.role}${wantName ? ` "${wantName}"` : ''}; the page differs from when this was recorded.` };
      }
      el = top[Math.min(locator.nth, top.length - 1)];
    }
    return { ok: true, ref: refFor(el), describe: describe(el) };
  }

  // ------------------------------------------------------------------ find

  const ROLE_SYNONYMS = {
    button: ['button', 'btn', 'submit'],
    link: ['link', 'anchor', 'href'],
    textbox: ['input', 'field', 'textbox', 'box', 'text', 'textarea', 'email', 'password', 'username'],
    searchbox: ['search', 'searchbox', 'query'],
    combobox: ['dropdown', 'select', 'combobox', 'picker'],
    checkbox: ['checkbox', 'check', 'tick'],
    radio: ['radio', 'option'],
    heading: ['heading', 'title', 'header', 'headline'],
    img: ['image', 'img', 'picture', 'logo', 'icon', 'photo'],
    tab: ['tab'],
    menuitem: ['menu', 'item'],
    slider: ['slider', 'range'],
  };

  function find({ query } = {}) {
    const q = cleanText(query, 200).toLowerCase();
    if (!q) return { ok: false, error: 'query is required.' };
    const tokens = q.split(/[^a-z0-9@._-]+/i).filter((t) => t.length > 1);

    const candidates = [];
    const stack = [document.body || document.documentElement];
    while (stack.length) {
      const el = stack.pop();
      if (!el || SKIP_TAGS.has(el.tagName)) continue;
      if (!isVisible(el)) continue;
      const role = getRole(el);
      if (isInteractive(el, role) || ['heading', 'img', 'label', 'cell', 'listitem', 'paragraph', 'dialog'].includes(role)) {
        if (hasBox(el)) candidates.push({ el, role });
      }
      const kids = childElements(el);
      for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
    }

    const scored = [];
    for (const { el, role } of candidates) {
      const name = accessibleName(el, role).toLowerCase();
      const extra = [
        el.getAttribute('placeholder'),
        el.getAttribute('name'),
        el.id,
        el.getAttribute('title'),
        el.getAttribute('type'),
        el.getAttribute('data-testid'),
        el.tagName === 'A' ? el.getAttribute('href') : '',
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      const hay = `${name} ${extra}`;
      let score = 0;
      if (name && name === q) score += 12;
      else if (name && name.includes(q)) score += 7;
      else if (hay.includes(q)) score += 5;
      for (const t of tokens) {
        if (name.includes(t)) score += 2;
        else if (extra.includes(t)) score += 1.2;
        const syn = ROLE_SYNONYMS[role];
        if (syn && syn.includes(t)) score += 1.5;
      }
      if (score <= 0) continue;
      if (isInteractive(el, role)) score += 0.5;
      if (inViewport(el)) score += 0.5;
      if (el.disabled) score -= 1;
      scored.push({ el, role, name, score });
    }

    scored.sort((a, b) => b.score - a.score);
    const matches = scored.slice(0, 10).map(({ el, role, score }) => {
      const r = el.getBoundingClientRect();
      return {
        ref: refFor(el),
        role: role || el.tagName.toLowerCase(),
        name: accessibleName(el, role),
        state: elementState(el, role).join(' '),
        in_viewport: inViewport(el),
        rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
        score: Math.round(score * 10) / 10,
      };
    });

    return {
      ok: true,
      doc_tag: DOC_TAG,
      query,
      matches,
      ...(matches.length ? {} : { hint: 'No match. Try different words, read_page, or a screenshot.' }),
    };
  }

  // ------------------------------------------------------------------ page text

  // Our own elements in the light DOM (shadow-DOM overlay content is not seen by the observer).
  function isOwnNode(node) {
    return (
      node?.nodeType === 1 &&
      (node.dataset?.tabsocketOverlay === '1' || node.nodeName === 'OMNI-AGENT-OVERLAY' || node.nodeName === 'TABSOCKET-APPROVAL')
    );
  }

  /**
   * Resolve once the DOM stops changing: no nodes or text added/removed for quietMs,
   * or maxMs at the latest. Single-page apps (LinkedIn, Gmail, …) render their content
   * after the load event, so reading right after navigation can return an empty shell.
   * Attribute changes are ignored: animations and class toggles never stop on many sites.
   */
  function waitForDomSettle({ quietMs = 500, maxMs = 4000 } = {}) {
    const quiet = Math.max(50, Math.min(5000, Number(quietMs) || 500));
    const max = Math.max(quiet, Math.min(15000, Number(maxMs) || 4000));
    const started = Date.now();
    return new Promise((resolve) => {
      let quietTimer = null;
      let mutations = 0;
      const finish = (reason) => {
        observer.disconnect();
        clearTimeout(quietTimer);
        clearTimeout(maxTimer);
        resolve({ ok: true, settled: reason === 'quiet', waited_ms: Date.now() - started, mutations });
      };
      const arm = () => {
        clearTimeout(quietTimer);
        quietTimer = setTimeout(() => finish('quiet'), quiet);
      };
      const observer = new MutationObserver((records) => {
        const relevant = records.some((r) => {
          if (r.type === 'characterData') return !r.target.parentElement?.closest?.('[data-tabsocket-overlay="1"]');
          const nodes = [...r.addedNodes, ...r.removedNodes];
          return nodes.length > 0 && !nodes.every(isOwnNode) && !r.target.closest?.('[data-tabsocket-overlay="1"]');
        });
        if (!relevant) return;
        mutations += 1;
        arm();
      });
      observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
      const maxTimer = setTimeout(() => finish('max'), max);
      arm();
    });
  }

  // The service worker waits for the page to settle (network + DOM) before calling this.
  function getPageText({ max_chars } = {}) {
    const limit = Math.max(1000, Math.min(100000, Number(max_chars) || 30000));
    const candidates = [
      document.querySelector('article'),
      document.querySelector('main'),
      document.querySelector('[role="main"]'),
    ].filter((n) => n && (n.innerText || '').trim().length > 200);
    const root = candidates[0] || document.body;
    const raw = (root?.innerText || '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    const truncated = raw.length > limit;
    return {
      ok: true,
      url: location.href,
      title: document.title,
      source: root === document.body ? 'body' : root.tagName.toLowerCase(),
      length: raw.length,
      truncated,
      text: truncated ? `${raw.slice(0, limit)}\n...[truncated]` : raw,
    };
  }

  // ------------------------------------------------------------------ highlight

  function flashHighlight(el, labelText = 'TabSocket') {
    let cursorMs = 0;
    try {
      const rect = el.getBoundingClientRect();
      const off = frameOffset(el);
      cursorMs = cursorTo(off.x + rect.left + rect.width / 2, off.y + rect.top + rect.height / 2).ms;
      const ring = document.createElement('div');
      ring.dataset.tabsocketOverlay = '1';
      ring.style.cssText = [
        'position: fixed',
        `top: ${Math.max(0, rect.top - 3)}px`,
        `left: ${Math.max(0, rect.left - 3)}px`,
        `width: ${rect.width + 6}px`,
        `height: ${rect.height + 6}px`,
        'border: 2px solid #6366f1',
        'background: rgba(99, 102, 241, 0.14)',
        'border-radius: 6px',
        'pointer-events: none',
        'z-index: 2147483646',
        'transition: opacity 0.45s ease',
        'box-shadow: 0 0 0 3px rgba(99, 102, 241, 0.2)',
      ].join(';');

      const badge = document.createElement('div');
      badge.textContent = labelText;
      badge.style.cssText = [
        'position: absolute',
        'top: -22px',
        'left: 0',
        'background: #4f46e5',
        'color: #fff',
        'font: 600 11px/1.2 -apple-system, BlinkMacSystemFont, sans-serif',
        'padding: 3px 6px',
        'border-radius: 4px',
        'white-space: nowrap',
      ].join(';');
      ring.appendChild(badge);
      document.documentElement.appendChild(ring);

      setTimeout(() => {
        ring.style.opacity = '0';
      }, 650);
      setTimeout(() => {
        ring.remove();
      }, 1150);
    } catch {
      // ignore visual highlight failures on exotic pages
    }
    return cursorMs;
  }

  // ------------------------------------------------------------------ agent overlay (privacy glow + cursor)
  // Cyan -> indigo privacy frame with trusted Stop control and active agent label.

  const OVERLAY_CSS = `
    :host { all: initial; --omni-a: #22d3ee; --omni-b: #6366f1; --omni-ink: #ffffff; --omni-pill: #1e1b4b; --omni-stop: #ef4444; }
    .wrap { position: fixed; inset: 0; pointer-events: none; z-index: 2147483646; opacity: 0; transition: opacity .35s ease; }
    .wrap.on { opacity: 1; }
    .glow { position: fixed; inset: 0; border-radius: 2px; border: 3px solid transparent;
      border-image: linear-gradient(135deg, var(--omni-a), var(--omni-b), var(--omni-a)) 1;
      box-shadow: inset 0 0 26px 5px rgba(34, 211, 238, .48), inset 0 0 56px 10px rgba(99, 102, 241, .38);
      animation: omniPulse 2.4s ease-in-out infinite; }
    .wrap.ready .glow { border-width: 2px;
      box-shadow: inset 0 0 18px 3px rgba(34, 211, 238, .32), inset 0 0 38px 6px rgba(99, 102, 241, .24);
      animation: omniReadyPulse 3.6s ease-in-out infinite; }
    @keyframes omniPulse { 0%, 100% { opacity: .68; } 50% { opacity: 1; } }
    @keyframes omniReadyPulse { 0%, 100% { opacity: .45; } 50% { opacity: .78; } }
    .pill { position: fixed; left: 50%; bottom: 18px; transform: translateX(-50%); display: flex; align-items: center; gap: 9px;
      padding: 6px 8px 6px 10px; border-radius: 999px; background: var(--omni-pill); color: var(--omni-ink);
      font: 600 12px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; pointer-events: auto;
      max-width: calc(100vw - 32px);
      box-shadow: 0 8px 28px rgba(15, 23, 42, .52), 0 0 0 1.5px rgba(99, 102, 241, .75); }
    .logo { width: 20px; height: 20px; flex-shrink: 0; display: block; border-radius: 5px; }
    .dot { width: 8px; height: 8px; flex-shrink: 0; border-radius: 50%; background: linear-gradient(135deg, var(--omni-a), var(--omni-b));
      animation: omniPulse 1.2s ease-in-out infinite; }
    .label { white-space: nowrap; }
    .action { font-weight: 500; opacity: .82; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 240px; }
    .action:empty { display: none; }
    .action::before { content: "· "; opacity: .65; }
    .stop { all: unset; cursor: pointer; padding: 5px 11px; border-radius: 999px; background: var(--omni-stop); color: #fff;
      font: 600 12px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    .wrap.ready .stop { background: rgba(99, 102, 241, .85); }
    .stop:hover { filter: brightness(1.1); }
    .cursor { position: fixed; left: 0; top: 0; width: 26px; height: 26px; will-change: transform;
      transition-property: transform; transition-timing-function: cubic-bezier(.22, .9, .3, 1);
      filter: drop-shadow(0 2px 3px rgba(0, 0, 0, .35)); }
    .cursor.hidden { display: none; }
    .ripple { position: fixed; width: 34px; height: 34px; margin: -17px 0 0 -17px; border-radius: 50%;
      border: 2px solid var(--omni-a); background: rgba(99, 102, 241, .18); animation: omniRipple .55s ease-out forwards; }
    @keyframes omniRipple { from { transform: scale(.3); opacity: 1; } to { transform: scale(1.4); opacity: 0; } }
    @media (prefers-reduced-motion: reduce) {
      .glow, .dot { animation: none; } .cursor { transition-duration: 0ms !important; } .ripple { animation-duration: .01s; }
    }
  `;
  const LOGO_SVG = `<svg class="logo" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" fill="none" aria-hidden="true">
    <rect x="4" y="4" width="120" height="120" rx="28" fill="#0f1530" stroke="#22d3ee" stroke-width="5"/>
    <path d="M20 33Q20 22 31 22L53 22C60 22 61 34 69 34L97 34Q108 34 108 45L108 64Q108 75 97 75L90 75Q85 75 85 70L85 59Q85 48 74 48L54 48Q43 48 43 59L43 70Q43 75 38 75L31 75Q20 75 20 64Z" fill="#f8fafc"/>
    <rect x="50.5" y="55" width="8.5" height="25" rx="4.25" fill="#67e8f9"/>
    <rect x="69" y="55" width="8.5" height="25" rx="4.25" fill="#67e8f9"/>
    <rect x="59.5" y="95" width="9" height="11.5" rx="4.5" fill="#6366f1"/>
    <path d="M45 82Q45 77.5 49.5 77.5L78.5 77.5Q83 77.5 83 82L83 84C83 94 75 98.5 64 98.5C53 98.5 45 94 45 84Z" fill="#22d3ee"/>
  </svg>`;
  const CURSOR_SVG = `<svg viewBox="0 0 26 26" width="26" height="26" xmlns="http://www.w3.org/2000/svg">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#22d3ee"/><stop offset="1" stop-color="#6366f1"/></linearGradient></defs>
    <path d="M3 2 L3 21 L8.2 16.4 L11.6 24 L15 22.5 L11.7 15.1 L18.5 15.1 Z" fill="url(#g)" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/>
  </svg>`;

  const overlay = { host: null, root: null, wrap: null, cursor: null, x: null, y: null, active: false, mode: 'idle', idleTimer: null };

  function ensureOverlay() {
    if (overlay.host?.isConnected) return overlay;
    const host = document.createElement('omni-agent-overlay');
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483646;display:block;';
    const root = host.attachShadow({ mode: 'open' });
    host.dataset.state = 'idle';
    root.innerHTML = `<style>${OVERLAY_CSS}</style>
      <div class="wrap"><div class="glow"></div>
        <div class="pill" role="status">${LOGO_SVG}<span class="dot"></span><span class="label">TabSocket AI active</span><span class="action"></span>
          <button class="stop" type="button">Stop</button></div>
        <div class="cursor">${CURSOR_SVG}</div></div>`;
    root.querySelector('.stop').addEventListener('click', (e) => {
      e.stopPropagation();
      // Only a real user click stops or detaches the agent; a page script cannot cancel it.
      if (!e.isTrusted) return;
      try {
        const type = overlay.mode === 'ready' ? 'DETACH_ACTIVE_TAB' : 'AGENT_STOP';
        chrome.runtime.sendMessage({ target: 'TABSOCKET_BG', type });
      } catch {
        // extension reloaded
      }
      agentIdle();
    });
    document.documentElement.appendChild(host);
    Object.assign(overlay, { host, root, wrap: root.querySelector('.wrap'), cursor: root.querySelector('.cursor') });
    if (overlay.x == null) {
      overlay.x = window.innerWidth / 2;
      overlay.y = window.innerHeight / 2;
    }
    placeCursor(overlay.x, overlay.y, 0);
    return overlay;
  }

  function placeCursor(x, y, ms) {
    overlay.cursor.style.transitionDuration = `${ms}ms`;
    // The arrow tip sits at (3, 2) inside the SVG.
    overlay.cursor.style.transform = `translate(${x - 3}px, ${y - 2}px)`;
    overlay.host.dataset.x = String(Math.round(x));
    overlay.host.dataset.y = String(Math.round(y));
    overlay.x = x;
    overlay.y = y;
  }

  /**
   * Show the live glow, pill and cursor. The overlay fades out by itself after ttl_ms
   * without a refresh, so a suspended service worker can never leave it stuck on.
   */
  function agentActive({ label, action, ttl_ms, show_cursor = true, mode = 'live' } = {}) {
    ensureOverlay();
    const isReady = mode === 'ready';
    overlay.mode = isReady ? 'ready' : 'live';
    overlay.host.style.visibility = 'visible';
    overlay.root.querySelector('.label').textContent = label || (isReady ? 'TabSocket CLI ready' : 'TabSocket AI active');
    const actionEl = overlay.root.querySelector('.action');
    if (actionEl) actionEl.textContent = isReady ? '' : String(action || '').slice(0, 60);
    overlay.root.querySelector('.stop').textContent = isReady ? 'Detach' : 'Stop';
    overlay.cursor.classList.toggle('hidden', isReady || show_cursor === false);
    overlay.wrap.classList.toggle('ready', isReady);
    overlay.active = true;
    overlay.host.dataset.state = isReady ? 'ready' : 'live';
    overlay.host.dataset.agent = label || (isReady ? 'TabSocket CLI ready' : 'TabSocket AI active');
    if (action && !isReady) overlay.host.dataset.action = String(action).slice(0, 60);
    else delete overlay.host.dataset.action;
    overlay.wrap.classList.add('on');
    clearTimeout(overlay.idleTimer);
    overlay.idleTimer = null;
    if (!isReady || ttl_ms) {
      overlay.idleTimer = setTimeout(agentIdle, Math.max(1000, Number(ttl_ms) || (isReady ? 300000 : 45000)));
    }
    return { ok: true };
  }

  function agentIdle() {
    clearTimeout(overlay.idleTimer);
    overlay.idleTimer = null;
    overlay.active = false;
    overlay.mode = 'idle';
    if (overlay.host) overlay.host.dataset.state = 'idle';
    overlay.wrap?.classList.remove('on', 'ready');
    return { ok: true };
  }

  /** Glide the agent cursor to (x, y). Returns the animation time so callers can wait for it. */
  function cursorTo(x, y) {
    // Only the background turns the overlay on (it honours the "Show agent cursor" setting).
    if (!overlay.active || !Number.isFinite(x) || !Number.isFinite(y)) return { ok: true, ms: 0 };
    const dist = Math.hypot(x - overlay.x, y - overlay.y);
    const reduced = document.hidden || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const ms = reduced || dist < 2 ? 0 : Math.round(Math.min(180, 60 + dist * 0.12));
    // If the agent is about to click where the Stop pill sits, let the click pass through it.
    const pill = overlay.root.querySelector('.pill');
    const pr = pill.getBoundingClientRect();
    if (x >= pr.left - 4 && x <= pr.right + 4 && y >= pr.top - 4 && y <= pr.bottom + 4) {
      pill.style.pointerEvents = 'none';
      pill.style.opacity = '0.35';
      clearTimeout(overlay.pillTimer);
      overlay.pillTimer = setTimeout(() => {
        pill.style.pointerEvents = '';
        pill.style.opacity = '';
      }, ms + 1500);
    }
    placeCursor(x, y, ms);
    return { ok: true, ms };
  }

  function cursorClick(x, y) {
    if (!overlay.active) return { ok: true, ms: 0 };
    const moved = cursorTo(x, y);
    const ring = document.createElement('div');
    ring.className = 'ripple';
    ring.style.left = `${x}px`;
    ring.style.top = `${y}px`;
    setTimeout(() => {
      overlay.wrap?.appendChild(ring);
      setTimeout(() => ring.remove(), 700);
    }, moved.ms);
    return { ok: true, ms: moved.ms };
  }

  function setOverlayHidden(hidden) {
    if (overlay.host) {
      overlay.host.style.visibility = hidden ? 'hidden' : 'visible';
      if (hidden) overlay.host.dataset.captures = String(Number(overlay.host.dataset.captures || 0) + 1);
    }
    // Resolve after the next paint so a screenshot taken right after never shows the overlay.
    // Background tabs do not run animation frames, so never wait on them alone.
    return new Promise((resolve) => {
      const done = () => resolve({ ok: true });
      requestAnimationFrame(() => requestAnimationFrame(done));
      setTimeout(done, 200);
    });
  }

  function flashPoint(x, y, label) {
    cursorClick(x, y);
    try {
      const dot = document.createElement('div');
      dot.style.cssText = [
        'position: fixed',
        `top: ${y - 10}px`,
        `left: ${x - 10}px`,
        'width: 20px',
        'height: 20px',
        'border: 2px solid #6366f1',
        'background: rgba(99, 102, 241, 0.25)',
        'border-radius: 50%',
        'pointer-events: none',
        'z-index: 2147483646',
        'transition: opacity 0.45s ease',
      ].join(';');
      dot.title = label || '';
      document.documentElement.appendChild(dot);
      setTimeout(() => {
        dot.style.opacity = '0';
      }, 500);
      setTimeout(() => dot.remove(), 1000);
    } catch {
      // ignore
    }
  }

  // ------------------------------------------------------------------ geometry for CDP input

  /** Absolute offset of an element's frame relative to the top-level viewport (same-origin frames only). */
  function frameOffset(el) {
    let x = 0;
    let y = 0;
    let win = el.ownerDocument?.defaultView;
    while (win && win !== window.top && win.frameElement) {
      const r = win.frameElement.getBoundingClientRect();
      x += r.left;
      y += r.top;
      win = win.parent;
    }
    return { x, y };
  }

  function elementPoint({ ref, element_id, label } = {}) {
    const el = resolveRef(ref, element_id);
    if (!el) return missingRef(ref, element_id);
    el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) {
      return { ok: false, error: `Element ${ref || element_id} has no visible box (hidden or collapsed).` };
    }
    const off = frameOffset(el);
    const x = off.x + r.left + r.width / 2;
    const y = off.y + r.top + r.height / 2;
    // Check what is actually on top at that point (overlays, cookie banners).
    const top = document.elementFromPoint(x, y);
    const covered = top && top !== el && !el.contains(top) && !top.contains(el);
    const cursorMs = flashHighlight(el, label || 'TabSocket');
    return {
      ok: true,
      x,
      y,
      cursor_ms: cursorMs,
      describe: describe(el),
      ...(covered ? { warning: `Point is covered by ${describe(top)}; the click may land on it.` } : {}),
    };
  }

  function describe(el) {
    const role = getRole(el);
    const name = accessibleName(el, role);
    return `${role || el.tagName.toLowerCase()}${name ? ` "${name}"` : ''} [${refFor(el)}]`;
  }

  function focusElement({ ref, element_id, clear_first }) {
    const el = resolveRef(ref, element_id);
    if (!el) return missingRef(ref, element_id);
    el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
    const cursorMs = flashHighlight(el, `Type ${refFor(el)}`);
    el.focus();
    const isInput = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA';
    if (!isInput && !el.isContentEditable) {
      return { ok: false, error: `${describe(el)} is not a text input or editable element.` };
    }
    if (clear_first !== false) {
      if (isInput) {
        el.select?.();
      } else {
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } else if (isInput) {
      const len = el.value?.length ?? 0;
      try {
        el.setSelectionRange(len, len);
      } catch {
        // some input types do not support selection
      }
    }
    return { ok: true, describe: describe(el), cursor_ms: cursorMs };
  }

  function elementValue({ ref, element_id }) {
    const el = resolveRef(ref, element_id);
    if (!el) return missingRef(ref, element_id);
    const value = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' ? el.value : el.innerText;
    return { ok: true, value: el.type === 'password' ? '(hidden)' : cleanText(value, 200) };
  }

  // ------------------------------------------------------------------ synthetic fallbacks

  function syntheticClickEl(el, { button = 0, detail = 1 } = {}) {
    const r = el.getBoundingClientRect();
    const opts = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: r.left + r.width / 2,
      clientY: r.top + r.height / 2,
      button,
      detail,
    };
    el.dispatchEvent(new PointerEvent('pointerover', opts));
    el.dispatchEvent(new MouseEvent('mouseover', opts));
    el.dispatchEvent(new PointerEvent('pointerdown', opts));
    el.dispatchEvent(new MouseEvent('mousedown', opts));
    el.focus?.();
    el.dispatchEvent(new PointerEvent('pointerup', opts));
    el.dispatchEvent(new MouseEvent('mouseup', opts));
    if (button === 2) {
      el.dispatchEvent(new MouseEvent('contextmenu', opts));
    } else {
      el.click();
      if (detail === 2) el.dispatchEvent(new MouseEvent('dblclick', opts));
    }
  }

  function clickElement({ ref, element_id }) {
    const el = resolveRef(ref, element_id);
    if (!el) return missingRef(ref, element_id);
    el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
    flashHighlight(el, `Click ${refFor(el)}`);
    syntheticClickEl(el);
    return { ok: true, clicked: describe(el), input: 'synthetic' };
  }

  function clickAtPoint({ x, y, button = 0, detail = 1, hover = false }) {
    const el = document.elementFromPoint(x, y);
    if (!el) return { ok: false, error: `Nothing at (${Math.round(x)}, ${Math.round(y)}).` };
    flashPoint(x, y);
    if (hover) {
      const opts = { bubbles: true, composed: true, clientX: x, clientY: y, view: window };
      el.dispatchEvent(new PointerEvent('pointerover', opts));
      el.dispatchEvent(new MouseEvent('mouseover', opts));
      el.dispatchEvent(new MouseEvent('mouseenter', opts));
      el.dispatchEvent(new MouseEvent('mousemove', opts));
    } else {
      syntheticClickEl(el, { button, detail });
    }
    return { ok: true, target: describe(el), input: 'synthetic' };
  }

  function setNativeValue(el, value) {
    const proto =
      el.tagName === 'TEXTAREA'
        ? window.HTMLTextAreaElement.prototype
        : el.tagName === 'SELECT'
          ? window.HTMLSelectElement.prototype
          : window.HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor?.set) descriptor.set.call(el, value);
    else el.value = value;
  }

  function pressEnterOn(el) {
    const keyOpts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
    const notCancelled = el.dispatchEvent(new KeyboardEvent('keydown', keyOpts));
    el.dispatchEvent(new KeyboardEvent('keypress', keyOpts));
    el.dispatchEvent(new KeyboardEvent('keyup', keyOpts));
    if (notCancelled && el.form && typeof el.form.requestSubmit === 'function') {
      try {
        el.form.requestSubmit();
      } catch {
        // ignore
      }
    }
  }

  function typeText({ ref, element_id, text, clear_first = true, press_enter = false }) {
    const el = resolveRef(ref, element_id);
    if (!el) return missingRef(ref, element_id);

    el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
    flashHighlight(el, `Type ${refFor(el)}`);
    el.focus();

    const isInput = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA';
    if (isInput) {
      const nextValue = clear_first !== false ? String(text) : `${el.value || ''}${text}`;
      setNativeValue(el, nextValue);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else if (el.isContentEditable) {
      if (clear_first !== false) {
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
      // execCommand keeps editor frameworks (Draft, Lexical, ProseMirror) in sync.
      if (!document.execCommand('insertText', false, String(text))) {
        el.textContent = `${clear_first !== false ? '' : el.textContent || ''}${text}`;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: String(text) }));
      }
    } else {
      return { ok: false, error: `${describe(el)} is not a text input or editable element.` };
    }

    if (press_enter) pressEnterOn(el);
    return { ok: true, target: describe(el), typedLength: String(text).length, pressEnter: Boolean(press_enter), input: 'synthetic' };
  }

  function matchOption(el, wanted) {
    const needle = String(wanted ?? '').trim().toLowerCase();
    return (
      Array.from(el.options).find((o) => o.value.toLowerCase() === needle || o.text.trim().toLowerCase() === needle) ||
      Array.from(el.options).find((o) => o.text.trim().toLowerCase().includes(needle))
    );
  }

  function selectOption({ ref, element_id, option }) {
    const el = resolveRef(ref, element_id);
    if (!el || el.tagName !== 'SELECT') {
      return el ? { ok: false, error: `${describe(el)} is not a <select>. Click it and pick from the menu instead.` } : missingRef(ref, element_id);
    }
    const match = matchOption(el, option);
    if (!match) {
      return {
        ok: false,
        error: `Option "${option}" not found. Available: ${Array.from(el.options)
          .map((o) => `${o.text.trim()} (${o.value})`)
          .slice(0, 30)
          .join(', ')}`,
      };
    }
    el.scrollIntoView({ behavior: 'instant', block: 'center' });
    flashHighlight(el, `Select ${refFor(el)}`);
    el.focus();
    setNativeValue(el, match.value);
    match.selected = true;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, selectedValue: match.value, selectedText: match.text.trim() };
  }

  function formInput({ ref, value }) {
    const el = resolveRef(ref);
    if (!el) return missingRef(ref);
    el.scrollIntoView({ behavior: 'instant', block: 'center' });
    flashHighlight(el, `Set ${refFor(el)}`);

    const tag = el.tagName;
    const type = (el.getAttribute('type') || '').toLowerCase();
    const role = getRole(el);

    if (tag === 'SELECT') return selectOption({ ref, option: value });

    const wantChecked = ['true', '1', 'yes', 'on', 'checked'].includes(String(value).trim().toLowerCase());
    if (tag === 'INPUT' && (type === 'checkbox' || type === 'radio')) {
      if (el.checked !== wantChecked) {
        if (type === 'radio' && !wantChecked) {
          return { ok: false, error: 'A radio button cannot be unchecked directly; select another option in the group.' };
        }
        el.click();
      }
      return { ok: true, target: describe(el), checked: el.checked };
    }
    if (role === 'checkbox' || role === 'switch' || role === 'radio') {
      const current = el.getAttribute('aria-checked') === 'true';
      if (current !== wantChecked) syntheticClickEl(el);
      return { ok: true, target: describe(el), checked: el.getAttribute('aria-checked') === 'true' };
    }
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      if (type === 'file') {
        return { ok: false, error: 'File inputs cannot be set by form_input.' };
      }
      el.focus();
      setNativeValue(el, String(value));
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.blur?.();
      return {
        ok: true,
        target: describe(el),
        value: type === 'password' ? '(hidden)' : cleanText(el.value, 80),
      };
    }
    if (el.isContentEditable) {
      return typeText({ ref, text: String(value), clear_first: true });
    }
    return { ok: false, error: `${describe(el)} is not a form control. Use click_element or computer instead.` };
  }

  function scrollPage({ direction = 'down', amount = 600, ref, element_id }) {
    if (ref || (element_id !== undefined && element_id !== null)) {
      const el = resolveRef(ref, element_id);
      if (!el) return missingRef(ref, element_id);
      el.scrollIntoView({ behavior: 'instant', block: 'center' });
      flashHighlight(el, `Scroll ${refFor(el)}`);
      return { ok: true, scrolledTo: describe(el) };
    }

    const px = Math.max(100, Math.min(5000, Number(amount) || 600));
    if (direction === 'top') window.scrollTo({ top: 0, behavior: 'instant' });
    else if (direction === 'bottom') window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' });
    else if (direction === 'up') window.scrollBy({ top: -px, behavior: 'instant' });
    else window.scrollBy({ top: px, behavior: 'instant' });

    return {
      ok: true,
      direction,
      scrollY: Math.round(window.scrollY),
      scrollHeight: document.documentElement.scrollHeight,
      viewportHeight: window.innerHeight,
    };
  }

  function viewportInfo() {
    return {
      ok: true,
      width: window.innerWidth,
      height: window.innerHeight,
      devicePixelRatio: window.devicePixelRatio || 1,
      scrollX: Math.round(window.scrollX),
      scrollY: Math.round(window.scrollY),
    };
  }

  // ------------------------------------------------------------------ dispatcher

  const HANDLERS = {
    READ_PAGE: readPage,
    FIND: find,
    GET_PAGE_TEXT: getPageText,
    WAIT_FOR_SETTLE: waitForDomSettle,
    CLICK_ELEMENT: clickElement,
    CLICK_AT_POINT: clickAtPoint,
    TYPE_TEXT: typeText,
    SELECT_OPTION: selectOption,
    FORM_INPUT: formInput,
    SCROLL_PAGE: scrollPage,
    ELEMENT_POINT: elementPoint,
    FOCUS_ELEMENT: focusElement,
    ELEMENT_VALUE: elementValue,
    PRESS_ENTER: ({ ref, element_id }) => {
      const el = resolveRef(ref, element_id) || document.activeElement;
      if (el) pressEnterOn(el);
      return { ok: true };
    },
    FLASH_POINT: ({ x, y, label }) => {
      flashPoint(x, y, label);
      return { ok: true };
    },
    AGENT_ACTIVE: agentActive,
    AGENT_IDLE: agentIdle,
    CURSOR_MOVE: ({ x, y }) => cursorTo(x, y),
    CURSOR_CLICK: ({ x, y }) => cursorClick(x, y),
    OVERLAY_HIDE: () => setOverlayHidden(true),
    OVERLAY_SHOW: () => setOverlayHidden(false),
    VIEWPORT: viewportInfo,
    APPROVAL_SHOW: showApprovalCard,
    APPROVAL_HIDE: hideApprovalCard,
    MARK_ELEMENT: markElement,
    DESCRIBE_REF: describeRef,
    LOCATE: locate,
    CHANGES_MARK: markChanges,
    CHANGES_DIFF: diffChanges,
    WHOAMI: () => ({ ok: true, doc_tag: DOC_TAG, url: location.href }),
    FRAME_ANNOUNCE: frameAnnounce,
    FRAME_LOCATE: frameLocate,
    GET_SELECTION: () => ({ ok: true, selection: window.getSelection()?.toString() || '' }),
  };

  // ---------------------------------------------------------------- frames
  // A frame from another origin runs its own copy of this script. To place it, the child posts
  // a one-time random token to its parent; the parent sees which <iframe> the message came
  // from. The token carries no information, so it does not matter that the page can see it.
  const frameTokens = new Map(); // token -> <iframe>

  function allFrameElements() {
    const found = [];
    const queue = [document];
    while (queue.length && found.length < 200) {
      const root = queue.shift();
      found.push(...root.querySelectorAll('iframe, frame'));
      for (const el of root.querySelectorAll('*')) {
        const shadow = shadowOf(el);
        if (shadow) queue.push(shadow);
      }
    }
    return found;
  }

  window.addEventListener('message', (event) => {
    const token = event.data?.__tabsocketFrame;
    if (typeof token !== 'string' || token.length < 16 || token.length > 64) return;
    // Fast path: check light-DOM iframes first before scanning shadow roots across the whole page.
    let frame = null;
    for (const f of document.querySelectorAll('iframe, frame')) {
      if (f.contentWindow === event.source) {
        frame = f;
        break;
      }
    }
    if (!frame) frame = allFrameElements().find((f) => f.contentWindow === event.source);
    if (!frame) return;
    frameTokens.set(token, frame);
    setTimeout(() => frameTokens.delete(token), 5000);
  });

  function frameAnnounce({ token } = {}) {
    if (window.parent === window || typeof token !== 'string') return { ok: false };
    window.parent.postMessage({ __tabsocketFrame: token }, '*');
    return { ok: true };
  }

  function frameLocate({ token } = {}) {
    const frame = frameTokens.get(token);
    if (!frame) return { ok: false };
    let reachable = false;
    try {
      reachable = Boolean(frame.contentDocument);
    } catch {
      reachable = false;
    }
    const r = frame.getBoundingClientRect();
    const cs = getComputedStyle(frame);
    const own = frameOffset(frame);
    return {
      ok: true,
      ref: refFor(frame),
      reachable, // same-origin: this document already reads into it
      visible: isVisible(frame) && r.width > 1 && r.height > 1,
      x: own.x + r.left + frame.clientLeft + (parseFloat(cs.paddingLeft) || 0),
      y: own.y + r.top + frame.clientTop + (parseFloat(cs.paddingTop) || 0),
    };
  }

  // ---------------------------------------------------------------- in-page approval card
  // The buttons live in the extension's approve.html, framed here. The page cannot script a
  // chrome-extension:// frame, and the closed shadow root keeps it from reaching the host.
  const approvalCards = new Map(); // id -> host element

  function showApprovalCard({ id, url }) {
    const expected = chrome.runtime.getURL('sidepanel/approve.html');
    if (typeof id !== 'string' || typeof url !== 'string' || !url.startsWith(expected)) {
      return { ok: false, error: 'Bad approval request.' };
    }
    hideApprovalCard({ id });
    const host = document.createElement('tabsocket-approval');
    host.setAttribute('popover', 'manual');
    host.style.cssText = [
      'all: initial',
      'position: fixed',
      'inset: auto',
      'top: 16px',
      'right: 16px',
      'margin: 0',
      'padding: 0',
      'border: 0',
      'background: transparent',
      'overflow: visible',
      'z-index: 2147483647',
    ].join(';');
    const root = host.attachShadow({ mode: 'closed' });
    const frame = document.createElement('iframe');
    frame.src = url;
    frame.title = 'TabSocket: approve agent action';
    frame.setAttribute('allow', '');
    frame.style.cssText = [
      'display:block', 'width:440px', 'height:360px', 'max-width:calc(100vw - 32px)',
      'max-height:calc(100vh - 32px)', 'border:1px solid rgba(127,127,127,.35)', 'border-radius:12px',
      'box-shadow:0 12px 40px rgba(0,0,0,.28)', 'background:Canvas', 'color-scheme:light dark',
    ].join(';');
    root.appendChild(frame);
    (document.documentElement || document.body).appendChild(host);
    try {
      host.showPopover?.();
    } catch {
      // Fall back to fixed z-index stacking if the Popover API is unavailable.
    }
    approvalCards.set(id, host);
    return { ok: true };
  }

  function hideApprovalCard({ id }) {
    approvalCards.get(id)?.remove();
    approvalCards.delete(id);
    return { ok: true };
  }

  // Exposed for tests and for the service worker's executeScript fallbacks.
  window.__tabSocketContent = HANDLERS;

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.target !== 'TABSOCKET_CONTENT') return false;
    const handler = HANDLERS[message.type];
    try {
      const out = handler ? handler(message.payload || {}) : { ok: false, error: `Unknown content action: ${message.type}` };
      if (out && typeof out.then === 'function') {
        out.then(sendResponse, (err) => sendResponse({ ok: false, error: err?.message || String(err) }));
      } else {
        sendResponse(out);
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
    return true;
  });
})();
