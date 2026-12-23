/* Shared pieces of the Android interface: pictograms, the menu that rises from the bottom, rows that are
 * edited in place, and the choice rows in Settings. Includes shared action feedback for both views. */
'use strict';
(() => {
  const PATHS = {
    eye: 'M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z M9 12a3 3 0 1 0 6 0a3 3 0 1 0-6 0',
    search: 'M11 4a7 7 0 1 0 0 14a7 7 0 1 0 0-14M16 16l5 5', back: 'M15 5l-7 7 7 7', right: 'M9 6l6 6-6 6', down2: 'M6 9l6 6 6-6',
    folder: 'M3 6h6l2 3h10v10H3z', page: 'M6 3h8l4 4v14H6zM14 3v4h4', closed: 'M4 12a8 8 0 1 0 3-6M4 4v4h4M12 8v4l3 2',
    plus: 'M12 5v14M5 12h14', sub: 'M3 6h6l2 3h10v10H3zM12 11.5v5M9.5 14h5',
    tree: 'M9 3h6v5H9zM3 16h6v5H3zM15 16h6v5h-6zM12 8v4M6 16v-4h12v4',
    select: 'M4 4h16v16H4zM8 12l3 3 5-6', box: 'M4 4h16v16H4z', check: 'M5 12l5 5 9-10',
    full: 'M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7', small: 'M20 10h-6V4M14 10l7-7M4 14h6v6M10 14l-7 7',
    cloud: 'M7 18a4 4 0 0 1-.5-8A6 6 0 0 1 18 10a4 4 0 0 1-1 8z', settings: 'M4 7h9M17 7h3M15 5v4M4 17h3M11 17h9M9 15v4',
    more: 'M5 12v.01M12 12v.01M19 12v.01', dots: 'M12 5v.01M12 12v.01M12 19v.01', go: 'M5 12h14M13 6l6 6-6 6',
    move: 'M3 6h6l2 3h10v10H3zM9 14h6M13 12l2 2-2 2', copy: 'M9 9h11v11H9zM5 15H4V4h11v1', x: 'M6 6l12 12M18 6L6 18',
    up: 'M12 19V5M6 11l6-6 6 6', down: 'M12 5v14M6 13l6 6 6-6', dup: 'M8 8h12v12H8zM4 16V4h12',
    edit: 'M4 20h4L19 9l-4-4L4 16zM13 7l4 4', image: 'M4 5h16v14H4zM4 16l5-5 4 4 2-2 5 5M15 9v.01',
    font: 'M4 19L10 5l6 14M6 14h8M18 19v-6', trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5',
    bold: 'M7 4h6a4 4 0 0 1 0 8H7zM7 12h7a4 4 0 0 1 0 8H7z', italic: 'M10 4h8M6 20h8M14 4l-4 16', undo: 'M4 12a8 8 0 1 0 3-6M4 4v4h4',
    refresh: 'M20 12a8 8 0 1 1-3-6M20 4v4h-4', expand: 'M7 10l5-5 5 5M7 14l5 5 5-5', collapse: 'M7 4l5 5 5-5M7 20l5-5 5 5',
    info: 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18M12 11v5M12 8v.01', look: 'M4 20c3 0 5-1 5-4l3 3c-1 2-4 3-8 1zM10 14L20 4M13 17l8-12',
    tap: 'M9 11V5a2 2 0 0 1 4 0v6l5 1v5l-2 4h-6l-4-6 1-1 2 1', save: 'M5 4h11l3 3v13H5zM8 4v5h7V4M8 20v-6h8v6',
    diag: 'M3 12h4l3-7 4 14 3-7h4', out: 'M12 15V4M8 8l4-4 4 4M5 14v6h14v-6', in: 'M12 4v11M8 11l4 4 4-4M5 14v6h14v-6',
    link: 'M10 14l4-4M8 11l-3 3a3.5 3.5 0 0 0 5 5l3-3M16 13l3-3a3.5 3.5 0 0 0-5-5l-3 3',
    list: 'M8 6h12M8 12h12M8 18h12M4 6v.01M4 12v.01M4 18v.01', smile: 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18M8 14c2 3 6 3 8 0M9 9v.01M15 9v.01',
    screen: 'M3 5h18v11H3zM9 20h6M12 16v4', phone: 'M8 3h8v18H8zM12 18v.01', window: 'M3 5h18v14H3zM3 9h18', warn: 'M12 4l9 16H3zM12 10v5M12 17.5v.01'
  };
  const THICK = new Set(['more', 'dots', 'check']);
  const NS = 'http://www.w3.org/2000/svg';
  function icon(name) {
    const svg = document.createElementNS(NS, 'svg'), path = document.createElementNS(NS, 'path');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('class', 'icon');
    if (THICK.has(name)) svg.setAttribute('stroke-width', '3');
    path.setAttribute('d', PATHS[name] || PATHS.page);
    svg.append(path);
    return svg;
  }
  const create = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = String(text);
    return node;
  };
  function iconButton(name, label, className = 'icon-button') {
    const button = create('button', className);
    button.type = 'button'; button.setAttribute('aria-label', label); button.append(icon(name));
    return button;
  }

  // ---- the menu that rises from the bottom ------------------------------------------------------
  let current = null;
  /** items: {label, icon | image | emoji | color, run, danger, disabled, on, note, keep, say}. `run` starts inside the tap. */
  function sheet({title, text = '', items = [], columns = 3, plain = false, compact = false, content = null}) {
    current?.close();
    const dialog = create('dialog', 'sheet'), inner = create('div', 'sheet-inner'), head = create('div', 'sheet-head');
    const name = create('strong', '', title), close = iconButton('x', 'Close menu');
    name.id = 'sheetTitle'; dialog.setAttribute('aria-labelledby', name.id);
    head.append(name, close); inner.append(head);
    const message = create('p', 'sheet-text', text);
    if (text) inner.append(message);
    let finish;
    const done = new Promise(resolve => { finish = resolve; });
    const handle = {dialog, done, close: () => dialog.close()};
    if (items.length) {
      const grid = create('div', 'sheet-grid' + (plain ? ' plain' : '') + (compact ? ' compact' : ''));
      grid.style.setProperty('--columns', columns);
      // Sideways there is room for one row of up to eight.
      grid.style.setProperty('--columns-side', Math.min(8, Math.max(items.length, columns)));
      for (const item of items) {
        const button = create('button', item.danger ? 'danger' : '');
        button.type = 'button'; button.disabled = item.disabled === true;
        if (item.say) button.setAttribute('aria-label', item.say);
        if (item.color) { const dot = create('span', 'swatch'); dot.style.background = item.color; button.append(dot); }
        if (item.image) { const img = create('img'); img.src = item.image; img.alt = ''; button.append(img); }
        else if (item.emoji) button.append(create('span', 'emoji', item.emoji));
        else if (item.icon) button.append(icon(item.icon));
        if (item.label) button.append(create('span', '', item.label));
        if (item.note) button.append(create('small', '', item.note));
        if (item.on !== undefined) button.setAttribute('aria-pressed', String(item.on));
        button.addEventListener('click', () => {
          if (item.keep) { // a toggle: the menu stays open; run(on) resolves to false when it couldn't be saved
            const on = button.getAttribute('aria-pressed') !== 'true';
            button.setAttribute('aria-pressed', String(on));
            void Promise.resolve(item.run?.(on)).then(saved => { if (saved === false) button.setAttribute('aria-pressed', String(!on)); });
            return;
          }
          dialog.close('chosen');
          item.run?.();
        });
        grid.append(button);
      }
      inner.append(grid);
    }
    if (content) inner.append(content);
    dialog.append(inner);
    close.addEventListener('click', () => dialog.close());
    dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); }); // outside the menu
    dialog.addEventListener('close', () => { if (current === handle) current = null; dialog.remove(); finish(dialog.returnValue); }, {once: true});
    document.body.append(dialog);
    current = handle;
    dialog.showModal();
    return handle;
  }
  /** Resolves to true only when the action button was tapped. */
  function confirm({title, text = '', accept = 'Continue', icon: name = 'check', danger = false, cancel = 'Cancel'}) {
    return new Promise(resolve => {
      let answer = false;
      sheet({title, text, columns: 2, items: [{label: accept, icon: name, danger, run: () => { answer = true; resolve(true); }},
        {label: cancel, icon: 'undo'}]}).done.then(() => { if (!answer) resolve(false); });
    });
  }

  // ---- rows of the tree (My Trees and Synced tabs) ------------------------------------------------
  function faviconUrl(pageUrl) {
    try {
      if (typeof pageUrl !== 'string' || !/^(https?|file|ftp):/i.test(pageUrl)) return null;
      const url = new URL(chrome.runtime.getURL('/_favicon/'));
      url.searchParams.set('pageUrl', pageUrl); url.searchParams.set('size', '32');
      return url.toString();
    } catch { return null; }
  }
  /** The text with the searched words marked. Text only, never HTML. */
  function fill(line, text, find) {
    const at = find ? text.toLowerCase().indexOf(find) : -1;
    // A few letters change length in lower case; then the text is shown without the mark.
    if (at < 0 || text.toLowerCase().length !== text.length) { line.textContent = text; return line; }
    line.append(text.slice(0, at), create('mark', '', text.slice(at, at + find.length)), text.slice(at + find.length));
    return line;
  }
  /** images: addresses tried in order; `symbol` (a pictogram) or `emoji` shows when none loads. */
  function row({title, note = '', symbol = 'page', emoji = null, images = [], depth = 0, open = null, count = null, cls = '',
    label = title, find = '', color = null, bold = null, italic = false, onTap = null, menu = null, menuLabel = 'Actions for ' + title}) {
    const r = create('div', 'tree-row' + (cls ? ' ' + cls : '') + (menu ? '' : ' no-menu'));
    r.style.setProperty('--depth', String(Math.min(depth, 12))); r.setAttribute('role', 'treeitem');
    const main = create('button', 'row-main'), spot = create('span', 'node-icon'), text = create('span', 'node-text');
    main.type = 'button'; main.setAttribute('aria-label', label);
    if (open !== null) { r.setAttribute('aria-expanded', String(open)); main.setAttribute('aria-expanded', String(open)); }
    const fallback = () => emoji ? create('span', 'emoji', emoji) : icon(symbol);
    const sources = images.filter(Boolean);
    if (sources.length) {
      const img = create('img'); img.alt = '';
      img.addEventListener('error', () => { sources.shift(); if (sources.length) img.src = sources[0]; else img.replaceWith(fallback()); });
      img.src = sources[0]; spot.append(img);
    } else spot.append(fallback());
    const line = fill(create('span', 'line'), title, find);
    if (color) line.style.color = color;
    if (bold !== null) line.style.fontWeight = bold ? '700' : '400';
    if (italic) line.style.fontStyle = 'italic';
    text.append(line);
    if (note) text.append(fill(create('small'), note, find));
    main.append(spot, text);
    if (count !== null) main.append(create('span', 'count', count));
    if (onTap) main.addEventListener('click', onTap);
    r.append(main);
    if (menu) {
      const more = iconButton('dots', menuLabel, 'more');
      more.addEventListener('click', event => { event.stopPropagation(); menu(); });
      r.append(more);
    }
    return r;
  }

  /** The phone's keyboard covers the lower half, and Vivaldi doesn't say so reliably in the pop-up. So while a name is
   *  typed its box stays near the top of the list, with room below it to scroll there; a menu moves to the top. */
  function keepInSight(form) {
    const list = form.closest?.('.scroll'), holder = form.closest?.('dialog.sheet') || list;
    if (!holder) { form.scrollIntoView?.({block: 'nearest'}); return; }
    const lift = () => {
      if (!form.isConnected || !list) return;
      const above = globalThis.ArboraPopup?.sideways() ? 0 : form.offsetHeight; // the row above it stays visible
      list.scrollTop += form.getBoundingClientRect().top - list.getBoundingClientRect().top - above;
    };
    holder.classList.add('typing');
    lift();
    const timers = [150, 400, 800].map(ms => setTimeout(lift, ms)); // the keyboard takes a moment to open
    globalThis.visualViewport?.addEventListener('resize', lift);
    const watch = new MutationObserver(() => {
      if (form.isConnected) return; // the Tree redraws around it while typing
      watch.disconnect(); timers.forEach(clearTimeout);
      globalThis.visualViewport?.removeEventListener('resize', lift);
      if (!holder.querySelector('.edit-row')) holder.classList.remove('typing');
      globalThis.ArboraPopup?.resize?.();
    });
    watch.observe(holder, {childList: true, subtree: true});
  }

  // ---- a name typed in place --------------------------------------------------------------------
  /** Enter or the tick saves, Escape or the cross cancels. onSave may return false to keep the box open. */
  function editRow({value = '', label = 'Name', placeholder = '', maxLength = 128, onInput, onSave, onCancel}) {
    const form = create('form', 'edit-row'), input = create('input');
    input.type = 'text'; input.value = value; input.maxLength = maxLength; input.placeholder = placeholder;
    input.autocomplete = 'off'; input.spellcheck = false; input.enterKeyHint = 'done'; input.setAttribute('aria-label', label);
    const save = iconButton('check', 'Save', 'icon-button save'), cancel = iconButton('x', 'Cancel');
    save.type = 'submit';
    let busy = false;
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (busy) return;
      const text = input.value.trim();
      if (!text) { onCancel?.(); return; }
      busy = true;
      try { await onSave(text); } finally { busy = false; }
    });
    input.addEventListener('input', () => onInput?.(input.value));
    input.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onCancel?.(); } });
    cancel.addEventListener('click', () => onCancel?.());
    form.append(input, save, cancel);
    form.begin = () => { input.focus({preventScroll: true}); input.select(); keepInSight(form); };
    return form;
  }

  /** `open(close)` returns the box to show in place of the holder's button; `close()` brings the button back. */
  function inline(holder, open) {
    const button = holder.querySelector('button');
    button.addEventListener('click', () => {
      const edit = open(() => { edit.remove(); button.hidden = false; });
      button.hidden = true; // kept in the page: its text can still be updated meanwhile
      holder.append(edit); edit.begin();
    });
  }

  // ---- Settings rows ----------------------------------------------------------------------------
  /** A row with a <select>: the select keeps and shows the value; tapping the row opens its choices as large buttons. */
  function wireChoices(root = document) {
    for (const row of root.querySelectorAll('.row.choice')) {
      if (row.querySelector('.cover')) continue;
      const select = row.querySelector('select'), title = row.querySelector('.grow').firstChild.textContent.trim();
      select.tabIndex = -1; select.setAttribute('aria-hidden', 'true');
      const cover = create('button', 'cover');
      cover.type = 'button'; cover.setAttribute('aria-label', title); cover.setAttribute('aria-haspopup', 'dialog');
      cover.addEventListener('click', () => {
        if (select.disabled) return;
        sheet({title, plain: true, columns: Number(row.dataset.columns) || 2, items: [...select.options].map(option => ({
          label: option.textContent, note: option.dataset.note, color: option.dataset.color, on: option.value === select.value,
          run: () => { select.value = option.value; select.dispatchEvent(new Event('change', {bubbles: true})); }}))});
      });
      row.append(icon('right'), cover);
    }
  }
  /** Shows a stored value that isn't one of the listed choices (for example from an earlier version). */
  function setChoice(select, value, text) {
    if (!select) return;
    value = String(value);
    if (![...select.options].some(option => option.value === value)) {
      const option = create('option', '', text ?? value); option.value = value; select.append(option);
    }
    select.value = value;
  }
  function paintIcons(root = document) {
    for (const spot of root.querySelectorAll('i[data-icon]')) spot.replaceWith(icon(spot.dataset.icon));
  }
  function wirePassphrases() {
    for (const input of document.querySelectorAll('input[type="password"]')) {
      if (input.closest('.pw-wrap')) continue;
      const wrap = create('span', 'pw-wrap');
      const eye = iconButton('eye', 'Show passphrase', 'pw-eye');
      input.replaceWith(wrap);
      wrap.append(input, eye);
      function show(visible) {
        input.type = visible ? 'text' : 'password';
        const svg = icon('eye');
        if (visible) {
          const slash = document.createElementNS(NS, 'path');
          slash.setAttribute('d', 'M3 3l18 18');
          svg.append(slash);
        }
        eye.replaceChildren(svg);
        eye.setAttribute('aria-label', visible ? 'Hide passphrase' : 'Show passphrase');
        eye.setAttribute('aria-pressed', String(visible));
      }
      eye.addEventListener('click', () => { show(input.type === 'password'); input.focus(); });
      input.form?.addEventListener('submit', () => show(false));
      input.addEventListener('mask-passphrase', () => show(false));
      show(false);
    }
  }
  function maskPassphrases() {
    for (const field of document.querySelectorAll('.pw-wrap input[type="text"]')) field.dispatchEvent(new Event('mask-passphrase'));
  }
  // Preserve actionable worker guidance. Browser exceptions belong in diagnostics.
  function userMessage(error, fallback = 'Arbora couldn’t complete that action. Try again.') {
    const message = String(error?.message || error || '').replace(/^(Manager|Sync): /, '');
    if (!message || /^(?:[\w.]+(?:Error|Exception):|Failed to execute|Cannot read|Cannot set|Invalid invocation|Error in invocation|Unchecked runtime|No tab with id|Could not establish connection|The message port closed|Extension context invalidated)|\b(?:chrome-extension:\/\/|runtime\.lastError|at \w+ \(.+?:\d+:\d+\))|^[A-Z_]{3,}$/.test(message) ||
        (error instanceof Error && error.name !== 'Error')) {
      globalThis.ArboraDebug?.log('ui-exception', {error: error instanceof Error ? error : new Error(message)});
      return fallback;
    }
    return message;
  }

  async function copyUrl(url) {
    try {
      await navigator.clipboard.writeText(url || '');
    } catch {
      globalThis.ArboraTree.status('Clipboard is not available here.', 'stay', 'clipboard-unavailable');
      return;
    }
    globalThis.ArboraTree.status('URL copied.', 'auto', 'url-copied');
  }

  globalThis.ArboraUI = {userMessage, copyUrl, wirePassphrases, maskPassphrases, icon, create, row, faviconUrl, iconButton, sheet, confirm, editRow, inline, wireChoices, setChoice, paintIcons,
    get open() { return Boolean(current); }};
})();
