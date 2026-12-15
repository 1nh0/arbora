"""Android Manager synthetic browser UI flow (issue #34; not Android native proof).

The page runs the REAL worker code - shared session-core bundle, session
model/runtime/store/service and manager-background.js - against an in-page
fake `chrome`, so every click goes UI -> worker message -> canonical store.
Native tabs are synthetic; tabs.remove runs only on a confirmed Close
(issue #45 D1) and tab movement/creation and tabGroups mutation are otherwise
trapped and must never be called.
"""
from pathlib import Path
import json
import os
import re
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[3]/'apps/android'
OUT = Path(os.environ.get('TAB_TREE_ARTIFACTS') or Path(__file__).resolve().parents[3]/'artifacts/screenshots')
WORKER = ['arbora-session-core.global.js', 'same-page.js', 'manager-session-model.js', 'manager-session-runtime.js',
          'manager-session-store.js', 'manager-session-service.js', 'manager-background.js']
KEY = 'arboraAndroidSessionV1'


def page_html(name, drop):
    html = (ROOT/name).read_text()
    # The signed-release-only script has its own fake-feed tests.
    html = html.replace('<script src="release-notices.js" defer></script>', '')
    for tag in [*drop, "manager-session-runtime.js"]:
        html = html.replace(f'<script src="{tag}"></script>', '')
    css = 'dashboard.css' if name == 'dashboard.html' else 'quick-popup.css'
    html = html.replace(f'<link rel="stylesheet" href="{css}">', '')
    styles = (ROOT/css).read_text()
    if name == 'dashboard.html':
        html = html.replace('<link rel="stylesheet" href="sync.css">', '')
        styles += '\n' + (ROOT/'sync.css').read_text()
    return html, styles


FAKE_CHROME = r'''(({senderPath, store, session, tabs}) => {
 const BASE = 'chrome-extension://manager-ui-test/';
 const listeners = {};
 const ev = name => (listeners[name] = listeners[name] || [], {addListener: fn => listeners[name].push(fn)});
 const fire = (name, ...args) => (listeners[name] || []).map(fn => fn(...args));
 const own = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
 window.__store = store; window.__sessionArea = session;
 window.__nativeMutations = []; window.__forbidden = []; window.__otherCommands = []; window.__fire = fire;
 window.__tabs = tabs || [
  {id: 17, groupId: 4, windowId: 1, index: 0, title: 'Alpha', url: 'https://a.example/'},
  {id: 18, groupId: 4, windowId: 1, index: 1, title: 'Beta', url: 'https://b.example/'},
  {id: 19, groupId: -1, windowId: 1, index: 2, title: 'Gamma', url: 'https://c.example/'}];
 let nextId = 100, popup = '';
 const forbidden = name => () => { __forbidden.push(name); throw Error('forbidden native mutation'); };
 window.chrome = {
  runtime: {id: 'manager-ui-test', lastError: null, getURL: path => BASE + path,
   onMessage: ev('runtime.onMessage'), onInstalled: ev('runtime.onInstalled'), onStartup: ev('runtime.onStartup'),
   sendMessage(msg, cb) {
    if (msg.channel === 'TabTreeManagerV1') {
     let replied = false;
     const respond = reply => { if (!replied) { replied = true; setTimeout(() => cb(own(reply))); } };
     fire('runtime.onMessage', own(msg), {id: 'manager-ui-test', url: BASE + senderPath}, respond);
     return;
    }
    __otherCommands.push(msg.action);
    setTimeout(() => cb({ok: false, error: 'mock rejects unknown channel'}));
   }},
  storage: {
   local: {async get(keys) { const out = {}; for (const k of typeof keys === 'string' ? [keys] : keys) out[k] = own(store[k]); return out; },
    async set(values) { Object.assign(store, own(values));
     fire('storage.onChanged', Object.fromEntries(Object.keys(values).map(k => [k, {newValue: own(values[k])}])), 'local'); }},
   session: {async get(k) { return {[k]: session[k]}; }, async set(values) { Object.assign(session, values); }},
   onChanged: ev('storage.onChanged')},
  action: {onClicked: ev('action.onClicked'), async setPopup({popup: p}) { popup = p; }, async getPopup() { return popup; }},
  windows: {async update() {}},
  tabs: {onCreated: ev('tabs.onCreated'), onUpdated: ev('tabs.onUpdated'), onRemoved: ev('tabs.onRemoved'), onReplaced: ev('tabs.onReplaced'),
   async query(q) { return q.url ? [] : own(__tabs); },
   async get(id) { const t = __tabs.find(x => x.id === id); if (!t) throw Error('No tab with id: ' + id); return own(t); },
   async update(id, values) { __nativeMutations.push(['update', id, values]); return {id}; },
   async reload(id) { __nativeMutations.push(['reload', id]); const t = __tabs.find(x => x.id === id); if (t) t.discarded = false; },
   async create(values) {
    __nativeMutations.push(['create', values]);
    const tab = {id: nextId++, groupId: -1, windowId: 1, index: __tabs.length, title: '', ...values};
    __tabs.push(tab); fire('tabs.onCreated', own(tab)); return own(tab);
   },
   // Confirmed Close only: the service may remove exactly the one linked tab.
   async remove(...ids) { for (const id of [].concat(...ids)) { __nativeMutations.push(['remove', id]); __tabs = __tabs.filter(t => t.id !== id); } },
   move: forbidden('tabs.move'), group: forbidden('tabs.group'), ungroup: forbidden('tabs.ungroup')},
  tabGroups: {async query() { return [{id: 4, windowId: 1, title: 'Native stack'}]; },
   update: forbidden('tabGroups.update'), move: forbidden('tabGroups.move')}
 };
 window.confirm = () => true; // used only by the Full Dashboard legacy export
})'''


def open_page(browser, name, drop, ui, sender, store, session, tabs=None):
    page = browser.new_page(viewport={'width': 360, 'height': 780})
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.route('http://localhost/**', lambda route: route.fulfill(status=200, content_type='text/html', body='<html></html>'))
    page.goto('http://localhost/android-manager-ui')
    html, css = page_html(name, drop)
    page.set_content(html)
    page.add_style_tag(content=css)
    page.evaluate(FAKE_CHROME, {'senderPath': sender, 'store': store, 'session': session, 'tabs': tabs})
    for file in WORKER + ui:
        page.add_script_tag(content=(ROOT/file).read_text())
    return page, errors


