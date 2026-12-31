'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

// Mount the real controller with a minimal page and a controllable worker.
class Element {
  children = [];
  dataset = {};
  style = {};
  classList = {toggle() {}, add() {}};
  events = {};
  textContent = '';
  querySelector() { return this; }
  addEventListener(type, fn) { this.events[type] = fn; }
  setAttribute(key, value) { this[key] = value; }
  replaceChildren(...nodes) { this.children = nodes; this.textContent = ''; }
  append(...nodes) { this.children.push(...nodes); }
  get text() { return this.textContent + this.children.map(n => n.text ?? n).join(''); }
}
async function mount(url = 'https://example.org/') {
  const nodes = {}, logs = [];
  const get = id => nodes[id] ??= new Element();
  const data = {
    session: {inboxId:'home', folders: [{id:'home', parentId:null, name:'Inbox'}], closedTabs: [], activeTabs: [{folderId:'home', id:'t', title:'Private', url}]},
    notices: {evictedCount: 3, runtimeReset: true}
  };
  const runtime = {sendMessage(_, reply) { reply({ok:true, data}); }};
  const page = vm.createContext({
    chrome: {runtime, storage: {local: {get: async () => ({})}}},
    localStorage:{getItem:() => null}, performance, setTimeout, clearTimeout, location:{pathname:'/dashboard.html'},
    window: new Element(), matchMedia: () => new Element(),
    document: {getElementById:get, createElement:() => new Element(), addEventListener() {}},
    ArboraDebug: {log:(event, info) => logs.push({event, info})},
    AndroidSessionRuntime: {isYouTubePage: require('../manager-session-runtime.js').isYouTubePage, savedOpenEligibility:() => ({eligible:true})}
  });
  for (const file of ['arbora-ui.js','manager-tree-ui.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), page, {filename:file});
  }
  page.ArboraUI.row = ({cls}) => {
    const row = new Element();
    if (cls.startsWith('tab ')) nodes.tab = row;
    return row;
  };
  const tree = page.ArboraTree = page.ManagerTreeUI.mount();
  assert.ok(await tree.refresh(), JSON.stringify(logs));
  return {nodes, logs, tree, runtime, page};
}

test('warnings, tab status and history limits have separate destinations', async () => {
  const {nodes, logs} = await mount();
  assert.match(nodes.managerWarnings.text, /links to open tabs were damaged/);
  assert.doesNotMatch(nodes.managerWarnings.text, /not open|removed|Open all/);
  assert.match(nodes.openAllStatus.text, /1 saved tab is not open.*Open all/);
  assert.match(nodes.closedEvictions.text, /3/);
  assert.equal(logs.filter(l => l.event === 'closed-history-limit').length, 1);
  assert.doesNotMatch(JSON.stringify(logs), /Private|example.org/);
});

test('Stop and progress stay in Status, stopping creates no toast', async () => {
  const {nodes, runtime} = await mount();
  const box = nodes.openAllStatus;
  let finish;
  runtime.sendMessage = (_, reply) => { finish = reply; };
  const run = box.children[0].children[0].events.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(box.children[0].role, 'progressbar');
  assert.doesNotMatch(nodes.managerWarnings.text, /Stop|Opening/);
  box.children.at(-1).events.click();
  assert.match(box.text, /Stopping/);
  finish({ok:true, data:{result:{opened:false}}});
  await run;
  assert.match(box.text, /Stopped after opening 0 tabs/);
  assert.equal(nodes.managerStatus?.text || '', '');
});

test('temporary confirmations cannot replace errors, including when copying', async () => {
  const {tree, nodes, page} = await mount();
  await page.ArboraUI.copyUrl('https://example.org/');
  const box = nodes.managerStatus;
  assert.match(box.text, /Clipboard is not available/);
  page.navigator = {clipboard:{writeText:async () => {}}};
  await page.ArboraUI.copyUrl('https://example.org/');
  assert.match(box.text, /Clipboard is not available/);
  box.children[1].events.click();
  await page.ArboraUI.copyUrl('https://example.org/');
  assert.match(box.text, /URL copied/);
  tree.status('Storage full');
  assert.match(box.text, /Storage full/);
});

test('an unsuccessful open shows guidance and keeps technical details in diagnostics', async () => {
  const {nodes, runtime, logs, page} = await mount();
  runtime.sendMessage = (_, reply) => reply({ok:false, error:'TypeError: Cannot read properties of undefined'});
  await nodes.openAllStatus.children[0].children[0].events.click();
  assert.match(nodes.managerStatus.text, /Try again/);
  assert.doesNotMatch(nodes.managerStatus.text, /TypeError/);
  assert.match(JSON.stringify(logs), /TypeError/);
  assert.equal(page.ArboraUI.userMessage('Manager: Choose a folder.'), 'Choose a folder.');
});

test('successful Open all posts the outcome only in Status and debug logs', async () => {
  const {nodes, runtime, logs} = await mount();
  runtime.sendMessage = (_, reply) => reply({ok:true, data:{result:{opened:true, remaining:0}}});
  await nodes.openAllStatus.children[0].children[0].events.click();
  assert.match(nodes.openAllStatus.text, /Opened 1 tab/);
  assert.equal(nodes.managerStatus?.text || '', '');
  assert.ok(logs.some(l => l.event === 'open-all-end' && l.info.opened === 1));
});

test('Open for selected tabs opens only the selection, paced, in Tree order (#62)', async () => {
  const {nodes, runtime, logs} = await mount();
  nodes.tab.events.click({ctrlKey:true});
  assert.equal(nodes.managerOpenSelected.disabled, false);
  const sent = [];
  runtime.sendMessage = (request, reply) => {
    sent.push(request.command);
    reply({ok:true, data:{result:{opened:true, remaining:0}}});
  };
  await nodes.managerOpenSelected.events.click();
  assert.equal(sent.length, 1);
  assert.deepEqual({type: sent[0].type, tabIds: sent[0].tabIds, treeOrder: sent[0].treeOrder},
    {type:'OPEN_NEXT_NOT_OPEN', tabIds:['t'], treeOrder:true});
  assert.match(nodes.openAllStatus.text, /Opened 1 tab/);
  assert.ok(logs.some(l => l.event === 'open-selected-tapped' && l.info.notOpen === 1));
});

test('successful closes are silent and partial failures survive the next success', async () => {
  const {nodes, runtime, logs} = await mount();
  async function close(result) {
    nodes.tab.events.click({ctrlKey:true});
    runtime.sendMessage = (request, reply) => {
      assert.equal(request.command.type, 'CLOSE_TABS');
      reply({ok:true, data:{result}});
    };
    await nodes.managerCloseSelected.events.click();
  }
  await close({closed:1, failed:0});
  assert.equal(nodes.managerStatus?.text || '', '');
  assert.ok(logs.some(l => l.event === 'tree-command-complete' && l.info.closed === 1));
  await close({closed:0, failed:1});
  await close({closed:1, failed:0});
  assert.match(nodes.managerStatus.text, /1 could not be closed/);
});

test('a YouTube-only list disables Open all but keeps the individual Open button', async () => {
  const {nodes} = await mount('https://m.youtube.com/watch?v=test');
  const [line, details] = nodes.openAllStatus.children;
  assert.equal(line.children[0].disabled, true);
  assert.match(details.text, /avoid autoplay/);
  const open = details.children.at(-1).children[0].children[1];
  assert.equal(open.text, 'Open');
  assert.ok(!open.disabled);
});
