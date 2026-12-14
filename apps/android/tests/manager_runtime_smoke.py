"""Real disposable Chromium split UI. No Android/signing/protected-profile use.

Issue #34: the unpacked extension runs its real MV3 worker; the Tree is the
canonical session in arboraAndroidSessionV1, shared by Full Dashboard and Quick
Popup. Real tabs.onRemoved/onCreated events, a confirmed native open, a worker
stop and a browser restart are exercised against disposable synthetic tabs."""
import os,json,tempfile,pathlib,re
from playwright.sync_api import sync_playwright,expect
from manager_native_x11 import Native
ROOT=pathlib.Path(__file__).resolve().parents[3];EXT=ROOT/'apps/android'
OUT=pathlib.Path(os.environ.get('MANAGER_RUNTIME_RESULTS','artifacts/manager-runtime'));OUT.mkdir(parents=True,exist_ok=True)
PROTECTED=['ttAndroidAcceptedV1','ttAndroidAcceptedHistoryV1','ttAndroidObservedV1','ttAndroidSequenceV1','ttAndroidImportedEvidenceV1','ttSyntheticConfiguration']
INBOX='.manager-folder[data-folder-type=inbox] .manager-tab-button'
results=[];errors=[]
def record(name,**data):
 results.append({'test':name,'result':'PASS',**data});print(json.dumps(results[-1]),flush=True)
def launch(p,profile):
 c=p.chromium.launch_persistent_context(profile,executable_path=os.environ['TAB_TREE_CHROMIUM'],headless=False,no_viewport=True,args=['--no-sandbox','--window-size=1100,850','--window-position=10,10','--remote-debugging-port=9223',f'--disable-extensions-except={EXT}',f'--load-extension={EXT}'])
 c.route('http://localhost/**',lambda r:r.fulfill(content_type='text/html',body='<title>Synthetic duplicate</title><p>Disposable fixture</p>'))
 w=c.service_workers[0] if c.service_workers else c.wait_for_event('serviceworker');return c,w,w.url.split('/')[2]
def request(page,action,**values):return page.evaluate('(msg)=>new Promise(r=>chrome.runtime.sendMessage(msg,r))',{'channel':'TabTreeManagerV1','action':action,**values})
def tree(page):return request(page,'STATE')['data']
def protected(page):return page.evaluate('(keys)=>chrome.storage.local.get(keys)',PROTECTED)
def synthetic_active(page):return page.evaluate("chrome.tabs.query({url:'http://localhost/*'}).then(ts=>ts.some(t=>t.active))")
def until(page,check,what):
 for _ in range(100):
  value=check()
  if value:return value
  page.wait_for_timeout(100)
 raise AssertionError('Timed out waiting for '+what)
def ready(page):
 page.on('pageerror',lambda e:errors.append(str(e)));expect(page.locator('#managerCoverage' if page.locator('#managerCoverage').count() else '#managerStatus')).to_contain_text('Coverage remains provisional.',timeout=10000)
def name_dialog(page,value,selector):
 page.locator(selector).click();expect(page.locator('#managerDialog')).to_be_visible();page.locator('#managerDialogName').fill(value);page.locator('#managerDialogName').press('Enter');expect(page.locator('#managerDialog')).not_to_be_visible()
def menu(page,name,action):
 page.get_by_label('Actions for '+name,exact=True).click();page.locator('#contextMenu').get_by_role('menuitem',name=action,exact=True).click()
