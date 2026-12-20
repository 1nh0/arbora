import { drawIcon, faviconSource, treeIconSource } from './icons.js';
import { highlightParts } from '../shared/search.js';
import { bindContextMenu } from './feedback.js';

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}

function icon(name, target = element('span')) {
  target.dataset.icon = name;
  drawIcon(target, name);
  return target;
}

function toggleChildren(button, children, expanded, onToggle) {
  function apply(value) {
    button.setAttribute('aria-expanded', String(value));
    children.hidden = !value;
  }
  apply(expanded ?? true);
  button.addEventListener('click', () => {
    const value = children.hidden;
    apply(value);
    onToggle?.(value);
  });
}

// Layout accepts presentation state. The caller supplies counts, selection, and
// browser/model actions so the same rows can be used in Closed and the Trees.
export function createRow(item, { depth = 0, closed = false } = {}) {
  const { kind, title, count, active, selected, hibernated, activeAncestor } = item;
  const row = element('div', 'row row-' + kind);
  if (item.synced) row.dataset.syncedItem = 'true';
  if (item.id && !closed) row.dataset.itemId = item.id;
  if (item.closedId && closed) row.dataset.closedId = item.closedId;
  if (item.draggable) row.draggable = true;
  if (item.onContextMenu) bindContextMenu(row, item.onContextMenu);
  if (item.onRename || item.onRestore) row.addEventListener('dblclick', (event) => {
    if (!event.target.closest('button, input')) (item.onRestore ?? item.onRename)(row);
  });
  if (item.onOpen) row.addEventListener('dblclick', (event) => {
    if (!event.target.closest('button, input')) item.onOpen(event);
  });
  if (item.onSelect) row.addEventListener('click', (event) => {
    // CA6: a click on a folder selects it only; the triangle button is the one that expands it.
    if (!event.target.closest('button, input')) item.onSelect(row, event);
  });
  // CA5: a middle-press on any row must not start the browser's autoscroll (a folder does nothing, CA5).
  row.addEventListener('mousedown', (event) => { if (event.button === 1) event.preventDefault(); });
  if (item.onMiddleClick) {
    row.addEventListener('auxclick', (event) => {
      if (event.button !== 1) return;
      event.preventDefault();
      item.onMiddleClick();
    });
  }
  row.classList.toggle('row-active', Boolean(active));
  row.classList.toggle('row-selected', Boolean(selected));
  row.classList.toggle('row-hibernated', Boolean(hibernated));
  row.classList.toggle('row-closed', closed);
  row.classList.toggle('row-unread', !closed && Boolean(item.unread));
  // Session Management Layout ED7 / ED9: excluded rows are struck through; ED8 marks what changed.
  row.classList.toggle('row-excluded', Boolean(item.excluded));
  if (item.change) row.dataset.change = item.change;
  const inner = element('div', 'row-inner');
  inner.style.setProperty('--depth', depth);
  row.append(inner);

  const triangle = kind === 'tab' ? null : element('button', 'triangle');
  if (triangle) {
    triangle.setAttribute('aria-label', 'Toggle ' + title);
    inner.append(triangle);
  } else {
    const spacer = element('span', 'triangle-spacer');
    spacer.setAttribute('aria-hidden', 'true');
    inner.append(spacer);
  }
  const label = element('span', 'row-title');
  if (item.highlight?.length) {
    // SB3: the matching text in a title has a pale yellow background.
    for (const { text, hit } of highlightParts(title, item.highlight)) {
      label.append(hit ? element('mark', 'search-hit', text) : document.createTextNode(text));
    }
  } else {
    label.textContent = title;
  }
  label.title = title;
  if (kind === 'tree' && ['bold', 'normal'].includes(item.nameFontWeight)) label.style.fontWeight = item.nameFontWeight;
  if (kind === 'tree' && ['italic', 'normal'].includes(item.nameSlant)) label.style.fontStyle = item.nameSlant;
  if (item.onContextMenu) label.tabIndex = 0;
  if (item.onActivate) {
    row.addEventListener('click', item.onActivate);
    label.tabIndex = 0;
    label.setAttribute('role', 'button');
    if (active) label.setAttribute('aria-current', 'true');
    if (item.destination) {
      label.setAttribute('aria-disabled', String(Boolean(item.hibernated)));
      label.setAttribute('aria-pressed', String(Boolean(selected)));
    }
    label.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        item.onActivate(event);
      }
    });
  }

  const image = element('img', 'row-icon');
  image.alt = '';
  image.draggable = false;
  if (kind === 'tab') {
    image.src = item.syncedFavicon ?? faviconSource(item.url, item.favIconUrl);
    image.addEventListener('error', () => {
      const fallback = item.syncedFavicon && image.src === item.syncedFavicon
        ? faviconSource(item.url) : faviconSource('about:blank');
      if (image.src !== fallback) image.src = fallback;
    });
  } else if (item.icon?.type === 'emoji') {
    const emoji = element('span', 'row-icon row-emoji', item.icon.text);
    emoji.setAttribute('aria-hidden', 'true');
    inner.append(emoji);
  } else {
    image.src = treeIconSource(item.icon);
    image.addEventListener('error', () => { image.src = '/icons/folder.svg'; }, { once: true });
  }
  if (image.hasAttribute('src')) inner.append(image);
  if (kind === 'tree' && /^#[0-9a-f]{6}$/i.test(item.color)) label.style.setProperty('--tree-color', item.color);
  if (item.pathText) {
    // VW6 and SB3: show the path in small grey text under the title.
    const text = element('span', 'row-text');
    text.append(label, element('span', 'row-path', item.pathText));
    inner.append(text);
  } else {
    inner.append(label);
  }

  if (item.ageText) inner.append(element('span', 'row-age', item.ageText));
  if (item.mark) inner.append(element('span', 'row-mark', item.mark));
  if (active || activeAncestor) inner.append(element('span', active ? 'active-dot' : 'active-dot ancestor-dot'));
  if (triangle && count != null) inner.append(element('span', 'count-pill', count));
  if (kind === 'tab' && !closed && item.onClose) {
    const close = icon('close', element('button', 'row-close'));
    close.title = 'Close tab';
    close.setAttribute('aria-label', 'Close ' + title);
    close.addEventListener('click', (event) => {
      event.stopPropagation();
      item.onClose();
    });
    inner.append(close);
  }
  return { row, triangle };
}