def check_settings_typography(browser):
    # Extension documents get a browser-injected body font (typically 75%).
    # A regular web-page smoke test misses the difference between that inherited
    # Tree size and a Settings size taken directly from the root preference.
    html, css = page_html('dashboard.html', [])
    html = re.sub(r'<script\b[^>]*>.*?</script>', '', html, flags=re.S)
    sizes = [11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 22, 24]
    for width in [360, 1024]:
        probe = browser.new_page(viewport={'width': width, 'height': 780},
                                 is_mobile=width == 360, has_touch=width == 360)
        probe.route('**/*', lambda route: route.abort())
        probe.set_content(html)
        injected = probe.add_style_tag(content='body { font-size: 75%; }')
        probe.add_style_tag(content=css)
        probe.evaluate('''() => {
          document.querySelector('#managerTree').innerHTML =
            '<div class="tree-row"><button class="node-text manager-tab-button">Example tab</button></div>';
          document.querySelector('#settingsPanel').classList.remove('hidden');
        }''')
        for body_percent in [75, 100]:
            injected.evaluate('(el, percent) => el.textContent = `body { font-size: ${percent}%; }`', body_percent)
            for size in sizes:
                probe.evaluate('(size) => document.documentElement.style.setProperty("--tree-font-size", size + "px")', size)
                fonts = probe.evaluate('''() => {
                  const font = el => parseFloat(getComputedStyle(el).fontSize);
                  const panel = document.querySelector('#settingsPanel');
                  const ordinary = 'p,label,legend,small,li,pre,.muted,.notice,button,input,select,textarea';
                  return {
                    tree: font(document.querySelector('#managerTree .node-text')),
                    panel: font(panel),
                    regular: [...panel.querySelectorAll(ordinary)].map(el => ({tag:el.tagName, id:el.id, size:font(el)})),
                    h2: font(panel.querySelector('.setting-card h2')),
                    h3: font(panel.querySelector('.setting-card h3')),
                    syncedParagraph: font(document.querySelector('#syncedTabs p')),
                    nativeParagraph: font(document.querySelector('#managerNativeCopy p')),
                    touchHeight: parseFloat(getComputedStyle(document.querySelector('#syncChoose')).minHeight)
                  };
                }''')
                expected = size * body_percent / 100
                assert abs(fonts['tree'] - expected) < .05, (width, body_percent, size, fonts)
                assert abs(fonts['panel'] - fonts['tree']) < .05, (width, body_percent, size, fonts)
                for item in fonts['regular']:
                    assert abs(item['size'] - fonts['tree']) < .05, (width, body_percent, size, item, fonts['tree'])
                assert abs(fonts['h2'] / fonts['tree'] - 1.15 / .9) < .005, fonts
                assert abs(fonts['h3'] / fonts['tree'] - 1.05 / .9) < .005, fonts
                assert abs(fonts['syncedParagraph'] - size * .9) < .05, fonts
                assert abs(fonts['nativeParagraph'] - size * .9) < .05, fonts
                assert fonts['touchHeight'] == 44, fonts
        probe.close()
    print('PASS: Settings typography matches Tree labels at all 12 text sizes, with 75% and 100% body fonts, at mobile and desktop widths')


def saved(page):
    return page.evaluate(f'__store["{KEY}"]')


def menu(page, label, item):
    page.get_by_label(label, exact=True).click()
    page.locator('#contextMenu').get_by_role('menuitem', name=item, exact=True).click()


def expand_row(page, title):
    row = page.locator('.tree-row').filter(has=page.locator('.node-text .line', has_text=re.compile('^'+re.escape(title)+'$'))).first
    expect(row).to_be_visible()
    if row.get_attribute('aria-expanded') == 'false':
        row.locator('.twist').click()


def dialog(page, value=None, accept=True):
    if value is not None:
        page.locator('#managerDialogName').fill(value)
    page.locator('#managerDialogConfirm' if accept else '#managerDialogCancel').click()


def check_tree_name_font(browser):
    drop = ['arbora-session-core.global.js', 'dashboard.js', 'manager-tree-ui.js', 'manager-ui.js',
            'sync-crypto.js', 'sync-files.js', 'sync-document.js', 'sync-location.js', 'sync-store.js', 'sync-ui.js', 'debug-log.js', 'tab-journal.js', 'same-page.js']
    page, errors = open_page(browser, 'dashboard.html', drop,
                            ['dashboard.js', 'manager-tree-ui.js', 'manager-ui.js'], 'dashboard.html', {}, {})
    page.wait_for_function("document.querySelector('#managerCoverage').textContent.includes('3 tabs in the Tree')")
    expand_row(page, 'My Trees'); expand_row(page, 'Dynamic')
    menu(page, 'Create', 'New Tree'); dialog(page, 'Font Tree')
    page.wait_for_function(f'__store["{KEY}"].session.folders.length===2')
    expand_row(page, 'Font Tree')
    menu(page, 'Actions for Font Tree', 'New Subfolder'); dialog(page, 'Plain Folder')
    page.wait_for_function(f'__store["{KEY}"].session.folders.length===3')
    tree = page.locator('.manager-folder[data-folder-type=tree] > .manager-folder-head > .node-text').first
    folder = page.locator('.manager-folder[data-folder-type=folder] > .manager-folder-head > .node-text').first
    tab = page.locator('.manager-tab-row .node-text').first
    original = [folder.evaluate('(e)=>getComputedStyle(e).fontWeight'), tab.evaluate('(e)=>getComputedStyle(e).fontWeight')]
    def choose(label):
        menu(page, 'Actions for Font Tree', 'Tree name font ›')
        radios = page.locator('#contextMenu').get_by_role('menuitemradio')
        assert radios.count() == 3
        assert page.locator('#contextMenu [aria-checked=true]').count() == 1
        radios.filter(has_text=label).click()
    choose('Bold')
    page.wait_for_function(f'__store["{KEY}"].session.folders.find(f=>f.name==="Font Tree").nameFontWeight==="bold"')
    expect(tree).to_have_css('font-weight', '700')
    page.evaluate("ArboraSettingsTab('appearance')")
    page.locator('#treeNameBoldDefault').check()
    page.wait_for_function(f'__store["{KEY}"].session.treeNameBoldDefault===true')
    page.locator('#settingsPanel button[data-view=tree]').click()
    choose('Normal')
    page.wait_for_function(f'__store["{KEY}"].session.folders.find(f=>f.name==="Font Tree").nameFontWeight==="normal"')
    expect(tree).to_have_css('font-weight', '400')
    choose('Use default')
    page.wait_for_function(f'__store["{KEY}"].session.folders.find(f=>f.name==="Font Tree").nameFontWeight==="default"')
    expect(tree).to_have_css('font-weight', '700')
    page.evaluate("ArboraSettingsTab('appearance')")
    page.locator('#treeNameBoldDefault').uncheck()
    page.wait_for_function(f'__store["{KEY}"].session.treeNameBoldDefault===false')
    page.locator('#settingsPanel button[data-view=tree]').click()
    expect(tree).to_have_css('font-weight', '400')
    assert [folder.evaluate('(e)=>getComputedStyle(e).fontWeight'), tab.evaluate('(e)=>getComputedStyle(e).fontWeight')] == original
    # The same durable session is read by a newly opened Quick Manager.
    store = page.evaluate('__store')
    quick, quick_errors = open_page(browser, 'quick-popup.html', ['manager-tree-ui.js', 'quick-popup.js', 'debug-log.js'],
                                   ['manager-tree-ui.js', 'quick-popup.js'], 'quick-popup.html', store, page.evaluate('__sessionArea'), page.evaluate('__tabs'))
    expand_row(quick, 'My Trees')
    quick.wait_for_function('document.querySelector(".manager-folder[data-folder-type=tree] .node-text")')
    assert quick.locator('.manager-folder[data-folder-type=tree] > .manager-folder-head > .node-text').first.evaluate('(e)=>getComputedStyle(e).fontWeight') == '400'
    assert not errors, errors
    assert not quick_errors, quick_errors
    page.close(); quick.close()
    print('PASS: #311 Tree font submenu, session default, overrides, unchanged folder/tab weights and Quick Manager persistence')


