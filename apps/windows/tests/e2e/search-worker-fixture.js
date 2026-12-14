// Loaded only by the copied extension in the disposable Search test profile.
import { liveState, treePanels } from './service-worker.js';
import { createFolder, createTab, createTree, createWindow } from '../shared/live-model.js';

// The seeded windows are synthetic, so the panel must not match them to this browser's windows.
treePanels.pauseBrowserSync();

// SE3 example: a Tree with 3 folders of 4 subfolders each. Folder 1 and its subfolders are expanded,
// everything else is collapsed.
function seed(draft) {
  const window = createWindow();
  const tree = createTree('Search Tree');
  // #331: a new window and Tree start collapsed; this example has them open.
  window.expanded = tree.expanded = true;
  for (let number = 1; number <= 3; number++) {
    const folder = createFolder('Folder ' + number);
    folder.expanded = number === 1;
    for (let sub = 1; sub <= 4; sub++) {
      const subfolder = createFolder(`Sub ${number}.${sub}`);
      subfolder.expanded = number === 1;
      subfolder.children.push(createTab({ title: `Filler ${number}.${sub}`, url: `about:blank#filler-${number}-${sub}` }));
      folder.children.push(subfolder);
    }
    tree.children.push(folder);
  }
  tree.children[0].children.push(createTab({ title: 'Alignment sample', url: 'about:blank#alignment' }));
  const target = createTab({ title: 'Target Client page', url: 'about:blank#target' });
  tree.children[2].children[3].children.push(target);
  const urlOnly = createTab({ title: 'Unrelated', url: 'about:blank#zebra' });
  tree.children.push(urlOnly);
  window.trees.push(tree);
  function history(title, url) {
    const tab = createTab({ title, url });
    tab.closedAt = new Date().toISOString();
    tab.path = ['Search Tree', 'Folder 2'];
    return tab;
  }
  draft.windows = [window];
  draft.closed = {
    expanded: false,
    // SE3 (#130): the Closed path is collapsed, so a match inside it must open it.
    groups: [{ windowRef: window.id, expanded: false, items: [history('Old client archive', 'about:blank#archive')],
      pathExpansion: { default: false, paths: {} } }],
  };
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.type !== 'fixture-seed') return;
  liveState.then((live) => live.update(seed)).then(() => reply(true), () => reply(false));
  return true;
});
