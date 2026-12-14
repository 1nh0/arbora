export function updatedSince(timestamp, now = Date.now()) {
  const minutes = Math.max(0, Math.floor((now - Date.parse(timestamp)) / 60_000));
  if (minutes < 1) return 'updated just now';
  if (minutes < 60) return `updated ${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `updated ${hours} h ago`;
  return `updated ${Math.floor(hours / 24)} days ago`;
}

export function syncTimestamp(timestamp, today = new Date()) {
  if (timestamp == null) return '—';
  const date = new Date(timestamp);
  const day = date.toDateString() === today.toDateString() ? 'today' : date.toLocaleDateString();
  const time = date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return `${day} ${time}`;
}