with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.environ.get('TAB_TREE_CHROMIUM') or
                                ('/usr/bin/chromium' if Path('/usr/bin/chromium').exists() else None),
                                headless=True, args=['--no-sandbox'])
    # Data this extension does not own (for example left by an earlier build) must stay untouched.
    foreign = {'ttAndroidAcceptedV1': {'secret': 'protected'}, 'ttAndroidAcceptedHistoryV1': [{'s': 1}],
               'ttAndroidManagerV1': {'schemaVersion': 1, 'folders': [], 'bindings': [], 'revision': 2}}
    # The sync page scripts (sync-*.js) are covered by the sync unit tests; this harness doesn't load them.
    page, errors = open_page(browser, 'dashboard.html', ['arbora-session-core.global.js', 'dashboard.js', 'manager-tree-ui.js', 'manager-ui.js',
                             'sync-crypto.js', 'sync-files.js', 'sync-document.js', 'sync-location.js', 'sync-store.js', 'sync-ui.js', 'debug-log.js', 'tab-journal.js', 'same-page.js'],
                             ['dashboard.js', 'manager-tree-ui.js', 'manager-ui.js'], 'dashboard.html', foreign, {})
    page.wait_for_function("document.querySelector('#managerCoverage').textContent.includes('3 tabs in the Tree')")
    expect(page.locator('[data-section=mine]')).to_have_attribute('aria-expanded','false')
    expand_row(page,'My Trees')
    inbox = page.locator('.manager-folder[data-folder-type=inbox]')
    expect(inbox.locator('> .manager-folder-head')).to_have_attribute('aria-expanded','false')
    expand_row(page,'Dynamic')
    assert inbox.locator('.manager-tab-row[data-link=linked]').count() == 3, 'fresh Tree adopts the creation-scope tabs into the Inbox'
    assert page.evaluate('__otherCommands.length') == 0, 'the dashboard only talks to the Manager worker'
    # Synthetic touch dispatch exercises the long-press handler, not physical touch.
    inbox.locator('.manager-tab-button').first.dispatch_event('pointerdown', {'pointerType': 'touch'})
    page.wait_for_function("document.querySelector('#managerSelectedCount').textContent==='1 tab selected'")
    page.locator('#managerCancelSelection').click()

    page.get_by_role('button', name='Create', exact=True).click()
    creation_menu = page.locator('#contextMenu').get_by_role('menuitem')
    expect(creation_menu).to_have_text(['New Tab', 'New Folder', 'New Tree'])
    page.locator('#contextMenu').get_by_role('menuitem', name='New Tree', exact=True).click(); dialog(page, 'Work')
    page.wait_for_function(f'__store["{KEY}"].session.folders.length===2')
    expand_row(page,'Work')
    menu(page, 'Create', 'New Folder')
    work_id = next(f['id'] for f in saved(page)['session']['folders'] if f['name'] == 'Work')
    page.locator('#managerDialogParent').select_option(work_id)
    dialog(page)
    dialog(page, 'Security')
    page.wait_for_function(f'__store["{KEY}"].session.folders.length===3')
    expand_row(page,'Security')
    s = saved(page)
    work = next(f for f in s['session']['folders'] if f['name'] == 'Work')
    security = next(f for f in s['session']['folders'] if f['name'] == 'Security')
    assert work['type'] == 'tree' and security['parentId'] == work['id']

    # #334: Both folder preferences off; a failed input must keep the picker open.
    page.evaluate("chrome.storage.local.set({arboraFolderFavicons:false,arboraCustomFolderIcons:false})")
    menu(page,'Actions for Work','Change Icon…')
    picker = page.get_by_role('dialog', name='Change icon for Work')
    picker.get_by_label('Tree icon emoji').fill('two emoji 🌲⭐')
    picker.get_by_role('button',name='Use emoji',exact=True).click()
    expect(picker.get_by_role('status')).to_contain_text('single emoji')
    expect(picker).to_be_visible()
    picker.get_by_role('button',name='Use Tree emoji',exact=True).click()
    expect(picker).not_to_be_visible()
    work_row = page.locator('.manager-folder[data-folder-type=tree] > .manager-folder-head').filter(has_text='Work')
    expect(work_row.locator('.node-icon')).to_have_text('🌲')
    page.locator('#managerReload').click()
    expect(work_row.locator('.node-icon')).to_have_text('🌲')
    menu(page,'Actions for Work','Change Icon…')
    picker.get_by_label('Tree icon emoji').fill('❤️')
    picker.get_by_role('button',name='Use emoji',exact=True).click()
    expect(picker).not_to_be_visible()
    expect(work_row.locator('.node-icon')).to_have_text('❤️')
    menu(page,'Actions for Work','Change Icon…')
    picker.get_by_role('button',name='Default Tree icon',exact=True).click()
    expect(picker).not_to_be_visible()
    expect(work_row.locator('.node-icon')).to_have_text('📁')

    page.locator('#managerSelect').click()
    inbox.locator('.manager-tab-button').nth(0).click(); inbox.locator('.manager-tab-button').nth(1).click()
    assert page.locator('#managerSelectedCount').inner_text() == '2 tabs selected'
    page.locator('#managerTargetFolder').select_option(security['id'])
    page.locator('#managerMoveSelected').click()
    page.wait_for_function(f'__store["{KEY}"].session.activeTabs.filter(t=>t.folderId==="{security["id"]}").length===2')
    page.wait_for_function("document.querySelector('#managerStatus').textContent.includes('Revision')")
    # Every message above the tree has × (0.8.5): it hides the status message until the next one.
    page.locator('#managerStatus button.close').click()
    expect(page.locator('#managerStatus')).to_be_hidden()

    page.evaluate("ArboraSettingsTab('behavior')")
    threshold = page.locator('#tabConfirmationThreshold')
    expect(threshold).to_have_value('8')
    threshold.fill('1')
    threshold.press('Tab')
    page.wait_for_function("__store.arboraAndroidTabConfirmation?.threshold === 1")
    page.evaluate("ArboraDashboardShow('tree')")
    # Confirmed Close (issue #45 D1): after confirmation the linked native tab
    # is closed and the record moves to Closed Tabs with its UUID and path.
    menu(page, 'Actions for tab Gamma', 'Close…'); dialog(page, accept=False)
    assert len(saved(page)['session']['closedTabs']) == 0
    assert page.evaluate('__nativeMutations.length') == 0, 'a cancelled Close touches no browser tab'
    menu(page, 'Actions for tab Gamma', 'Close…'); dialog(page)
    page.wait_for_function("__nativeMutations.some(m=>m[0]==='remove'&&m[1]===19)")
    page.wait_for_function(f'__store["{KEY}"].session.closedTabs.length===1')
    assert page.evaluate("__tabs.some(t=>t.id===19)") is False, 'exactly the linked native tab was closed'
    page.locator('#managerClosedTabs [data-section=closed] .node-text').click()
    assert page.locator('#managerClosedTabs [data-section=closed] .pill').inner_text() == '1'
    page.locator('#managerClosedTabs .closed-branch > .tree-row .twist').first.click()
    # Reopen now opens directly with a single confirmation. Cancel leaves the closed entry intact.
    closed_uuid = saved(page)['session']['closedTabs'][0]['id']
    page.evaluate("chrome.storage.local.set({arboraAndroidNewTabOpensV1:'active'})")
    page.evaluate('__nativeMutations = []')
    page.get_by_label('Reopen Gamma in the Tree', exact=True).click(); dialog(page, accept=False)
    assert len(saved(page)['session']['closedTabs']) == 1
    assert page.evaluate('__nativeMutations.length') == 0
    page.get_by_label('Reopen Gamma in the Tree', exact=True).click(); dialog(page)
    page.wait_for_function(f'__store["{KEY}"].session.closedTabs.length===0')
    # A late/duplicate removal signal for the already closed native tab is an ignored echo.
    page.evaluate("__fire('tabs.onRemoved',19,{windowId:1,isWindowClosing:false})")
    page.wait_for_timeout(200)
    assert len(saved(page)['session']['closedTabs']) == 0
    page.wait_for_function("__nativeMutations.length===2")
    assert any(t['id']==closed_uuid for t in saved(page)['session']['activeTabs'])
    mutations = page.evaluate('__nativeMutations')
    assert mutations[0] == ['create', {'url': 'https://c.example/', 'active': True}]
    opened_id = page.evaluate("__tabs.find(t=>t.url==='https://c.example/').id")
    assert mutations[1] == ['update', opened_id, {'active': True}], 'explicit activation targets the created tab'
    assert page.evaluate("__tabs.filter(t=>t.url==='https://c.example/').length") == 1
    page.wait_for_function("document.querySelectorAll('.manager-tab-row[data-link=linked]').length===3")
    assert len(saved(page)['session']['activeTabs']) == 3, 'the opened tab is linked, not adopted as a duplicate'
    assert any(t['title'] == 'Gamma' for t in saved(page)['session']['activeTabs']), 'a loading tab keeps the saved title'
    page.evaluate("ArboraSettingsTab('behavior')")
    page.locator('#confirmTabActions').uncheck()
    page.wait_for_function("__store.arboraAndroidTabConfirmation?.enabled === false")
    page.evaluate("ArboraSettingsTab('status'); ArboraDashboardShow('tree')")
    page.evaluate("chrome.storage.local.set({arboraAndroidNewTabOpensV1:'background'})")

    # With confirmation disabled, a deliberate row click on a linked entry requests focus exactly once.
    page.locator('.manager-tab-row[data-link=linked] .manager-tab-button').first.click()
    page.wait_for_function("__nativeMutations.length===3")
    assert page.evaluate('__nativeMutations[2][0]') == 'update'

    # Full Dashboard folder operations through in-page forms.
    menu(page, 'Actions for Security', 'Move folder')
    page.locator('#managerDialogParent').select_option(saved(page)['session']['inboxId'])
    dialog(page)
    page.wait_for_function(f'__store["{KEY}"].session.folders.find(f=>f.name==="Security").parentId===__store["{KEY}"].session.inboxId')
    menu(page, 'Actions for Work', 'Delete empty Tree'); dialog(page)
    page.wait_for_function(f'__store["{KEY}"].session.folders.length===2')

    # Browser restart: exact URLs recover saved records. A tab matching nothing saved
    # waits through the settle time, then joins Inbox (tabs always live in a Tree).
    before_restart = saved(page)['session']['activeTabs']
    page.evaluate("""() => {
      __sessionArea.arboraAndroidSessionScopeV1='restarted-browser-scope';
      __tabs=__tabs.map(t=>({...t,id:t.id+100}));
      __tabs.push({id:1000,windowId:1,index:3,groupId:-1,title:'New after restart',url:'https://new.example/'});
    }""")
    page.locator('#managerReload').click()
    expect(page.locator('#managerCounts')).to_contain_text('1 being added')
    expect(page.locator('.manager-tab-row[data-link=linked]')).to_have_count(3)
    assert saved(page)['session']['activeTabs'] == before_restart, 'inside the settle time nothing is adopted'
    assert page.locator('#managerOnDevice').count() == 0, 'there is no On This Device list'
    # Once the restart has settled, the unmatched tab joins Inbox: tabs always live in a Tree.
    page.evaluate("(()=>{const D=Date;globalThis.Date=class extends D{constructor(...a){if(a.length)super(...a);else super(D.now()+60000);}static now(){return D.now()+60000;}};})()")
    page.locator('#managerReload').click()
    page.wait_for_function(f'__store["{KEY}"].session.activeTabs.length===4')
    expect(page.locator('.manager-tab-row[data-link=linked]')).to_have_count(4)
    expect(page.locator('#managerOnDevice')).to_have_count(0)
    assert saved(page)['session']['activeTabs'][:3] == before_restart
    added = saved(page)['session']['activeTabs'][-1]
    assert added['url'] == 'https://new.example/' and added['folderId'] == saved(page)['session']['inboxId']
    assert page.locator('#managerUnlinked').count() == 0
    OUT.mkdir(parents=True, exist_ok=True)
    page.screenshot(path=str(OUT/'manager-session-ui.png'), full_page=True)

    # Settings and read-only stacks.
    page.locator('button[data-view=settings]').click()
    # Settings opens on Status, the first tab, which holds the coverage line.
    assert page.locator('button[data-settings-tab]').first.inner_text() == 'Status'
    expect(page.locator('#managerCoverage')).to_be_visible()
    page.locator('button[data-settings-tab=appearance]').click()
    page.locator('input[value=popup][name=dashboardOpeningMode]').check()
    page.wait_for_function('__store.arboraAndroidSettingsV1?.launchMode==="popup"')

    # Settings are tabs (Appearance · Sync · Storage & backup · Diagnostics); one card shows at a time.
    expect(page.locator('#syncSetup')).to_be_hidden()
    page.locator('button[data-settings-tab=sync]').click()
    expect(page.locator('#syncSetup')).to_be_visible()
    expect(page.locator('#arboraSessionFiles')).to_be_hidden()
    page.locator('button[data-settings-tab=storage]').click()
    # PR #39 session files with real files: export download, invalid import refused, import with rollback.
    page.get_by_role('button', name='Manage session files').click()
    with page.expect_download() as download:
        page.get_by_role('button', name='Export active session').click()
    assert download.value.suggested_filename.startswith('arbora-session-')
    exported = Path(download.value.path()).read_text()
    assert json.loads(exported)['activeTabs'] == saved(page)['session']['activeTabs']
    before_import = saved(page)
    chooser = page.locator('#arboraFilesActions input[type=file]')
    chooser.set_input_files({'name': 'broken.json', 'mimeType': 'application/json', 'buffer': b'{"kind":"arbora.session"}'})
    expect(page.locator('#arboraFilesStatus')).to_contain_text('valid Arbora v1 session')
    assert saved(page) == before_import, 'an invalid file changes nothing'
    page.evaluate("new Promise(r=>chrome.runtime.sendMessage({channel:'TabTreeManagerV1',action:'COMMAND',command:{type:'CREATE_FOLDER',name:'Diverged',parentId:null}},r))")
    page.wait_for_function(f'__store["{KEY}"].session.folders.some(f=>f.name==="Diverged")')
    chooser.set_input_files({'name': 'export.json', 'mimeType': 'application/json', 'buffer': exported.encode()})
    expect(page.locator('#arboraFilesActions')).to_contain_text('Replace the active Tree with')
    page.get_by_role('button', name='Replace active Tree').click()
    expect(page.locator('#arboraFilesStatus')).to_have_text('Session loaded.')
    after_import = saved(page)
    assert after_import['session']['folders'] == json.loads(exported)['folders'], 'the imported file replaced the diverged Tree'
    assert after_import['session']['activeTabs'] == json.loads(exported)['activeTabs'], 'logical IDs preserved'
    assert 'rollback' in after_import
    assert after_import['runtime']['bindings'] == before_import['runtime']['bindings'], 'same IDs and URLs keep verified local bindings'
    expect(page.get_by_role('button', name='Restore previous Tree')).to_be_visible()
    assert page.evaluate('__nativeMutations.length') == 3 and page.evaluate('__forbidden') == [], 'import opened no tab'
    page.get_by_role('button', name='Reset Tree and rescan').click()
    expect(page.locator('#arboraFilesActions')).to_contain_text('4 can be included in the rebuilt Tree.')
    page.get_by_role('button', name='Confirm reset and rescan').click()
    expect(page.locator('#arboraFilesStatus')).to_contain_text('Rebuilt 4 saved entries from 4 observed browser tabs.')
    assert saved(page)['session']['folders'] == after_import['session']['folders']
    assert saved(page)['session']['activeTabs'] == after_import['session']['activeTabs']
    assert saved(page)['session']['closedTabs'] == after_import['session']['closedTabs'], 'reset keeps Closed Tabs (issue #45 D2)'
    assert page.evaluate('__nativeMutations.length') == 3
    page.locator('#managerTools').click(); page.locator('#contextMenu').get_by_role('menuitem', name='Native stacks').click()
    assert page.locator('#managerNativeCopyList').get_by_text('Native stack').count() >= 1
    assert page.locator('#managerNativeCopyList button').count() == 0, 'native stacks are read-only'
    final = page.evaluate('JSON.parse(JSON.stringify(__store))')
    assert page.evaluate('__forbidden') == []
    for key in ('ttAndroidAcceptedV1', 'ttAndroidAcceptedHistoryV1', 'ttAndroidManagerV1'):
        assert final[key] == foreign[key], f'{key} untouched'
    assert not errors, errors

    # Quick Popup over the same persisted Tree: same revision, same folders.
    quick, quick_errors = open_page(browser, 'quick-popup.html', ['manager-tree-ui.js', 'quick-popup.js', 'debug-log.js'],
                                    ['manager-tree-ui.js', 'quick-popup.js'], 'quick-popup.html', final,
                                    {'arboraAndroidSessionScopeV1': 'restarted-browser-scope'}, page.evaluate('__tabs'))
    quick.wait_for_function("document.querySelector('#managerStatus').textContent.includes('4 tabs in the Tree')")
    assert quick.evaluate(f'__store["{KEY}"].session.revision') == final[KEY]['session']['revision'], 'opening the popup does not bump the revision'
    # AD4: the Inbox is shown as Dynamic; the saved session keeps the name Inbox.
    expand_row(quick,'My Trees'); expand_row(quick,'Dynamic')
    assert quick.locator('.manager-folder-name').all_inner_texts() == ['Dynamic', 'Security']
    assert quick.evaluate(f'__store["{KEY}"].session.folders.find(f => f.type === "inbox").name') == 'Inbox'
    menu(quick, 'Create', 'New Tree'); dialog(quick, 'From popup')
    quick.wait_for_function(f'__store["{KEY}"].session.folders.length===3')
    assert quick.evaluate('__forbidden') == [] and not quick_errors, quick_errors
    # Exercise the actual synced preview, restore dialog and on-demand row. Only the remote sync file is synthetic.
    page.add_script_tag(content=(ROOT/'sync-restore.js').read_text())
    page.evaluate("""() => {
      const png = 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAL0lEQVR4nO3OIQEAAAgDMMIRjnB0ghg3E/Ornr2kEhAQEBAQEBAQEBAQEBAQSAceyutcl27q+AMAAAAASUVORK5CYII=';
      const remote = {filename:'abcd.arbora', sourceId:'synthetic-install', name:'Synthetic laptop', platform:'windows',
        tabFavicons:{synthetic:png},
        updated:'2026-11-13T00:00:00Z', icons:{k:{mime:'image/svg+xml',data:'PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxNiAxNiI+PHJlY3Qgd2lkdGg9IjE2IiBoZWlnaHQ9IjE2IiBmaWxsPSIjMmE3Ii8+PC9zdmc+'}},
        windows:[{id:'w1',order:0,active:'a',trees:[{kind:'tree',id:'tree',iconId:'k',color:'#336699',
          name:'Remote tree',children:[{kind:'tab',id:'a',title:'First remote',url:'https://first.example/',faviconId:'synthetic'},
          {kind:'folder',id:'empty',name:'Empty remote folder',children:[]},
          {kind:'tab',id:'b',title:'Second remote',url:'https://second.example/'}]}]}]};
      const ordinary = chrome.runtime.sendMessage;
      chrome.runtime.sendMessage = (message, cb) => {
        if (message.channel !== 'ArboraSyncV1') return ordinary(message, cb);
        if (message.type === 'preview' && window.__portFailures > 0) {
          window.__portFailures--;
          chrome.runtime.lastError = {message:'The message port closed before a response was received.'};
          try { cb(undefined); } finally { chrome.runtime.lastError = null; }
          return;
        }
        if (message.type === 'apply' && window.__applyPortFailures > 0) {
          window.__applyPortFailures--;
          chrome.runtime.lastError = {message:'The message port closed before a response was received.'};
          try { cb(undefined); } finally { chrome.runtime.lastError = null; }
          return;
        }
        if (message.type === 'preview' && window.__previewFailure) {
          cb({ok:false,error:window.__previewFailure}); return;
        }
        (window.__syncActions ||= []).push(message.action);
        const result = message.action === 'RESTORE' ? ArboraAndroidRestore({...message,device:remote}) :
          {connected:true,unavailable:Boolean(window.__syncUnavailable),device:{deviceName:'Phone'},devices:[remote]};
        Promise.resolve(result).then(value=>cb({ok:true,value}),error=>cb({ok:false,error:error.message}));
      };
      window.__nativeMutations=[];
    }""")
    for name in ['debug-log.js', 'sync-files.js', 'sync-location.js', 'sync-store.js']:
        page.add_script_tag(content=(ROOT/name).read_text())
    page.add_script_tag(content=(ROOT/'sync-ui.js').read_text())
    page.evaluate("ArboraDashboardShow('sync')")
    expand_row(page,'Synthetic laptop')
    # The synced Tree shows its image icon (Sync YT4).
    expect(page.locator('#syncDevices img.tree-icon-img')).to_have_count(1)
    # ...and its colour on the name, as on Windows (Sync YT4).
    expect(page.locator('#syncDevices .line', has_text='Remote tree')).to_have_css('color', 'rgb(51, 102, 153)')
    expand_row(page,'Remote tree')
    first_icon = page.locator('#syncDevices .sync-tab-row', has_text='First remote').locator('img.site-favicon')
    expect(first_icon).to_have_attribute('src', re.compile(r'^data:image/png;base64,'))
    first_icon.evaluate('(image) => image.decode()')
    assert first_icon.evaluate('(image) => image.naturalWidth') == 32
    expect(page.locator('#syncDevices .sync-tab-row', has_text='Second remote').locator('.icon-fallback')).to_be_visible()
    page.get_by_role('button', name='Restore Remote tree to My Trees').click()
    expect(page.locator('#restoreMode')).to_have_value('add')
    page.get_by_role('dialog').get_by_role('button', name='Restore', exact=True).click()
    expect(page.locator('#restoreStatus')).to_have_text('Session restored to My Trees.')
    # Restore turned the SVG icon into a small PNG kept with the Tree.
    restored = page.evaluate(f'__store["{KEY}"].session')
    tree = next(f for f in restored['folders'] if f['name'] == 'Remote tree')
    assert tree['icon']['type'] == 'asset' and restored['assets'][0]['mime'] == 'image/png', tree
    assert page.evaluate('__nativeMutations') == [['create', {'url':'https://first.example/', 'active':True}]]
    page.locator('#syncPanel button[data-view=tree]').click()
    expect(page.locator('.manager-folder-name .line', has_text='Remote tree').first).to_have_css('color', 'rgb(51, 102, 153)')
    expand_row(page,'Remote tree')
    page.get_by_role('button', name='Second remote (Not open)', exact=True).click()
    # Synced placeholders retain their direct on-demand open (no extra focus call).
    page.wait_for_function("__nativeMutations.length===2")
    assert page.evaluate('__nativeMutations[1]') == ['create', {'url':'https://second.example/', 'active':True}]
    second_id = page.evaluate("__tabs.find(t=>t.url==='https://second.example/').id")
    saved_second_id = next(t['id'] for t in restored['activeTabs'] if t['url']=='https://second.example/')
    page.wait_for_function(f'__store["{KEY}"].runtime.bindings.some(([native,uuid])=>native==={second_id}&&uuid==={json.dumps(saved_second_id)})')
    assert page.evaluate("__tabs.filter(t=>t.url==='https://second.example/').length") == 1
    assert page.evaluate('__nativeMutations.length') == 2
    assert not errors, errors
    page.evaluate("chrome.storage.local.set({arboraAndroidTabConfirmation:{enabled:true,threshold:1}})")
    page.evaluate("ArboraDashboardShow('sync')")
    page.get_by_role('button', name='Restore Remote tree to My Trees').click()
    page.locator('#restoreMode').select_option('replace')
    # A worker that drops the message twice: the real browser reason is shown, not only the generic text.
    page.evaluate("window.__portFailures = 2")
    page.locator('#restoreApply').click()
    expect(page.locator('#restoreFeedback')).to_contain_text('message port closed before a response')
    # The debug log keeps the dropped replies and the retry, with no URLs or titles.
    page.wait_for_function("(__store['arboraAndroidDebugLogV1:page']||[]).filter(e => e.ev==='sync-no-reply').length >= 2")
    log = page.evaluate("JSON.stringify(__store['arboraAndroidDebugLogV1:page'])")
    assert 'sync-retry-after-wake' in log and 'example' not in log, log
    # Dropped once: the woken worker answers the retry.
    page.evaluate("window.__portFailures = 1")
    page.locator('#restoreApply').click()
    expect(page.locator('#restoreFeedback')).to_contain_text('restore 2 saved tabs on demand')
    page.locator('#restoreCancel').click()
    page.get_by_role('button', name='Restore Remote tree to My Trees').click()
    page.locator('#restoreMode').select_option('replace')
    page.evaluate("window.__previewFailure = 'Inventory unavailable'")
    page.locator('#restoreApply').click()
    expect(page.locator('#restoreFeedback')).to_have_text('Inventory unavailable')
    page.evaluate('window.__previewFailure = null')
    page.locator('#restoreApply').click()
    expect(page.locator('#restoreFeedback')).to_contain_text('restore 2 saved tabs on demand')
    expect(page.locator('#restoreApply')).to_have_text(re.compile(r'^Replace [0-9]+ Tabs?$'))
    assert page.evaluate('__nativeMutations.length') == 2
    # A lost reply on apply is not retried: the restore may have run, so the dialog says to check
    # My Trees and asks for a fresh preview instead of resending the same token.
    page.evaluate("window.__applyPortFailures = 1")
    page.locator('#restoreApply').click()
    expect(page.locator('#restoreFeedback')).to_contain_text('may have finished. Check My Trees')
    assert page.evaluate('window.__applyPortFailures') == 0
    expect(page.locator('#restoreApply')).to_have_text('Replace')
    page.locator('#restoreApply').click()
    expect(page.locator('#restoreApply')).to_have_text(re.compile(r'^Replace [0-9]+ Tabs?$'))
    page.locator('#restoreApply').click()
    expect(page.locator('#syncRestoreDialog')).not_to_be_visible()
    assert len(saved(page)['session']['activeTabs']) == 2
    page.wait_for_function("(__store['arboraAndroidDebugLogV1:page']||[]).some(e => e.ev==='restore-finished')")
    log = page.evaluate("JSON.stringify(__store['arboraAndroidDebugLogV1:page'])")
    for step in ['restore-start', 'restore-planned', 'restore-old-tabs', 'restore-preview-ready', 'restore-saved', 'restore-close-done', 'restore-dialog-apply-ok']:
        assert step in log, step
    assert 'example' not in log and 'Remote tree' not in log, 'no URLs or titles in the debug log'
    assert not errors, errors
    # Lost folder access: Settings › Sync offers to choose the folder again, which reconnects without Disconnect.
    page.evaluate("""() => {
      window.__syncUnavailable = true; window.__asked = 0;
      ArboraSyncLocation.chooseDirectory = async () => { window.__asked++; window.__syncUnavailable = false; return {kind:'directory'}; };
      ArboraSettingsTab('sync');
    }""")
    page.locator('#syncRefresh').click()
    expect(page.locator('#syncReconnect')).to_be_visible()
    # AE: the main page says access was lost, with Fix and ×; × hides it until access is lost again.
    lost = page.locator('#syncLostNotice')
    expect(lost).not_to_have_class(re.compile(r'\bhidden\b'))
    page.evaluate("document.querySelector('#syncLostClose').click()")
    expect(lost).to_have_class(re.compile(r'\bhidden\b'))
    assert page.evaluate("localStorage.getItem('arboraAndroidSyncLostDismissedV1')") is not None
    log = page.evaluate("JSON.stringify(__store['arboraAndroidDebugLogV1:page'])")
    assert 'sync-lost-shown' in log and 'sync-lost-dismissed' in log, log
    # Refresh now is logged from the tap to the result.
    page.wait_for_function("(__store['arboraAndroidDebugLogV1:page']||[]).some(e => e.ev === 'sync-refresh-now-done')")
    log = page.evaluate("JSON.stringify(__store['arboraAndroidDebugLogV1:page'])")
    assert 'sync-refresh-now-tapped' in log and '"unreachable":true' in log, log
    page.evaluate('window.__syncActions = []')
    page.locator('#syncReconnect').click()
    expect(page.locator('#syncReconnect')).to_be_hidden()
    assert page.evaluate('__asked') == 1 and 'CONNECT' in page.evaluate('__syncActions'), page.evaluate('__syncActions')
    # Open all, paced: the restored image icon shows in My Trees, then saved tabs open one at a time in the background.
    page.evaluate("""() => {
      const create = chrome.tabs.create;
      window.__loaded = false;
      chrome.tabs.create = async values => { const tab = await create(values); const status = __loaded ? 'complete' : 'loading';
        __tabs.find(t => t.id === tab.id).status = status; return {...tab, status}; };
      __nativeMutations = [];
      ArboraDashboardShow('tree');
    }""")
    expect(page.locator('#managerTree img.tree-icon-img').first).to_be_visible()
    # AD2: × hides the "not open" message (kept hidden while the number stays the same); Settings › Status
    # still offers Open all, and starting it there shows the bar above My Trees.
    notice = page.locator('#managerWarnings [data-not-open]')
    expect(notice).to_be_visible()
    notice.get_by_role('button', name=re.compile('^Hide this message')).click()
    expect(page.locator('#managerWarnings [data-not-open]')).to_have_count(0)
    assert page.evaluate("localStorage.getItem('arboraAndroidNotOpenDismissedV1')") is not None
    page.evaluate("ArboraSettingsTab('status')")
    expect(page.locator('#openAllStatus')).to_contain_text('not open')
    page.locator('#openAllStatus').get_by_role('button', name='Open all saved tabs that are not open').click()
    dialog(page)
    page.evaluate("ArboraDashboardShow('tree')")
    # While a tab loads: one line with the bar, open/total, Stop and ×; the full text is in Settings › Status.
    bar = page.locator('.open-progress')
    expect(bar).to_be_visible()
    expect(bar.locator('.count')).to_have_text(re.compile(r'^1/\d+$'))
    assert bar.bounding_box()['height'] < 44, bar.bounding_box()
    expect(page.locator('#openAllStatus')).to_contain_text('each tab loads before the next opens')
    page.screenshot(path=str(OUT/'open-all-progress.png'))
    bar.get_by_role('button', name=re.compile('^Hide progress')).click()
    expect(bar).to_have_count(0)
    page.evaluate("() => { __loaded = true; for (const t of __tabs) t.status = 'complete'; }")
    expect(page.locator('#managerStatus')).to_contain_text('one at a time')
    expect(page.locator('#openAllStatus')).to_contain_text('one at a time')
    expect(page.locator('#managerStatus')).not_to_contain_text('eligible browser tabs')
    created = [m for m in page.evaluate('__nativeMutations') if m[0] == 'create']
    assert created and all(m[1]['active'] is False for m in created), created
    expect(page.get_by_role('button', name='Open all saved tabs that are not open')).to_have_count(0)
    assert not errors, errors

    page.evaluate("chrome.storage.local.set({arboraAndroidTabConfirmation:{enabled:true,threshold:8}})")
    # AD6: Duplicate Tabs appear when a tab has the same address and title as another; Close other
    # duplicates keeps the tapped one.
    first = page.evaluate(f'__store["{KEY}"].session.activeTabs.find(t => t.url && t.title)')
    page.evaluate("v => chrome.tabs.create({url: v.url, title: v.title, active: false})", first)
    expand_row(page,'Duplicate Tabs')
    dup = page.locator('#managerDuplicateTabs')
    expect(dup).to_be_visible()
    rows = dup.locator('.manager-tab-row')
    expect(rows).to_have_count(2)
    expect(rows.locator('.duplicate-path')).to_have_count(2)
    for row in rows.all():
        expect(row.locator('.node-text .line')).not_to_be_empty()
        expect(row.locator('.duplicate-path')).not_to_be_empty()
        assert row.locator('.duplicate-path').evaluate("(el) => getComputedStyle(el).overflowX") == 'auto'

    rows.first.locator('.manager-menu').click()
    page.locator('#contextMenu').get_by_role('menuitem', name='Close other duplicates', exact=True).click()
    expect(page.locator('#managerDuplicateTabs')).to_have_count(0)
    assert page.evaluate(f'__store["{KEY}"].session.activeTabs.filter(t => t.url === {json.dumps(first["url"])} && t.title === {json.dumps(first["title"])}).length') == 1

    # AD6: Hibernated Tabs list saved tabs whose browser tab is hibernated; Wake all reloads them.
    page.evaluate("() => { for (const t of __tabs.slice(0, 2)) t.discarded = true; }")
    page.locator('#managerReload').click()
    expand_row(page,'Hibernated Tabs')
    hib = page.locator('#managerHibernatedTabs')
    expect(hib).to_be_visible()
    expect(hib.locator('.manager-tab-row')).to_have_count(2)
    hib.locator('.tree-row.section .manager-menu').click()
    page.locator('#contextMenu').get_by_role('menuitem', name='Wake all', exact=True).click()
    expect(page.locator('#managerHibernatedTabs')).to_have_count(0)
    assert len([m for m in page.evaluate('__nativeMutations') if m[0] == 'reload']) == 2

    # AD3: select several tabs and close them from the selection bar.
    before = page.evaluate(f'__store["{KEY}"].session.activeTabs.length')
    page.locator('#managerSelect').click()
    tabs = page.locator('#managerMyTrees .manager-tab-row .node-text')
    tabs.nth(0).click(); tabs.nth(1).click()
    expect(page.locator('#managerSelectedCount')).to_have_text('2 tabs selected')
    expect(page.locator('#managerCloseSelected')).to_have_text('Close 2 tabs')
    page.locator('#managerCloseSelected').click()
    expect(page.locator('#managerStatus')).to_contain_text('Closed 2 tab(s)')
    log = page.evaluate("JSON.stringify(__store['arboraAndroidDebugLogV1:page'])")
    for step in ['close-selected-tapped', 'close-tabs-start', 'close-tabs-done', 'close-selected-result']:
        assert step in log, step
    assert page.evaluate(f'__store["{KEY}"].session.activeTabs.length') == before - 2
    # Closed Tabs show where each tab was (its saved folder path), not "unknown place".
    expect(page.locator('#managerClosedTabs')).not_to_contain_text('unknown place')
    # 0.9.3 (#325): New Tab on a folder's menu, then on a tab's menu, opens one browser tab each, in the background
    # by default; the first is saved at the end of the folder, the second directly under the tab.
    def new_tabs():
        return [m for m in page.evaluate('__nativeMutations') if m[0] == 'create']
    before = page.evaluate(f'__store["{KEY}"].session.activeTabs.length')
    creates = len(new_tabs())
    menu(page, 'Create', 'New Tab')
    page.wait_for_function(f'__store["{KEY}"].session.activeTabs.length === {before + 1}')
    page.get_by_label('Actions for Dynamic', exact=True).click()
    page.locator('#contextMenu').get_by_role('menuitem', name='New Tab', exact=True).click()
    page.wait_for_function(f'__store["{KEY}"].session.activeTabs.length === {before + 2}')
    page.get_by_label(re.compile('^Actions for tab ')).first.click()
    new_tab = page.locator('#contextMenu').get_by_role('menuitem', name='New Tab', exact=True)
    expect(new_tab).to_be_enabled()
    new_tab.click()
    page.wait_for_function(f'__store["{KEY}"].session.activeTabs.length === {before + 3}')
    created = new_tabs()
    assert len(created) == creates + 3 and all(m[1].get('active') is False for m in created[-3:]), created[-3:]
    expect(page.locator('#newTabOpens')).to_have_value('background')
    expect(page.locator('#newTabOpensNote')).to_have_text('Active switches you away from Arbora to the new page. Background keeps you in Arbora.')
    assert not errors, errors
    # AD7: the default text size is 16 px.
    assert page.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--tree-font-size').trim()") == '16px'
    page.screenshot(path=str(OUT/'android-0.8.5.png'), full_page=True)
    assert not errors, errors
    check_tree_name_font(browser)
    check_settings_typography(browser)
    browser.close()
print('PASS: Android Manager UI flow on the real worker code: Inbox, Trees, nested folders, confirmed Close closing the linked tab, closedTabs kept on reset, '
      'confirmed native open, restart adoption, shared Quick Popup, New Tab from folder and tab menus (background by default); no foreign-key writes or native tab/stack mutation beyond the confirmed Close and the user\'s New Tab')
