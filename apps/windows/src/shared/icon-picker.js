import { emojiGroups, emojiList } from './emoji-data.js';
import { emojiIcon } from './tree-icons.js';

// Session change 6: the Tree icon picker, shared by Settings › Appearance and the floating window that
// the Tree menu's Change Icon… opens. Like a phone emoji keyboard: a search field, a row of category
// tabs (Icons, Recent, then the nine standard emoji categories) and a grid of choices.
//
// icons:    the Map from readTreeIcons() (built-in icons, uploads, the old presets, any standard emoji)
// selected: the id of the Tree's current icon ('' or null = the folder icon)
// recent:   emoji picked before, newest first (readRecentEmoji())
// onPick(id, icon): called when a choice is clicked ('' = the folder icon)
//
// Returns { element, value(), setIcons(icons, selected?), setRecent(recent), focus() }.

const folderChoice = { id: '', label: 'Folder icon (default)', type: 'folder' };

function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function imageSource(icon) {
  if (icon.type === 'folder') return '/icons/folder.svg';
  if (icon.type === 'builtin' && /^[a-z0-9-]+\.svg$/i.test(icon.file)) return '/icons/trees/' + icon.file;
  if (icon.type === 'image' && ['image/png', 'image/svg+xml', 'image/x-icon'].includes(icon.mime) &&
      typeof icon.data === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(icon.data)) {
    return 'data:' + icon.mime + ';base64,' + icon.data;
  }
  return '/icons/folder.svg';
}

function groupOf(text) {
  return emojiGroups.find((group) => emojiList(group).some((emoji) => emoji.text === text))?.key;
}

export function createIconPicker({ icons = new Map(), selected = '', recent = [], includeDefault = true, onPick } = {}) {
  let current = selected ?? '';
  let currentIcons = icons;
  let recentList = recent;
  let tab = initialTab();

  const element = make('div', 'ip');
  const top = make('div', 'ip-top');
  const searchField = make('label', 'ip-search');
  const search = make('input');
  search.type = 'search';
  search.placeholder = 'Search emoji';
  search.setAttribute('aria-label', 'Search emoji');
  search.autocomplete = 'off';
  searchField.append(search);
  const tabs = make('div', 'ip-tabs');
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', 'Icon categories');
  top.append(searchField, tabs);
  const heading = make('div', 'ip-heading');
  const grid = make('div', 'ip-grid');
  grid.setAttribute('role', 'listbox');
  grid.setAttribute('aria-label', 'Tree icons');
  element.append(top, heading, grid);

  const tabList = [
    { key: 'icons', label: 'Icons and uploads', glyph: { image: '/icons/folder.svg' } },
    { key: 'recent', label: 'Recently used', glyph: { text: '🕘' } },
    ...emojiGroups.map((group) => ({ key: group.key, label: group.label, glyph: { text: group.tab } })),
  ];
  for (const entry of tabList) {
    const button = make('button', 'ip-tab');
    button.type = 'button';
    button.title = entry.label;
    button.dataset.tab = entry.key;
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-label', entry.label);
    if (entry.glyph.image) {
      const image = make('img');
      image.src = entry.glyph.image;
      image.alt = '';
      button.append(image);
    } else button.textContent = entry.glyph.text;
    button.addEventListener('click', () => {
      search.value = '';
      tab = entry.key;
      draw();
    });
    tabs.append(button);
  }

  function initialTab() {
    const icon = current ? currentIcons.get(current) : undefined;
    if (icon?.type === 'emoji' && current.startsWith('emoji-')) return groupOf(icon.text) ?? 'icons';
    return 'icons';
  }

  function choice(icon) {
    const button = make('button', 'ip-choice');
    button.type = 'button';
    button.title = icon.label ?? icon.name ?? icon.text;
    button.setAttribute('role', 'option');
    button.setAttribute('aria-label', button.title);
    button.dataset.iconId = icon.id;
    const isCurrent = icon.id === current || (!current && icon.id === '');
    button.setAttribute('aria-selected', String(isCurrent));
    if (icon.type === 'emoji') button.textContent = icon.text;
    else {
      const image = make('img');
      image.alt = '';
      image.src = imageSource(icon);
      button.append(image);
    }
    button.addEventListener('click', () => {
      current = icon.id;
      for (const other of grid.querySelectorAll('.ip-choice')) {
        other.setAttribute('aria-selected', String(other.dataset.iconId === current));
      }
      onPick?.(icon.id, icon.id ? currentIcons.get(icon.id) ?? icon : undefined);
    });
    return button;
  }

  function emojiChoices(list) {
    return list.map(({ text, name }) => choice({ ...emojiIcon(text), label: name ? `${text} ${name}` : text }));
  }

  function iconsTabChoices() {
    // The old ten presets are standard emoji, so they live in their categories, not here.
    const stored = [...currentIcons.values()].filter((icon) => !(icon.type === 'emoji' && icon.id.startsWith('emoji-')));
    return (includeDefault ? [folderChoice, ...stored] : stored).map(choice);
  }

  function draw() {
    const query = search.value.trim().toLowerCase();
    for (const button of tabs.children) {
      const active = !query && button.dataset.tab === tab;
      button.setAttribute('aria-selected', String(active));
      button.tabIndex = active ? 0 : -1;
    }
    let choices;
    if (query) {
      const words = query.split(/\s+/);
      // Each search word must start a word of the emoji's name ("cat" finds cats, not "identification").
      const found = emojiGroups.flatMap(emojiList).filter(({ name }) => {
        const parts = name.toLowerCase().split(/[\s:,'’-]+/);
        return words.every((word) => parts.some((part) => part.startsWith(word)));
      });
      heading.textContent = found.length ? 'Search results' : 'No emoji found';
      choices = emojiChoices(found);
    } else if (tab === 'icons') {
      heading.textContent = 'Icons and uploads';
      choices = iconsTabChoices();
    } else if (tab === 'recent') {
      heading.textContent = recentList.length ? 'Recently used' : 'No recently used emoji yet';
      choices = emojiChoices(recentList.map((text) => ({ text })));
    } else {
      const group = emojiGroups.find(({ key }) => key === tab);
      heading.textContent = group.label;
      choices = emojiChoices(emojiList(group));
    }
    grid.replaceChildren(...choices);
    grid.scrollTop = 0;
  }

  search.addEventListener('input', draw);
  // Arrow keys move between choices in the grid (columns follow the grid's width).
  grid.addEventListener('keydown', (event) => {
    const buttons = [...grid.querySelectorAll('.ip-choice')];
    const index = buttons.indexOf(document.activeElement);
    if (index < 0) return;
    const columns = Math.max(1, Math.round(grid.clientWidth / (buttons[0].offsetWidth || 1)));
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: columns, ArrowUp: -columns }[event.key];
    if (!step) return;
    event.preventDefault();
    buttons[Math.min(buttons.length - 1, Math.max(0, index + step))]?.focus();
  });
  draw();

  return {
    element,
    value: () => current,
    setIcons(updated, selection) {
      currentIcons = updated;
      if (selection !== undefined) {
        current = selection ?? '';
        tab = initialTab();
      }
      draw();
    },
    setRecent(updated) {
      recentList = updated;
      if (tab === 'recent') draw();
    },
    focus() {
      (grid.querySelector('.ip-choice[aria-selected="true"]') ?? search).focus({ preventScroll: true });
      grid.querySelector('.ip-choice[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
    },
  };
}