function appendItem(parent, item, depth, closed) {
  const { row, triangle } = createRow(item, { depth, closed });
  parent.append(row);
  if (!triangle) return;
  const children = element('div');
  if (!closed && item.id) children.dataset.childrenOf = item.id;
  if (closed && item.closedId) children.dataset.closedChildrenOf = item.closedId;
  for (const child of item.children ?? []) appendItem(children, child, depth + 1, closed);
  triangle.hidden = Boolean(item.destination) && !item.children.length;
  toggleChildren(triangle, children, item.expanded, item.onToggle);
  parent.append(children);
}

function sectionHeader(section, body, iconName, isSubheader = false) {
  const header = element('button', isSubheader ? 'section-subheader' : 'section-header');
  const label = element('span', 'section-title');
  if (section.onRename) label.append(element('span', 'window-name', section.title));
  else label.textContent = section.title;
  if (section.current) label.append(element('span', 'own-window', ' (this window)'));
  header.classList.toggle('section-excluded', Boolean(section.excluded));
  header.append(element('span', 'triangle'));
  if (iconName) header.append(icon(iconName));
  else {
    const image = element('img', 'row-icon');
    image.alt = '';
    image.src = faviconSource(section.url, section.favIconUrl);
    image.addEventListener('error', () => { image.src = faviconSource('about:blank'); }, { once: true });
    header.append(image);
    header.title = section.title;
  }
  if (section.branches && section.url) {
    const text = element('span', 'row-text');
    text.append(label, element('span', 'row-path', section.url));
    header.classList.add('duplicate-page');
    header.title = section.title + '\n' + section.url;
    header.append(text);
  } else header.append(label);
  if (section.active) header.append(element('span', 'active-dot'));
  if (section.count !== undefined) header.append(element('span', 'count-pill', section.count));
  if (section.onContextMenu && (!isSubheader || section.closedWindow || section.syncedWindow)) {
    bindContextMenu(header, section.onContextMenu);
  }
  if (section.onRestore || section.onRename) {
    // Collapsing the rows can shift a scrolled header away from the second click.
    let pendingToggle;
    const apply = (expanded) => {
      header.setAttribute('aria-expanded', String(expanded));
      body.hidden = !expanded;
    };
    const toggle = () => {
      const expanded = body.hidden;
      apply(expanded);
      section.onToggle?.(expanded);
    };
    apply(section.expanded ?? true);
    header.addEventListener('click', (event) => {
      if (event.detail > 1) return;
      clearTimeout(pendingToggle);
      if (event.detail === 0) toggle();
      else pendingToggle = setTimeout(toggle, 350);
    });
    header.addEventListener('dblclick', () => {
      clearTimeout(pendingToggle);
      if (section.onRestore) section.onRestore();
      else section.onRename();
    });
  } else toggleChildren(header, body, section.expanded, section.onToggle);
  return header;
}