def folder_id(page,name):return next(f['id'] for f in tree(page)['session']['folders'] if f['name']==name)
def own_tab_count(c,url):return len([v for v in c.pages if v.url==url])
with sync_playwright() as p:
 profile=tempfile.mkdtemp(prefix='issue34-runtime-');c,w,eid=launch(p,profile)
 assert eid not in ['mpkpjnapcjbgpjchfbjihhiahfdpimnb','ciefdbkjnmclogmkclkhmfcbcgoajeio']
 try:
  fixture=c.pages[0];fixture.goto('chrome://extensions');fixture.evaluate('id=>chrome.developerPrivate.updateExtensionConfiguration({extensionId:id,pinnedToToolbar:true})',eid);fixture.wait_for_timeout(700);n=Native();n._action_glyph=n.region(957,68,10,10);fixture.goto('http://localhost/same');other=c.new_page();other.goto('http://localhost/same')
  # Data this extension does not own (for example left by an earlier build) must never change.
  w.evaluate('''async()=>{const s={schemaVersion:1,synthetic:true,tabs:[{url:'https://example.test/'}]};await chrome.storage.local.set({ttAndroidObservedV1:s,ttAndroidAcceptedV1:s,ttAndroidAcceptedHistoryV1:[s],ttAndroidSequenceV1:77,ttAndroidImportedEvidenceV1:[],ttSyntheticConfiguration:{value:73}})}''')
  before=w.evaluate('(keys)=>chrome.storage.local.get(keys)',PROTECTED);url=f'chrome-extension://{eid}/dashboard.html';quick_url=f'chrome-extension://{eid}/quick-popup.html'
  n.toolbar()
  for _ in range(100):
   matches=[v for v in c.pages if v.url==url]
   if matches:break
   fixture.wait_for_timeout(100)
  assert matches;page=matches[0];ready(page);assert protected(page)==before
  until(page,lambda:len(tree(page)['session']['activeTabs'])==2,'both synthetic tabs in the Inbox');page.locator('#managerReload').click()
  expect(page.locator(INBOX)).to_have_count(2)
  page.locator('#managerNewFolder').click();name_dialog(page,'Synthetic work','#contextMenu button:last-child');expect(page.locator('.manager-folder-name')).to_have_text(['Dynamic','Synthetic work'])
  page.locator('#managerSelect').click();page.locator(INBOX).nth(0).click();page.locator(INBOX).nth(1).click()
  page.locator('#managerTargetFolder').select_option(folder_id(page,'Synthetic work'));page.locator('#managerMoveSelected').click()
  expect(page.locator(INBOX)).to_have_count(0)
  state=tree(page);moved=[t for t in state['session']['activeTabs'] if t['folderId']==folder_id(page,'Synthetic work')]
  assert len(moved)==2 and len({t['id'] for t in moved})==2 and all(state['links'][t['id']]=='linked' for t in moved)
  page.locator('[data-view=settings]').click()
  assert page.locator('#managerExportBackup,#managerImportFile,#managerPreviewBackup,#managerConfirmBackup').count()==0
  record('full tab Inbox adoption, move of duplicate tabs, no legacy data workflow',tabs=2,foreignKeysUnchanged=protected(page)==before)
  page.locator('[data-settings-tab=appearance]').click();page.locator('[name=dashboardOpeningMode][value=popup]').check();expect(page.locator('#managerModeStatus')).to_contain_text('Quick Tab Manager preference saved. Browser action matches.')
  assert request(page,'GET_MODE')['data']['actualPopup'].endswith('/quick-popup.html')
  clients=[]
  def popup_open():
   n.toolbar();page.wait_for_timeout(400);client=p.chromium.connect_over_cdp('http://127.0.0.1:9223');clients.append(client)
   view=next(v for v in client.contexts[0].pages if v.url==quick_url);ready(view);return view
  popup=popup_open();assert protected(popup)==before
  assert popup.locator('input[type=file],a[download],#managerExportBackup,#managerLaunchReport,input[name=dashboardOpeningMode],#recoveryDetails').count()==0
  assert not request(popup,'EXPORT_MANAGER_BACKUP')['ok'];assert not request(popup,'SET_MODE',mode='tab')['ok']
  layout=popup.evaluate("({width:innerWidth,height:innerHeight,overflow:document.documentElement.scrollWidth>innerWidth,buttons:[...document.querySelectorAll('button')].filter(x=>x.getClientRects().length).map(x=>x.getBoundingClientRect().height)})")
  assert layout['width']<=400 and not layout['overflow'] and min(layout['buttons'])>=14  # owner chose the compact Windows sizes over 44px touch targets
  record('real Quick Popup opens directly with narrow safe controls',dimensions={k:layout[k] for k in ['width','height']},noFileOrAdvancedControls=True,workerBoundaryEnforced=True)
  expect(popup.locator('.manager-folder-name')).to_have_text(['Dynamic','Synthetic work'])
  button=popup.locator('.manager-tab-button').first.element_handle();button.dispatch_event('pointerdown',{'pointerType':'touch'});expect(popup.locator('#managerSelectedCount')).to_have_text('1 tab selected');button.dispatch_event('pointerup',{'pointerType':'touch'});button.click();expect(popup.locator('#managerSelectedCount')).to_have_text('1 tab selected')
  assert not synthetic_active(page);popup.locator('#managerCancelSelection').click()
  record('stable long-press selection without activation',syntheticPointerDispatch=True)
  menu(popup,'Synthetic work','New Subfolder');popup.locator('#managerDialogName').fill('Quick child');popup.locator('#managerDialogConfirm').click();expect(popup.locator('.manager-folder-name')).to_have_count(3);expect(page.locator('.manager-folder-name')).to_have_count(3)
  menu(popup,'Quick child','Rename folder');popup.locator('#managerDialogName').fill('Renamed child');popup.locator('#managerDialogName').press('Enter');expect(page.locator('.manager-folder-name').filter(has_text='Renamed child')).to_have_count(1)
  popup.locator('#managerSearch').fill('Renamed child');expect(popup.locator('.manager-folder-name')).to_have_count(3);popup.locator('#managerSearch').fill('')
  popup.get_by_label('Collapse Synthetic work',exact=True).click();expect(popup.locator('.manager-folder-name').filter(has_text='Renamed child')).not_to_be_visible();popup.get_by_label('Expand Synthetic work',exact=True).click()
  popup.screenshot(path=str(OUT/'quick-manager.png'));page.evaluate("ArboraDashboardShow('tree')");page.screenshot(path=str(OUT/'full-dashboard.png'))
  record('same Tree create/nest/rename/search/collapse across surfaces',folders=3)
  snapshot=tree(page)['session'];popup.locator('#managerNewFolder').click();popup.get_by_role('menuitem',name='New Tree',exact=True).click();popup.locator('#managerDialogName').fill('Not committed');popup.close();assert tree(page)['session']==snapshot
  popup=popup_open();record('popup dismissal never confirms unfinished name form',sessionUnchanged=True)
  popup.locator('#managerNewFolder').click();name_dialog(popup,'Temporary','#contextMenu button:last-child');expect(popup.locator('.manager-folder-name')).to_have_count(4)
  menu(popup,'Temporary','Delete empty Tree');popup.locator('#managerDialogCancel').click();assert len(tree(page)['session']['folders'])==4
  menu(popup,'Temporary','Delete empty Tree');popup.locator('#managerDialogConfirm').click();expect(popup.locator('.manager-folder-name')).to_have_count(3)
  popup.locator('#managerSelect').click();popup.locator('.manager-tab-button').first.click();popup.locator('#managerUnassignSelected').click()
  expect(popup.locator(INBOX)).to_have_count(1);expect(page.locator(INBOX)).to_have_count(1)
  popup.locator('#managerSelect').click();popup.locator(INBOX).first.click();popup.locator('#managerTargetFolder').select_option(folder_id(page,'Renamed child'));popup.locator('#managerMoveSelected').click();expect(popup.locator(INBOX)).to_have_count(0)
  assert len(tree(page)['session']['activeTabs'])==2;assert not synthetic_active(page)
  popup.locator('#managerTools').click();popup.locator('#contextMenu').get_by_role('menuitem',name='Native stacks reference').click();expect(popup.get_by_label('Read-only native stacks')).to_be_visible();assert popup.get_by_role('button',name='Copy to Tree').count()==0
  record('Quick move to Inbox/folder, empty-delete confirmation and read-only native reference',noNativeActivation=True,sharedTabs=2)
  # Only an explicit row tap on a linked entry activates one disposable synthetic native tab.
  snapshot=tree(page)['session'];popup.locator('.manager-tab-row[data-link=linked] .manager-tab-button').first.click();page.wait_for_timeout(200);assert synthetic_active(page);assert tree(page)['session']==snapshot
  if not popup.is_closed():popup.close()
  record('explicit Quick row activation',sessionUnchanged=True)
  page.evaluate("chrome.storage.local.set({arboraAndroidTabConfirmation:{enabled:true,threshold:1}})")
  # A real individual tab close moves the entry to Closed Tabs; reopen directly in background.
  other.close();until(page,lambda:len(tree(page)['session']['closedTabs'])==1,'tabs.onRemoved closure')
  closed_id=tree(page)['session']['closedTabs'][0]['id']
  page.bring_to_front();page.evaluate("ArboraDashboardShow('tree')");page.locator('#managerReload').click()
  page.evaluate("chrome.storage.local.set({arboraAndroidNewTabOpensV1:'background'})")
  page.locator('#managerClosedTabs [data-section=closed] .node-text').click()
  page.locator('#managerClosedTabs .tree-row:not(.section) .node-text').first.click();page.locator('#managerDialogCancel').click()
  assert len(tree(page)['session']['closedTabs'])==1
  page.locator('#managerClosedTabs .tree-row:not(.section) .node-text').first.click();page.locator('#managerDialogConfirm').click()
  until(page,lambda:len(page.evaluate("chrome.tabs.query({url:'http://localhost/*'})"))==2,'one confirmed native tab')
  state=until(page,lambda:(lambda s:s if all(v=='linked' for v in s['links'].values()) else None)(tree(page)),'reopened entry linked')
  assert len(state['session']['activeTabs'])==2 and not state['session']['closedTabs'],'opened tab is linked, not adopted twice'
  assert closed_id in {tab['id'] for tab in state['session']['activeTabs']}
  record('real tabs.onRemoved close and direct confirmed reopen',closedThenRelinked=True,nativeTabsCreated=1)
  # Repeat from the warning list's final Open button, not just the row or its context menu.
  reopen_ids={tab['id'] for tab in state['session']['activeTabs']}
  # Close the most recently created matching synthetic browser tab, then logically reopen it.
  recent_native=page.evaluate("chrome.tabs.query({url:'http://localhost/same'}).then(t=>t.sort((a,b)=>b.id-a.id)[0].id)")
  page.evaluate("(id)=>chrome.tabs.remove(id)",recent_native)
  until(page,lambda:len(tree(page)['session']['closedTabs'])==1,'second native closure')
  page.bring_to_front();page.locator('#managerReload').click()
  closed_section=page.locator('#managerClosedTabs [data-section=closed]')
  if closed_section.get_attribute('aria-expanded')=='false':closed_section.locator('.node-text').click()
  # Seed a logical-only saved entry using the retained worker operation, so the
  # separate existing unlinked-row / warning-list open behavior is still tested.
  closed_id=tree(page)['session']['closedTabs'][0]['id']
  assert request(page,'COMMAND',command={'type':'REOPEN_TAB','tabId':closed_id})['ok']
  page.locator('#managerReload').click()
  expect(page.locator('.manager-tab-row[data-link=unlinked]')).to_have_count(1)
  page.evaluate("chrome.storage.local.set({arboraAndroidSingleTapAction:'select'})")
  expect(page.locator('#managerSelectedCount')).to_contain_text('Tap to select')
  page.locator('.manager-tab-row[data-link=unlinked] .manager-tab-button').click()
  expect(page.locator('.manager-tab-row[data-link=unlinked] .manager-tab-button')).to_have_attribute('aria-pressed','true')
  page.locator('.manager-tab-row[data-link=unlinked] .manager-tab-button').click()
  expect(page.locator('#managerDialogMessage')).to_contain_text('http://localhost/same');page.locator('#managerDialogCancel').click()
  assert len([v for v in c.pages if v.url.startswith('http://localhost/')])==1
  page.locator('.manager-tab-row[data-link=unlinked] .more').click();page.locator('#contextMenu').get_by_role('menuitem',name='Open in browser…',exact=True).click();page.locator('#managerDialogCancel').click()
  page.evaluate("chrome.storage.local.set({arboraAndroidSingleTapAction:'open'})")
  warning=page.locator('#managerWarnings [data-not-open]')
  expect(warning).to_be_visible()
  warning.locator('.not-open-row').last.get_by_role('button',name=re.compile('^Open saved tab')).click()
  expect(page.locator('#managerDialogMessage')).to_contain_text('http://localhost/same')
  page.locator('#managerDialogConfirm').click()
  until(page,lambda:len(page.evaluate("chrome.tabs.query({url:'http://localhost/*'})"))==2,'warning opens one native tab')
  state=until(page,lambda:(lambda s:s if all(v=='linked' for v in s['links'].values()) else None)(tree(page)),'warning entry linked')
  assert len(state['session']['activeTabs'])==2 and not state['session']['closedTabs']
  assert {tab['id'] for tab in state['session']['activeTabs']}==reopen_ids
  record('warning last Open button reopens original saved tab without duplicate',nativeTabsCreated=1)
  # Empty-query fault is narrow; Manager inventory query remains real and unchanged.
  worker=c.service_workers[-1];worker.evaluate("()=>{globalThis.__query=chrome.tabs.query;chrome.tabs.query=q=>q.url===chrome.runtime.getURL('dashboard.html')?Promise.resolve([]):__query(q)}")
  popup=popup_open();popup.locator('#quickOpenDashboard').click();page.wait_for_timeout(300);assert own_tab_count(c,url)==1
  if not popup.is_closed():popup.close()
  assert page.evaluate('chrome.tabs.getCurrent().then(t=>t.active)') is True
  page.locator('[data-view=settings]').click();diag=request(page,'CHECK_LAUNCH_CAPABILITIES')['data'];assert diag['counters']['emptyQueryWithKnown']>=1;assert 'Synthetic' not in json.dumps(diag)
  worker.evaluate('()=>{chrome.tabs.query=__query}')
  popup=popup_open();choosers=[];page.on('filechooser',lambda f:choosers.append(f));popup.locator('#managerTools').click();popup.locator('#contextMenu').get_by_role('menuitem',name='Files and backups in Full Dashboard').click();expect(page.locator('[data-view=settings]')).to_have_attribute('aria-selected','true');assert not choosers;assert own_tab_count(c,url)==1
  if not popup.is_closed():popup.close()
  record('Quick Full Dashboard and file/settings deep links reuse one tab',emptyQueryFaultInjected=True,noAutomaticPicker=True,aggregateDiagnostics=True)
  # Worker restart preserves the browser-session scope, the bindings and the Quick opening preference.
  scope=tree(page)['scope'];revision=tree(page)['session']['revision'];session=c.new_cdp_session(page);events=[];session.on('ServiceWorker.workerVersionUpdated',lambda e:events.extend(e['versions']));session.send('ServiceWorker.enable');page.wait_for_timeout(200)
  version=[v for v in events if v.get('scriptURL')==f'chrome-extension://{eid}/background.js'][-1];events.clear();session.send('ServiceWorker.stopWorker',{'versionId':version['versionId']});page.wait_for_timeout(200);assert any(v['runningStatus']=='stopped' for v in events)
  popup=popup_open();state=tree(page);assert state['scope']==scope and state['session']['revision']==revision and len(state['session']['folders'])==3
  assert all(v=='linked' for v in state['links'].values());popup.close();assert protected(page)==before
  record('worker stop then native action opens Quick directly',sameScopeBindingsRetained=True,revisionUnchanged=True,foreignKeysUnchanged=True)
  page.locator('[data-view=settings]').click();page.locator('[data-settings-tab=appearance]').click();page.locator('[name=dashboardOpeningMode][value=tab]').check();expect(page.locator('#managerModeStatus')).to_contain_text('Full Dashboard preference saved. Browser action matches.')
  fixture.bring_to_front();n.toolbar();page.wait_for_timeout(200);assert own_tab_count(c,url)==1;assert page.evaluate('chrome.tabs.getCurrent().then(t=>t.active)') is True
  page.locator('[name=dashboardOpeningMode][value=popup]').check();expect(page.locator('#managerModeStatus')).to_contain_text('Quick Tab Manager preference saved.')
  old_ids=[t['id'] for t in tree(page)['session']['activeTabs']]
  c.close();c,w,eid=launch(p,profile);page=c.pages[0];page.goto(url);ready(page);state=tree(page)
  assert state['scope']!=scope and protected(page)==before
  saved=[t for t in state['session']['activeTabs'] if t['id'] in old_ids]
  assert [t['id'] for t in saved]==old_ids and all(t['url']=='http://localhost/same' for t in saved)
  # Chromium in this harness may start with an empty window after quit.
  # Re-expose the fixture URLs if necessary and model the restart observations.
  observed=page.evaluate("chrome.tabs.query({url:'http://localhost/same'}).then(t=>t.length)")
  for _ in range(2-observed):
   # Give the tab its target URL at creation, as a restored tab would have.
   # Creating about:blank and navigating later models a distinct new tab instead.
   page.evaluate("chrome.tabs.create({url:'http://localhost/same',active:false})")
  state=until(page,lambda:(lambda s:s if all(s['links'][i].startswith('linked') for i in old_ids) else None)(tree(page)),'saved copies relink after startup')
  key=lambda t:(t['id'],t['folderId'],t['order'],t['url'])
  assert [key(t) for t in state['session']['activeTabs'] if t['url']=='http://localhost/same']==[key(t) for t in saved]
  # Vivaldi Android replays tab creation for restored tabs while it starts, so only a tab
  # created after the settle time (30 s) counts as new and enters Inbox automatically.
  page.wait_for_timeout(31000)
  fresh=c.new_page();fresh.goto('http://localhost/after-restart')
  state=until(page,lambda:(lambda s:s if any(t['url']=='http://localhost/after-restart' for t in s['session']['activeTabs']) else None)(tree(page)),'new tab enters Inbox')
  assert any(t['url']=='http://localhost/after-restart' and t['folderId']==state['session']['inboxId'] for t in state['session']['activeTabs'])
  page.bring_to_front();page.locator('#managerReload').click()
  assert page.locator('#managerUnlinked').count()==0
  n.screenshot(OUT/'restart-native.png');popup=popup_open();assert len(tree(page)['session']['folders'])==3;popup.close()
  record('browser restart relinks saved copies and places new tabs in Inbox',folders=3,relinkedCopies=2,newInboxTab=True,foreignKeysUnchanged=protected(page)==before)
  # Fresh start: earlier preview data is never imported as a hierarchy, and there is no restore path.
  c.close();c,w,eid=launch(p,tempfile.mkdtemp(prefix='issue34-fresh-'))
  legacy=w.evaluate("async()=>{const d={schemaVersion:1,folders:[{id:crypto.randomUUID(),name:'Legacy preview',parentId:null,order:0}],bindings:[],revision:1};await chrome.storage.local.set({ttAndroidManagerV1:d});return d}")
  page=c.pages[0];page.goto(f'chrome-extension://{eid}/dashboard.html');ready(page);state=tree(page)
  assert [f['type'] for f in state['session']['folders']]==['inbox'];assert not request(page,'IMPORT_MANAGER_BACKUP',backup={})['ok']
  assert page.evaluate("chrome.storage.local.get('ttAndroidManagerV1').then(r=>r.ttAndroidManagerV1)")==legacy
  page.locator('[data-view=settings]').click();assert page.locator('input[type=file]#managerImportFile').count()==0
  record('fresh start ignores earlier preview hierarchy and offers no restore',legacyFolders=1,treeFolders=['Inbox'],androidPicker='PENDING')
  assert not errors,errors
 finally:
  c.close();(OUT/'results.json').write_text(json.dumps({'results':results,'pageErrors':errors,'android':'PENDING'},indent=2)+'\n')
