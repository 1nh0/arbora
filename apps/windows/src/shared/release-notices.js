/* Arbora release notifications. The signed package supplies the platform feed. */
'use strict';
(() => {
  const preferenceKey = 'arboraReleaseCheckHours';
  const resultKey = 'arboraReleaseCheckResult';
  const dismissKey = 'arboraDismissedRelease';
  const access = {origins: ['https://github.com/*', 'https://release-assets.githubusercontent.com/*']};
  const namespace = 'http://www.google.com/update2/response';
  const hour = 60 * 60 * 1000;
  const platformPath = /^\/(.+)\/releases\/download\/update-feed\/(android|windows)-updates\.xml$/;
  const validVersion = value => /^\d{1,5}(\.\d{1,5}){0,3}$/.test(value || '');
  function newer(candidate, installed) {
    const a = candidate.split('.').map(Number), b = installed.split('.').map(Number);
    for (let i = 0; i < 4; i++) {
      const difference = (a[i] ?? 0) - (b[i] ?? 0);
      if (difference !== 0) return difference > 0;
    }
    return false;
  }
  function feedFrom(manifest) {
    try {
      const url = new URL(manifest.update_url);
      const match = url.pathname.match(platformPath);
      if (url.origin !== 'https://github.com' || url.username || url.password || url.search || url.hash ||
          !match || !/^[\w.-]+\/[\w.-]+$/.test(match[1]) || !validVersion(manifest.version)) return null;
      return {url, repository: match[1], platform: match[2], installed: manifest.version};
    } catch {
      return null;
    }
  }
  function publishedRelease(xml, feed, extensionId) {
    const root = new DOMParser().parseFromString(xml, 'application/xml').documentElement;
    if (root.namespaceURI !== namespace || root.localName !== 'gupdate') throw Error('Unsupported update feed');
    const app = [...root.children].find(node => node.namespaceURI === namespace && node.localName === 'app' &&
      node.getAttribute('appid') === extensionId);
    const update = app && [...app.children].find(node => node.namespaceURI === namespace && node.localName === 'updatecheck');
    const version = update?.getAttribute('version');
    if (!validVersion(version)) throw Error('Release version missing');
    const asset = new URL(update.getAttribute('codebase'));
    const prefix = '/' + feed.repository + '/releases/download/';
    if (asset.origin !== feed.url.origin || asset.username || asset.password || asset.search || asset.hash ||
        !asset.pathname.startsWith(prefix)) throw Error('Unexpected release location');
    const [tag, filename, extra] = asset.pathname.slice(prefix.length).split('/');
    if (!tag || extra !== undefined || filename !== `arbora-${feed.platform}-${version}.crx`)
      throw Error('Unexpected release asset');
    return {version, url: new URL('/' + feed.repository + '/releases/tag/' + tag, feed.url).href};
  }
  async function installedFeed() {
    const manifest = chrome.runtime.getManifest();
    const feed = feedFrom(manifest);
    if (!feed) return null;
    if (chrome.management?.getSelf) {
      const self = await chrome.management.getSelf();
      if (self.installType === 'development') return null;
    }
    return feed;
  }

  async function mount() {
    const notice = document.querySelector('[data-release-notice]');
    const settings = document.querySelector('[data-release-settings]');
    if (!notice && !settings) return;
    const feed = await installedFeed();
    if (!feed) return;
    const storage = chrome.storage.local;
    const hours = settings?.querySelector('input');
    const check = settings?.querySelector('button');
    const status = settings?.querySelector('[role="status"]');
    const render = async () => {
      if (!notice) return;
      const result = await storage.get([resultKey, dismissKey]);
      const release = result[resultKey]?.release;
      const visible = validVersion(release?.version) && newer(release.version, feed.installed) &&
        result[dismissKey] !== release.version;
      notice.hidden = !visible;
      if (visible) {
        notice.querySelector('[role="status"]').textContent = `Arbora ${release.version} is available.`;
        notice.querySelector('a').href = release.url;
        notice.querySelector('button').onclick = () => {
          void storage.set({[dismissKey]: release.version}).catch(() => {});
        };
      }
    };
    const requestAccess = () => chrome.permissions.request(access);
    async function checkRelease(force) {
      return navigator.locks.request('arbora-release-check', async () => {
        const saved = await storage.get([preferenceKey, resultKey]);
        const now = Date.now();
        const interval = saved[preferenceKey] || 0;
        if (!force && (!interval || now - (saved[resultKey]?.checkedAt || 0) < interval * hour)) return null;
        try {
          if (!await chrome.permissions.contains(access)) return force ? 'GitHub access is needed to check for a release.' : null;
          const response = await fetch(feed.url, {credentials: 'omit', cache: 'no-cache', signal: AbortSignal.timeout(10000)});
          if (!response.ok) throw Error('Update feed unavailable');
          const xml = await response.text();
          if (xml.length > 65536) throw Error('Update feed too large');
          const release = publishedRelease(xml, feed, chrome.runtime.id);
          await storage.set({[resultKey]: {checkedAt: now, release}});
          return newer(release.version, feed.installed) ? `Arbora ${release.version} is available.` : 'Arbora is up to date.';
        } catch {
          await storage.set({[resultKey]: {...saved[resultKey], checkedAt: now}});
          return 'Could not check for a new release.';
        }
      });
    }
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && (changes[resultKey] || changes[dismissKey])) void render().catch(() => {});
    });
    if (settings) {
      hours.value = String((await storage.get(preferenceKey))[preferenceKey] || 0);
      hours.addEventListener('change', async () => {
        if (!hours.reportValidity()) return;
        const interval = hours.valueAsNumber;
        try {
          if (interval > 0 && !await requestAccess()) {
            hours.value = String((await storage.get(preferenceKey))[preferenceKey] || 0);
            status.textContent = 'GitHub access is needed to enable release checks.';
            return;
          }
          await storage.set({[preferenceKey]: interval});
          status.textContent = '';
        } catch { status.textContent = 'Could not save the check interval.'; }
      });
      check.addEventListener('click', async () => {
        check.disabled = true;
        status.textContent = 'Checking for a new release…';
        try {
          status.textContent = await requestAccess() ? await checkRelease(true) : 'GitHub access is needed to check for a release.';
        } catch { status.textContent = 'Could not check for a new release.'; }
        finally { check.disabled = false; }
      });
      settings.hidden = false;
    }
    if (notice) {
      await render();
      const opened = () => { void checkRelease(false).catch(() => {}); };
      document.addEventListener('visibilitychange', () => { if (!document.hidden) opened(); });
      if (!document.hidden) opened();
    }
  }
  void mount().catch(() => {});
})();
