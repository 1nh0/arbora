// YO8: the page a synced tab opens as when Arbora can't open its address here.
// The original title and address travel in the page's own query string and are only ever
// shown as text (see src/placeholder/placeholder.js): never as markup, a link or a navigation.
export const PLACEHOLDER_PATH = 'src/placeholder/placeholder.html';
export const MAX_TITLE_LENGTH = 1000;
export const MAX_ADDRESS_LENGTH = 100_000;

export function placeholderUrl(base, title, address) {
  const url = new URL(base);
  url.searchParams.set('title', String(title ?? '').slice(0, MAX_TITLE_LENGTH));
  url.searchParams.set('url', String(address ?? '').slice(0, MAX_ADDRESS_LENGTH));
  return url.href;
}

// Returns the original { title, address } when `url` is a placeholder page of this install, else null.
export function readPlaceholderUrl(url, base) {
  if (typeof url !== 'string' || !URL.canParse(url)) return null;
  const parsed = new URL(url);
  const own = new URL(base);
  if (parsed.protocol !== own.protocol || parsed.host !== own.host || parsed.pathname !== own.pathname) return null;
  return readPlaceholderQuery(parsed.search);
}

export function readPlaceholderQuery(search) {
  const params = new URLSearchParams(search);
  return { title: params.get('title') ?? '', address: params.get('url') ?? '' };
}

// NS5 (session change 2): a "pending" tab is a placeholder page standing in for a saved web page until
// Arbora has loaded that page once in the background (registered it), or the user opens the tab. It loads
// at once with no network request and Vivaldi keeps it over a restart, under the saved title.
// Only web addresses wait this way; the placeholder page itself opens them when the tab is shown.
export const PENDING_PARAM = 'pending';

export function canWaitAsPending(address) {
  if (typeof address !== 'string' || address.length > MAX_ADDRESS_LENGTH || !URL.canParse(address)) return false;
  return ['http:', 'https:'].includes(new URL(address).protocol);
}

export function pendingUrl(base, title, address, identity) {
  const url = new URL(placeholderUrl(base, title, address));
  url.searchParams.set(PENDING_PARAM, '1');
  if (identity) {
    url.searchParams.set('mode', 'demand');
    for (const [key, value] of Object.entries(identity)) url.searchParams.set(key, value);
  }
  return url.href;
}

// Returns { title, address } when `url` is a pending tab's placeholder page, else null. Any Arbora install's
// page counts: only this install makes them, and restart matching has no install address to compare.
export function readPendingUrl(url) {
  if (typeof url !== 'string' || !url.startsWith('chrome-extension:') || !URL.canParse(url)) return null;
  const parsed = new URL(url);
  if (parsed.pathname !== `/${PLACEHOLDER_PATH}` || parsed.searchParams.get(PENDING_PARAM) !== '1') return null;
  const page = readPlaceholderQuery(parsed.search);
  return canWaitAsPending(page.address) ? page : null;
}

// The page a tab stands for: a pending tab's saved address, otherwise the tab's own address.
export const pageAddress = (url) => readPendingUrl(url)?.address ?? url;

export function demandIdentity(address, base = globalThis.chrome?.runtime?.getURL(PLACEHOLDER_PATH)) {
  if (!base || !readPendingUrl(address)) return null;
  const url = new URL(address), own = new URL(base);
  if (url.host !== own.host || url.protocol !== own.protocol || url.pathname !== own.pathname || url.searchParams.get('mode') !== 'demand') return null;
  const identity = Object.fromEntries(['run','win','row'].map(key => [key, url.searchParams.get(key)]));
  return Object.values(identity).every(value => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)) ? identity : null;
}
