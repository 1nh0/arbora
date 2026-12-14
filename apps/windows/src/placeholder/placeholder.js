import { PENDING_PARAM, readPendingUrl, readPlaceholderQuery } from '../shared/placeholder.js';

// YO8. Everything from the query string reaches the page through textContent and document.title only:
// never innerHTML, document.write, an href/src or a navigation. The one exception is a pending tab (below).
export function showPlaceholder(doc, search, clipboard, location) {
  if (new URLSearchParams(search).get(PENDING_PARAM) === '1') return showPending(doc, location);
  const { title, address } = readPlaceholderQuery(search);
  doc.title = title || address || 'Arbora';
  doc.getElementById('original-title').textContent = title;
  doc.getElementById('address').textContent = address;
  const status = doc.getElementById('copy-status');
  doc.getElementById('copy-address').addEventListener('click', async () => {
    try {
      await clipboard.writeText(address);
      status.textContent = 'Address copied.';
    } catch {
      status.textContent = "Arbora couldn't copy the address.";
    }
  });
}

// NS5 (session change 2): a pending tab shows the saved page's title and icon in Vivaldi's tab bar and
// opens the saved page as soon as the tab is shown (the user opened it). The page replaces this one, so
// it leaves no extra Back step. Only http(s) addresses are opened (readPendingUrl checks), and the page is
// not web-accessible, so no website can open it.
export function showPending(doc, location) {
  const page = readPendingUrl(location.href);
  doc.documentElement.classList.add('pending');
  if (!page) {
    doc.title = 'Arbora';
    return;
  }
  const { title, address } = page;
  doc.title = title || address;
  const icon = doc.querySelector('link[rel="icon"]');
  if (icon) icon.href = `/_favicon/?pageUrl=${encodeURIComponent(address)}&size=32`;
  doc.querySelector('h1').textContent = 'Opening…';
  doc.getElementById('original-title').textContent = title;
  doc.getElementById('address').textContent = address;
  let opened = false;
  const open = () => {
    if (opened || doc.visibilityState !== 'visible') return;
    opened = true;
    location.replace(address);
  };
  doc.addEventListener('visibilitychange', open);
  open();
}

if (typeof document !== 'undefined' && typeof location !== 'undefined') {
  showPlaceholder(document, location.search, navigator.clipboard, location);
}
