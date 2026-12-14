// Loaded only by the copied extension in the disposable Settings test profile.
import { liveState, treePanels } from './service-worker.js';
import { createFolder, createTab, createTree, createWindow } from '../shared/live-model.js';

// The seeded windows are synthetic, so the panel must not match them to this browser's windows.
treePanels.pauseBrowserSync();

function seed(draft) {
  const window = createWindow();
  const tree = createTree('Synthetic Tree appearance');
  const folder = createFolder('Synthetic Folder');
  tree.expanded = true;
  folder.expanded = true;
  const open = createTab({ title: 'Synthetic Open', url: 'about:blank#open', active: true });
  const unread = createTab({ title: 'Synthetic Unread', url: 'about:blank#unread' });
  window.active = open.id;
  folder.children.push(open, unread);
  tree.children.push(folder);
  window.trees.push(tree);
  function history(title, age) {
    const tab = createTab({ title, url: 'about:blank#history' });
    tab.closedAt = new Date(Date.now() - age * 86_400_000).toISOString();
    return tab;
  }
  draft.windows = [window];
  draft.closed = {
    expanded: true,
    groups: [
      { windowRef: window.id, expanded: true, items: [history('Synthetic Old', 4), history('Synthetic Recent', 0)] },
      { closedWindow: { closedAt: new Date().toISOString() }, expanded: true, items: [history('Synthetic Window', 0)] },
    ],
  };
}

const updates = new Map([
  ['fixture-seed', seed],
  ['fixture-add-tree', (draft) => { draft.windows[0].trees.push(createTree('Synthetic Newly added')); }],
]);
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  const update = updates.get(message?.type);
  if (!update) return;
  liveState.then((live) => live.update(update)).then(() => reply(true), () => reply(false));
  return true;
});
