import { defaultSearchOptions, searchOptionLabels, searchWords } from '../shared/search.js';
import { bindMenuButton } from './feedback.js';

const accessKeys = { title: 'T', url: 'U', folders: 'F', custom: 'C', closed: 'L' };

// SB1/SB2: the search field, its × button and the ⋯ menu of what to search. `query()` returns what the
// panel needs to filter (null while fewer than 2 characters are typed, SE1); `onChange` is called whenever
// the text, the ticked options or the result mode (Settings → Search) change.
export function setupSearch({ input, clear, optionsButton, incognito = false }) {
  const options = defaultSearchOptions();
  if (incognito) options.closed = false;
  let mode = 'filter';
  let syncConnected = false;
  const listeners = new Set();
  const changed = () => listeners.forEach((listener) => listener());

  input.addEventListener('input', () => {
    clear.hidden = input.value.length === 0;
    changed();
  });
  function clearQuery() {
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  clear.addEventListener('click', () => {
    clearQuery();
    input.focus();
  });

  bindMenuButton(optionsButton, 'What to search', () => Object.entries(searchOptionLabels)
    .filter(([key]) => (!incognito || key !== 'closed') && (key !== 'synced' || syncConnected))
    .map(([key, label]) => ({
      label,
      accessKey: accessKeys[key],
      checked: options[key],
      keepOpen: true,
      run(checked) {
        options[key] = checked;
        changed();
      },
    })));
  optionsButton.disabled = false;

  return {
    clearQuery,
    query() {
      const words = searchWords(input.value);
      return words && { words, options: { ...options }, mode };
    },
    setMode(value) {
      if (value === mode) return;
      mode = value;
      changed();
    },
    setSyncConnected(value) {
      if (syncConnected === Boolean(value)) return;
      syncConnected = Boolean(value);
      changed();
    },
    onChange(listener) { listeners.add(listener); },
  };
}
