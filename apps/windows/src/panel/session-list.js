export const sessionScopes = {
  full: ['Full Sessions', 'windows'],
  window: ['Windows', 'window'],
  tree: ['Trees', 'trees'],
  folder: ['Folders', 'folder'],
};

const collator = new Intl.Collator(undefined, { sensitivity: 'base' });
const newest = (a, b, field = 'created') => b.info[field].localeCompare(a.info[field]);

export function listSessions(sessions, sort) {
  const auto = sessions.filter(({ info }) => info.fileType === 'auto' && !info.trashed).sort(newest);
  const trash = sessions.filter(({ info }) => info.trashed).sort((a, b) => newest(a, b, 'trashed'));
  const named = sessions.filter(({ info }) => info.fileType === 'named' && !info.trashed);
  const parents = new Map(named.filter(({ info }) => info.parentId === null).map((session) => [session.info.sessionId, session]));
  const versions = new Map();
  for (const session of named) {
    const parent = parents.get(session.info.parentId);
    if (!parent) continue;
    if (!versions.has(parent.filename)) versions.set(parent.filename, []);
    versions.get(parent.filename).push(session);
  }
  for (const children of versions.values()) children.sort(newest);
  const roots = named.filter(({ info }) => !parents.has(info.parentId));
  const newestVersion = (session) => versions.get(session.filename)?.[0] ?? session;
  const byDate = (a, b, field) => newest(newestVersion(a), newestVersion(b), field);
  roots.sort((a, b) => {
    const order = (row) => row.info.order ?? Infinity;
    if (sort === 'manual' && order(a) !== order(b)) return order(a) - order(b);
    if (sort === 'title') {
      const title = collator.compare(a.info.name, b.info.name);
      if (title) return title;
    }
    return byDate(a, b, sort === 'modified' ? 'modified' : 'created') || collator.compare(a.filename, b.filename);
  });
  return { roots, versions, auto, trash };
}

const dayNumber = (date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;
// PN2: the browser's language format (#103). "Today" and "Yesterday" take the place of the date in that
// language's own date-and-time pattern, so the joining word ("at", "um", "à") comes from the same locale.
export function sessionDate(iso, now = new Date(), locale = undefined) {
  const date = new Date(iso);
  const age = dayNumber(date) - dayNumber(now);
  const format = (options) => new Intl.DateTimeFormat(locale, options).format(date);
  if (age !== 0 && age !== -1) {
    return format({ weekday: 'long', day: '2-digit', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  }
  const day = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(age, 'day');
  const dayOnly = format({ dateStyle: 'long' });
  const shortTime = format({ timeStyle: 'short' });
  const both = format({ dateStyle: 'long', timeStyle: 'short' });
  // The time itself keeps the same digits as the full date above (e.g. 9:30, not 09:30).
  const time = format({ hour: 'numeric', minute: '2-digit' });
  const joiner = (start, end) => both.slice(start.length, both.length - end.length);
  if (both.startsWith(shortTime) && both.endsWith(dayOnly)) return time + joiner(shortTime, dayOnly) + day;
  const opening = day.charAt(0).toLocaleUpperCase(locale) + day.slice(1);
  if (both.startsWith(dayOnly) && both.endsWith(shortTime)) return opening + joiner(dayOnly, shortTime) + time;
  return opening + ' ' + time;
}

export function sessionSummary({ tabs, trees, windows }) {
  return `${tabs} ${tabs === 1 ? 'tab' : 'tabs'}, ${trees} ${trees === 1 ? 'Tree' : 'Trees'} in ${windows} ${windows === 1 ? 'window' : 'windows'}`;
}
