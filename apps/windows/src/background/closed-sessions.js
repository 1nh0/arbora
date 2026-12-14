const RECENT_MS = 5000;

function isRecent(lastModified, now) {
  return Number.isFinite(lastModified) && Math.abs(now - lastModified * 1000) <= RECENT_MS;
}

function matchingTab(tabs, { url, title }) {
  const matches = tabs.filter((tab) => tab.sessionId && tab.url === url && !tab.incognito);
  if (matches.length === 1) return matches[0];
  const titled = matches.filter((tab) => tab.title === title);
  if (titled.length === 1) return titled[0];
}

export function closedSessions(browser) {
  const consumed = new Set();
  const getRecent = () => browser.sessions?.getRecentlyClosed().catch(() => []) ?? Promise.resolve([]);

  async function seed(known) {
    if (known) {
      for (const id of known) consumed.add(id);
      return;
    }
    for (const entry of await getRecent()) {
      for (const tab of entry.window?.tabs ?? [entry.tab]) {
        if (tab?.sessionId) consumed.add(tab.sessionId);
      }
    }
  }

  async function capture(nodes, closedAt, wholeWindow = false) {
    const all = await getRecent();
    const recent = all.filter((entry) => isRecent(entry.lastModified, closedAt));
    let tabs = recent.flatMap(({ tab }) => tab ? [tab] : []);
    if (wholeWindow) {
      // A closed window has a single browser history entry, with a session ID per child tab.
      const candidates = recent.map(({ window }) => (window?.tabs ?? []).filter(({ sessionId }) => !consumed.has(sessionId)))
        .filter((entries) => entries.length && entries.every(({ url }) => nodes.some((node) => node.url === url)));
      if (candidates.length === 1) tabs = candidates[0];
      else if (candidates.length || nodes.length !== 1) tabs = [];
    }
    const result = new Map();
    for (const node of nodes) {
      const match = matchingTab(tabs.filter((tab) => !consumed.has(tab.sessionId)), node);
      // Identical URLs and titles in a bulk native close cannot reliably be assigned different histories.
      if (!match || nodes.filter((item) => item.url === node.url && item.title === node.title).length > 1) continue;
      consumed.add(match.sessionId);
      result.set(node.id, match.sessionId);
    }
    // Hold only IDs Chrome can still return (TH3).
    const available = new Set(all.flatMap((entry) => entry.window?.tabs ?? [entry.tab]).map((tab) => tab?.sessionId));
    for (const id of consumed) if (!available.has(id)) consumed.delete(id);
    return result;
  }

  async function restore(node) {
    if (!node.vivaldiSessionId || !browser.sessions) return;
    // --D-- TH3/LT3: Chrome keeps native history only while its session entry is available.
    const recent = await getRecent();
    const available = recent.some((entry) => (entry.window?.tabs ?? [entry.tab]).some((tab) =>
      tab?.sessionId === node.vivaldiSessionId && tab.url === node.url && !tab.incognito));
    if (available) return browser.sessions.restore(node.vivaldiSessionId).then(({ tab }) => tab, () => undefined);
  }

  return { seed, capture, restore, known: () => [...consumed] };
}
