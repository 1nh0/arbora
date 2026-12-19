const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const vm = require('node:vm');

const read = file => readFileSync(join(__dirname, '..', file), 'utf8');

test('Synced tabs uses the Trees search layout before its header', () => {
  const html = read('dashboard.html');
  const bar = id => html.match(new RegExp('<div class="top">\\s*<label id="' + id + 'SearchBar".*?</label>'))[0];
  assert.equal(bar('synced').replaceAll('synced', 'manager').replace('Search manager tabs', 'Search tabs'), bar('manager'));
  assert.ok(html.indexOf(bar('synced')) < html.indexOf('id="syncedRefresh"'));
});

test('search opens only matching paths, preserves saved expansion and leaves local search alone', async () => {
  const nodes = new Map(), writes = [];
  const noop = () => {};
  function element() {
    return Object.assign(new EventTarget(), {
      dataset: {}, style: {setProperty: noop}, classList: {contains: () => false, toggle: noop, add: noop, remove: noop},
      children: [], append(row) { this.children.push(row); }, replaceChildren() { this.children = []; },
      querySelector(selector) { return this.children.find(r => '.' + r.cls === selector); }, focus: noop,
    });
  }
  function get(id) {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  }
  get('syncedSearchBar').parentElement = element();
  get('managerSearch').value = 'local';
  const windows = [{id:'one', trees:[]}, {id:'two', name:'Work', trees:[
    {kind:'tree', id:'t', name:'Sports', children:[
      {kind:'folder', id:'f', name:'Water', children:[
        {kind:'tab', id:'a', title:'World Surf League', url:'https://waves.example/'},
        {kind:'tab', id:'b', title:'Boat', customName:'Sailing', url:'https://boat.example/'}
      ]}
    ]}
  ]}];
  const view = {connected:true, device:{deviceName:'Phone'}, devices:[{name:'Laptop', filename:'pc', windows}]};
  const key = 'arboraAndroidSyncedExpandedV1';
  const local = {get: async () => ({[key]:['d:pc']}), set: async v => writes.push(v)};
  const runtime = {onMessage:{addListener:noop}, sendMessage:(_,reply) => reply({ok:true,value:view})};
  vm.runInNewContext(read('sync-ui.js'), {
    chrome:{storage:{local}, runtime}, document:{getElementById:get, createElement:element, addEventListener:noop},
    ArboraUI:{row:props=>({...props}), faviconUrl:noop, inline:noop}, window:{addEventListener:noop},
    Event, MutationObserver:class {observe(){}}, setInterval:noop, clearInterval:noop, setTimeout, clearTimeout
  });
  await new Promise(resolve => setImmediate(resolve));
  const rows = () => get('syncDevices').children;
  const query = value => {
    get('syncedSearch').value = value;
    get('syncedSearch').dispatchEvent(new Event('input'));
  };
  assert.equal(get('syncError').textContent, '');
  const before = rows().map(r=>r.open);
  assert.deepEqual(before, [true,false,false]);
  query(' sUrF ');
  assert.deepEqual(rows().map(r=>r.label || r.title), ['Laptop','Work','Sports','Water','World Surf League']);
  assert.ok(rows().slice(0,-1).every(r=>r.open));
  assert.equal(rows().at(-1).find, 'surf');
  rows()[0].onTap();
  query('waves');
  assert.equal(rows().at(-1).note, 'https://waves.example/');
  query('water');
  assert.equal(rows().filter(r=>r.cls==='tab').length, 2);
  query('sail');
  assert.equal(rows().at(-1).label, 'Sailing');
  query('missing');
  assert.equal(rows()[0].textContent, 'No matches');
  get('syncedClearSearch').dispatchEvent(new Event('click'));
  assert.deepEqual(rows().map(r=>r.open), before);
  assert.equal(get('managerSearch').value, 'local');
  assert.ok(!writes.some(v => key in v));
});