function treeCards(trees) {
  const cards = element('div', 'cards');
  for (const tree of trees) {
    if (cards.childElementCount) {
      const divider = element('div', 'tree-divider');
      divider.setAttribute('aria-hidden', 'true');
      cards.append(divider);
    }
    const card = element('div', 'tree-card');
    appendItem(card, tree, 0, false);
    cards.append(card);
  }
  return cards;
}

// SB3 list mode: the Trees and the Closed section are hidden; matching tabs show as a flat list.
export function renderSearchList(target, rows) {
  const list = element('div', 'search-list');
  for (const item of rows) list.append(createRow(item, { closed: item.closedRow }).row);
  target.replaceChildren(list);
}

export function renderNoMatches(target) {
  target.replaceChildren(element('div', 'no-match', 'No tabs match'));
}

// `showClosed: false` leaves the Closed section out (PW5, move picker, Edit view).
export function renderTreeLayout(target, {
  windows = [], views = [], closed = {}, showClosed = true, groupWindows = false, noMatches = false, synced, trees,
} = {}) {
  const content = document.createDocumentFragment();
  // CL10/SB3 (#149): a filter-mode search with no match shows the grey message and still the Closed header.
  if (noMatches) content.append(element('div', 'no-match', 'No tabs match'));
  // Layout CS7: one Trees heading above every window's Trees (only in the panel's Tree Management view).
  let treeArea = content;
  if (trees && windows.length) {
    const section = element('section', 'panel-section trees-section');
    const body = element('div', 'section-body');
    const count = windows.reduce((total, win) => total + (win.count ?? 0), 0);
    // Session change 6 (SW3): `trees.title` can add the only window's custom name ("Trees · Work").
    section.append(sectionHeader({ ...trees, title: trees.title ?? 'Trees', count }, body, 'trees'), body);
    content.append(section);
    treeArea = body;
  }
  for (const win of windows) {
    const cards = treeCards(win.trees);
    if (win.id) cards.dataset.windowId = win.id;
    if (windows.length === 1 && !groupWindows) {
      treeArea.append(cards);
      continue;
    }
    const section = element('section', 'panel-section');
    cards.classList.add('section-body');
    section.append(sectionHeader(win, cards, 'window'), cards);
    treeArea.append(section);
  }

  function appendBranches(parent, branches) {
    parent.classList.add('tab-view-tree');
    for (const branch of branches) {
      if (branch.kind === 'window') {
        const body = element('div');
        for (const child of branch.children) appendItem(body, child, 1, false);
        parent.append(sectionHeader(branch, body, 'window', true), body);
      } else appendItem(parent, branch, 0, false);
    }
  }
  for (const view of views) {
    // Layout change 3 (CS8): each view is one white card headed by its own heading row, like Trees (CS7).
    const section = element('section', 'panel-section boxed-section');
    section.dataset.tabView = view.key;
    const body = element('div', 'section-body view-card');
    if (view.groups) {
      for (const group of view.groups) {
        const rows = element('div');
        if (group.branches) appendBranches(rows, group.branches);
        else for (const item of group.rows) rows.append(createRow(item).row);
        body.append(sectionHeader(group, rows, undefined, true), rows);
      }
    } else if (view.branches) {
      appendBranches(body, view.branches);
    } else {
      for (const item of view.rows) body.append(createRow(item).row);
    }
    section.append(sectionHeader(view, body, view.key), body);
    content.append(section);
  }

  if (synced) {
    const section = element('section', 'panel-section boxed-section synced-section');
    section.dataset.syncedTabs = '';
    const body = element('div', 'section-body view-card');
    for (const device of synced.devices) {
      const card = element('div', 'closed-card synced-device');
      const rows = element('div');
      for (const tree of (device.passphraseNeeded ? [] : device.trees ?? [])) {
        if (tree.kind === 'window') {
          const windowRows = element('div');
          for (const child of tree.children) appendItem(windowRows, child, 1, false);
          const windowHeader = sectionHeader({ title: tree.title, expanded: tree.expanded,
            onContextMenu: tree.onContextMenu, syncedWindow: true,
            onToggle: (expanded) => device.onWindowToggle?.(tree.id, expanded) }, windowRows, 'window', true);
          windowHeader.classList.add('synced-window-header');
          rows.append(windowHeader, windowRows);
        } else appendItem(rows, tree, 1, false);
      }
      const name = element('span', 'section-title synced-device-name');
      name.textContent = device.displayName;
      const filename = device.disambiguator ? element('span', 'synced-filename', `(${device.disambiguator})`) : null;
      const status = element('span', 'synced-status', device.statusText);
      const count = element('span', 'count-pill', device.count ?? 0);
      const heading = element('div', 'synced-device-header');
      const toggle = element(device.passphraseNeeded ? 'div' : 'button', 'section-subheader synced-device-toggle');
      if (!device.passphraseNeeded) toggle.type = 'button';
      if (!device.passphraseNeeded) toggle.append(element('span', 'triangle'));
      toggle.append(icon(device.platform === 'android' ? 'phone' : 'monitor'), name);
      if (filename) toggle.append(filename);
      if (device.passphraseNeeded) {
        toggle.append(icon('lock'));
        const link = element('a', 'synced-unlock', 'Enter passphrase');
        link.href = '#';
        link.addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); device.onUnlock?.(); });
        heading.append(link);
      } else toggle.append(status);
      toggle.append(count);
      if (!device.passphraseNeeded) toggle.setAttribute('aria-expanded', String(device.expanded !== false));
      if (device.onContextMenu) bindContextMenu(toggle, device.onContextMenu);
      if (!device.passphraseNeeded) {
        toggle.addEventListener('click', () => {
          const expanded = toggle.getAttribute('aria-expanded') !== 'true';
          toggle.setAttribute('aria-expanded', String(expanded));
          rows.hidden = !expanded;
          device.onToggle?.(expanded);
        });
      }
      heading.prepend(toggle);
      rows.hidden = device.expanded === false || Boolean(device.reason) || device.passphraseNeeded;
      if (device.reason) {
        const message = element('span', 'synced-status', device.reason);
        toggle.replaceChildren(icon(device.platform === 'android' ? 'phone' : 'monitor'), name);
        if (filename) toggle.append(filename);
        toggle.append(message, count);
        toggle.disabled = true;
        toggle.removeAttribute('aria-expanded');
        rows.hidden = true;
      }
      card.append(heading, rows);
      body.append(card);
    }
    const header = element('button', 'section-header synced-header');
    header.type = 'button';
    header.append(element('span', 'triangle'), icon('cloud'), element('span', 'section-title', 'Synced Tabs'),
      element('span', 'count-pill', synced.count));
    header.setAttribute('aria-expanded', String(synced.expanded !== false));
    if (synced.onContextMenu) bindContextMenu(header, synced.onContextMenu);
    header.addEventListener('click', () => {
      const expanded = header.getAttribute('aria-expanded') !== 'true';
      header.setAttribute('aria-expanded', String(expanded));
      body.hidden = !expanded;
      synced.onToggle?.(expanded);
    });
    body.hidden = synced.expanded === false;
    section.append(header, body);
    content.append(section);
  }

  if (!showClosed) {
    target.replaceChildren(content);
    return;
  }
  const history = element('section', 'panel-section boxed-section');
  const groups = element('div', 'section-body');
  for (const group of closed.groups ?? []) {
    const card = element('div', 'closed-card');
    const items = element('div');
    for (const item of group.items) appendItem(items, item, 0, true);
    if (closed.showGroupHeaders !== false) card.append(sectionHeader(group, items, 'window', true));
    card.append(items);
    groups.append(card);
  }
  if (!groups.childElementCount) groups.classList.remove('section-body');
  const header = sectionHeader({ ...closed, title: 'Closed', count: closed.count ?? 0 }, groups, 'closed');
  content.append(history);
  history.append(header, groups);
  target.replaceChildren(content);
}
