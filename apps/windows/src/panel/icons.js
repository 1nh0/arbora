const paths = {
  plus: 'M8 3v10M3 8h10',
  minus: 'M3 8h10',
  back: 'M10 3 5 8l5 5',
  edit: 'M3 10 10.8 2.2 13.8 5.2 6 13H3Zm6.5-6.5 3 3',
  folder: 'M2 4h4l2 2h6v7H2Z',
  target: 'M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2Zm0 4a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z',
  settings: 'm6 2-.4 1.8-1.2.7-1.8-.6-1.3 2.2 1.4 1.2v1.4L1.3 10l1.3 2.2 1.8-.6 1.2.7L6 14h2.6l.4-1.7 1.2-.7 1.8.6 1.3-2.2-1.4-1.3V7.3l1.4-1.2L12 3.9l-1.8.6L9 3.8 8.6 2ZM7.3 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z',
  trees: 'M3 2v12m0-8h7m-7 6h7M11 4h3v3h-3Zm0 6h3v3h-3Z',
  sessions: 'M2 10V2h10m-8 9V4h10v3M11 8a3 3 0 1 0 0 6 3 3 0 0 0 0-6Zm0 1.5V11l1 1',
  search: 'M6.5 2.5a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM9.5 9.5 14 14',
  close: 'm4 4 8 8m0-8-8 8',
  more: 'M3 8h.1m4.9 0h.1m4.9 0h.1',
  window: 'M2 3h12v10H2Zm0 3h12',
  windows: 'M2 10V2h10M4 4h10v10H4Zm0 3h10',
  closed: 'M2.5 4h11M6 4V2.5h4V4M4 4l.7 9.5h6.6L12 4M6.8 6.5v4.5M9.2 6.5v4.5',
  unread: 'M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2Z',
  duplicate: 'M2 11V2h9M5 5h9v9H5Z',
  inactive: 'M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2Zm0 2.5V8l2.5 1.5',
  hibernated: 'M13.5 9A6 6 0 0 1 7 2.5 6 6 0 1 0 13.5 9Z',
  cloud: 'M4 12h8a2.5 2.5 0 0 0 .2-5A4.2 4.2 0 0 0 4.3 6.5 2.8 2.8 0 0 0 4 12Z',
  monitor: 'M2 3h12v8H2Zm4 10h4m-2-2v2',
  phone: 'M5 1.5h6v13H5Zm2.5 10.8h1',
  lock: 'M4 7h8v7H4Zm2-0V5a2 2 0 0 1 4 0v2',
};

export function drawIcon(target, name) {
  const namespace = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(namespace, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(namespace, 'path');
  path.setAttribute('d', paths[name]);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', name === 'more' ? '2.4' : '1.3');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  if (name === 'unread') {
    const dot = document.createElementNS(namespace, 'circle');
    dot.setAttribute('cx', '8');
    dot.setAttribute('cy', '8');
    dot.setAttribute('r', '2');
    dot.setAttribute('fill', 'currentColor');
    svg.append(dot);
  }
  target.append(svg);
}

export function treeIconSource(icon) {
  const fallback = '/icons/folder.svg';
  if (icon?.type === 'builtin' && /^[a-z0-9-]+\.svg$/i.test(icon.file)) return '/icons/trees/' + icon.file;
  if (icon?.type !== 'image' || !['image/png', 'image/svg+xml', 'image/x-icon'].includes(icon.mime)) return fallback;

  const { data } = icon;
  if (typeof data !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(data) || data.length % 4 !== 0) return fallback;
  const padding = data.endsWith('==') ? 2 : Number(data.endsWith('='));
  if (data.length * 3 / 4 - padding > 256 * 1024) return fallback;
  return 'data:' + icon.mime + ';base64,' + data;
}

export function faviconSource(pageUrl, reported) {
  if (/^data:image\//i.test(reported ?? '')) return reported;
  // Chromium serves the cached favicon (or the browser's default). No site is contacted.
  const url = new URL(chrome.runtime.getURL('/_favicon/'));
  url.searchParams.set('pageUrl', pageUrl || 'about:blank');
  url.searchParams.set('size', '16');
  if (reported) url.searchParams.set('icon', reported);
  return url.href;
}
