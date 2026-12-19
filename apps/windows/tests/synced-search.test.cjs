const test = require('node:test');
const assert = require('node:assert/strict');

// Minimal panel DOM. Exercise the real search controller and layout, including hidden ancestors.
class Element extends EventTarget {
  dataset = {};
  children = [];
  className = '';
  style = {setProperty() {}};
  classList = {
    add: (...names) => { this.className += ' ' + names.join(' '); },
    remove: () => {},
    toggle: () => {},
  };
  closest() { return null; }
  setAttribute(key, value) { this[key] = value; }
  hasAttribute(key) { return key in this; }
  getAttribute(key) { return this[key]; }
  append(...items) { this.children.push(...items); }
  prepend(...items) { this.children.unshift(...items); }
  replaceChildren(...items) { this.children = items; }
  *walk(visibleOnly = false) {
    if (visibleOnly && this.hidden) return;
    yield this;
    for (const child of this.children) if (child instanceof Element) yield* child.walk(visibleOnly);
  }
}

test('synced search reveals all ancestors and discards search-time toggles on clear', async () => {
  const create = () => new Element();
  global.window = create();
  global.document = Object.assign(create(), {createElement:create, createElementNS:create,
    createDocumentFragment:create, createTextNode:text => text});
  const saved = {section:false, 'device:pc':false, 'pc:window:1':false, 'pc:t':true, 'pc:f':false};
  const writes = [];
  let receive, changed, query;
  global.chrome = {
    extension:{},
    storage:{onChanged:{addListener(){}}, local:{
      get:async () => ({syncedExpansion:{...saved}}), set:async value => writes.push(value)
    }},
    runtime:{getURL:path => 'https://arbora.test' + path, sendMessage(){},
      connect:() => ({onMessage:{addListener(fn){receive=fn;}}, onDisconnect:{addListener(){}}, postMessage(){}})}
  };
  const {connectTrees} = await import('../src/panel/tree-controller.js');
  const {defaultSearchOptions} = await import('../src/shared/search.js');
  const target = create(), errors = [];
  const search = {query:() => query, onChange(fn){changed=fn;}, setSyncConnected(){}};
  const panel = connectTrees(target, create(), text => errors.push(text), search, null, create(), null,
    {id:1, incognito:false});
  const settle = () => new Promise(resolve => setImmediate(resolve));
  await settle();
  panel.setSyncAvailability(true);
  const windows = [{trees:[]}, {name:'Work', trees:[
    {kind:'tree', id:'t', name:'Sports', children:[
      {kind:'folder', id:'f', name:'Water', children:[
        {kind:'tab', id:'a', title:'Surf', url:'https://waves.example/'},
        {kind:'tab', id:'b', title:'Sailing', url:'https://boat.example/'}
      ]}
    ]}
  ]}];
  panel.setSyncDevices([{name:'Laptop', filename:'pc', updated:new Date().toISOString(), document:{trees:{windows}}}]);
  receive({state:{windows:[], closed:{groups:[]}, viewExpanded:{}}});
  await settle();
  const byClass = name => [...target.walk()].find(el => el.className.split(' ').includes(name));
  const visibleTabs = () => [...target.walk(true)].filter(el => el.className.includes('row-tab')).map(el=>el.dataset.itemId);
  const filter = async word => {
    query = word && {words:[word], options:defaultSearchOptions(), mode:'filter'};
    changed();
    await settle();
    assert.deepEqual(errors, []);
  };
  assert.deepEqual(errors, []);
  assert.equal(byClass('synced-header')['aria-expanded'], 'false');
  await filter('surf');
  assert.deepEqual(visibleTabs(), ['pc:a']);
  const folder = [...target.walk()].find(el => el['aria-label'] === 'Toggle Water');
  folder.dispatchEvent(new Event('click'));
  assert.deepEqual(visibleTabs(), []);
  folder.dispatchEvent(new Event('click'));
  byClass('synced-device-toggle').dispatchEvent(new Event('click'));
  assert.deepEqual(visibleTabs(), []);
  await filter('sail');
  assert.deepEqual(visibleTabs(), ['pc:b']);
  await filter('missing');
  assert.equal(byClass('synced-header'), undefined);
  query = {words:['surf'], options:defaultSearchOptions(), mode:'list'};
  changed();
  await settle();
  assert.deepEqual(visibleTabs(), ['pc:a']);
  query.options.synced = false;
  changed();
  await settle();
  assert.deepEqual(visibleTabs(), []);
  await filter(null);
  assert.equal(byClass('synced-header')['aria-expanded'], 'false');
  assert.equal(byClass('synced-device-toggle')['aria-expanded'], 'false');
  assert.equal([...target.walk()].find(el=>el.dataset.childrenOf==='pc:t').hidden, false);
  assert.equal([...target.walk()].find(el=>el.dataset.childrenOf==='pc:f').hidden, true);
  assert.ok(!writes.some(v=>'syncedExpansion' in v));
});
