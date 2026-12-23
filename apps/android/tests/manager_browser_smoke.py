"""Android pop-up and Dashboard smoke test (synthetic, not proof on a phone).

Loads apps/android as a real unpacked extension in Playwright's Chromium (new
headless mode) at a phone size, and walks the redesigned screens: the button
bar, New Tree / New Folder, Move to…, Tree name style, Close and Closed Tabs,
search, and the Appearance settings (theme, row spacing, line between Trees).
Every check runs in the pop-up (dashboard.html?popup) and in the Dashboard tab,
because both must offer the same features (see the Android pop-up and Full differences list).
Screenshots go to artifacts/screenshots/tab-tree-android-*.png.
"""
from pathlib import Path
import http.server
import os
import tempfile
import threading
from playwright.sync_api import sync_playwright, expect

REPO = Path(__file__).resolve().parents[3]
EXT = REPO / 'apps/android'
OUT = Path(os.environ.get('TAB_TREE_ARTIFACTS') or REPO / 'artifacts/screenshots')
SIZE = {'width': 360, 'height': 800}


class Pages(http.server.BaseHTTPRequestHandler):
    """Local pages for synthetic tabs; nothing leaves the machine."""
    def do_GET(self):
        name = self.path.strip('/').replace('-', ' ') or 'Start'
        body = f'<title>{name}</title><h1>{name}</h1>'.encode()
        self.send_response(200)
        self.send_header('content-type', 'text/html')
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def start_server():
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Pages)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return f'http://127.0.0.1:{server.server_port}/'


def command(page, **cmd):
    reply = page.evaluate("c => chrome.runtime.sendMessage({channel: 'TabTreeManagerV1', action: 'COMMAND', command: c})", cmd)
    assert reply and reply['ok'], reply
    return reply['data']


def state(page):
    return page.evaluate("chrome.runtime.sendMessage({channel: 'TabTreeManagerV1', action: 'STATE'})")['data']


def open_view(context, eid, popup):
    page = context.new_page()
    page.set_viewport_size(SIZE)
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.on('console', lambda message: errors.append(message.text) if message.type == 'error' else None)
    page.goto(f'chrome-extension://{eid}/dashboard.html' + ('?popup' if popup else ''))
    page.wait_for_selector('#managerTree .tree-row')
    page.errors = errors
    return page


def bar(page, button):
    if page.is_visible('#barHandle'):
        page.click('#barHandle')
    page.click(button)


def sheet(page, label):
    page.locator('dialog.sheet button', has_text=label).first.click()


def row_menu(page, text):
    page.locator('.tree-row', has_text=text).first.locator('.more').click()


def shot(page, name):
    OUT.mkdir(parents=True, exist_ok=True)
    page.wait_for_timeout(150)
    page.screenshot(path=str(OUT / f'tab-tree-android-{name}.png'))


def check_tree_work(page, label, suffix):
    """New Tree, New Folder, Move to…, Tree name style, Close, search."""
    tree, folder = f'Work {suffix}', f'Guides {suffix}'
    bar(page, '#managerNew'); sheet(page, 'Tree')
    page.keyboard.type(tree); page.keyboard.press('Enter')
    expect(page.locator('.tree-row', has_text=tree)).to_have_count(1)

    row_menu(page, tree); sheet(page, 'New subfolder')
    page.keyboard.type(folder); page.keyboard.press('Enter')
    expect(page.locator('.tree-row', has_text=folder)).to_have_count(1)

    row_menu(page, f'Page {suffix}'); sheet(page, 'Move to')
    page.locator('#movePlaces .tree-row', has_text=folder).locator('.row-main').click()
    page.click('#moveApply')
    page.wait_for_selector('#logicalManager:not(.hidden)')
    s = state(page)['session']
    moved = next(t for t in s['activeTabs'] if t['title'] == f'Page {suffix}')
    target = next(f for f in s['folders'] if f['name'] == folder)
    expect(page.locator('#managerStatus')).to_be_empty()
    assert moved['folderId'] == target['id'], f'{label}: Move to… did not move the tab'

    row_menu(page, tree); sheet(page, 'Font'); sheet(page, 'Italic')
    page.wait_for_timeout(300)
    page.keyboard.press('Escape')
    s = state(page)['session']
    assert next(f for f in s['folders'] if f['name'] == tree).get('nameFontStyle') == 'italic', f'{label}: Tree name style was not saved'

    row_menu(page, f'Spare {suffix}'); sheet(page, 'Close')
    page.wait_for_function(f"chrome.runtime.sendMessage({{channel:'TabTreeManagerV1',action:'STATE'}}).then(r => r.data.session.closedTabs.some(t => t.title === 'Spare {suffix}'))")
    expect(page.locator('.section', has_text='Closed')).to_have_count(1)
    expect(page.locator('#managerStatus')).to_be_empty()

    page.fill('#managerSearch', f'Page {suffix}')
    expect(page.locator('#managerTree .tree-row.tab', has_text=f'Page {suffix}')).not_to_have_count(0)
    page.click('#managerClearSearch')


def check_appearance(page, label):
    """Theme, row spacing and line between Trees, as in the shared Settings."""
    page.evaluate("ArboraSettingsTab('appearance')")
    page.wait_for_selector('[data-settings-section=appearance]:not(.hidden)')
    headings = page.locator('[data-settings-section=appearance] h2').all_inner_texts()
    for name in ['Theme', 'Pop-up and Dashboard', 'Text', 'Tree names', 'Line between Trees', 'Icons', 'Messages']:
        assert name in headings, f'{label}: Appearance is missing {name}'

    page.select_option('#appearanceTheme', 'dark')
    page.wait_for_function("document.documentElement.dataset.theme === 'dark'")
    shot(page, f'{label}-appearance-dark')
    page.select_option('#appearanceTheme', 'light')
    page.wait_for_function("document.documentElement.dataset.theme === 'light'")

    expect(page.locator('#indentNote')).to_have_text('Automatic')
    page.click('#indentUp')
    expect(page.locator('#indentValue')).to_have_text('22 px')
    pads = page.locator('#indentExample .row-main').evaluate_all(
        'rows => rows.map(row => parseFloat(getComputedStyle(row).paddingLeft))')
    assert len(pads) == 3 and abs(pads[1] - pads[0] - 22) < 0.1
    page.click('#indentReset')
    expect(page.locator('#indentNote')).to_have_text('Automatic')
    expect(page.locator('#duplicateTree')).not_to_be_checked()
    page.check('#duplicateTree')
    page.wait_for_function("async () => (await chrome.storage.local.get('duplicateTree')).duplicateTree === true")
    page.uncheck('#duplicateTree')
    page.wait_for_function("async () => (await chrome.storage.local.get('duplicateTree')).duplicateTree === false")

    before = page.inner_text('#rowSpacingValue')
    for _ in range(2):
        page.click('#rowSpacingDown')
    after = page.inner_text('#rowSpacingValue')
    assert int(after.split()[0]) == int(before.split()[0]) - 4, f'{label}: Row spacing {before} -> {after}'
    assert page.locator('#rowSpacingExample .tree-row').count() >= 2, f'{label}: no example rows'
    page.evaluate("chrome.storage.local.set({arboraRowSpacingV1: null})")

    # Text size: a stepper, 6–24 px in steps of 1; the page and Row spacing follow it.
    assert page.inner_text('#fontSizeValue') == '17 px', f'{label}: Text size starts at 17 px'
    page.click('#fontSizeDown')
    page.wait_for_function("getComputedStyle(document.body).fontSize === '16px'")
    assert page.inner_text('#fontSizeNote') == 'Standard: 17 px', f'{label}: Text size note'
    assert page.inner_text('#rowSpacingValue') == '36 px', f'{label}: Row spacing standard is 36 px'
    page.evaluate("chrome.storage.local.set({arboraAndroidFontSizeV1: 6})")
    page.wait_for_function("document.querySelector('#fontSizeValue').textContent === '6 px'")
    assert page.locator('#fontSizeDown').is_disabled(), f'{label}: Text size goes below 6 px'
    page.evaluate("chrome.storage.local.set({arboraAndroidFontSizeV1: 24})")
    page.wait_for_function("document.querySelector('#fontSizeValue').textContent === '24 px'")
    assert page.locator('#fontSizeUp').is_disabled(), f'{label}: Text size goes above 24 px'
    page.evaluate("chrome.storage.local.set({arboraAndroidFontSizeV1: 17})")
    page.wait_for_function("document.querySelector('#fontSizeValue').textContent === '17 px'")

    # Row spacing: 22–72 px.
    page.evaluate("chrome.storage.local.set({arboraRowSpacingV1: 22})")
    page.wait_for_function("document.querySelector('#rowSpacingValue').textContent === '22 px'")
    assert page.locator('#rowSpacingDown').is_disabled(), f'{label}: Row spacing goes below 22 px'
    page.evaluate("chrome.storage.local.set({arboraRowSpacingV1: null})")

    page.select_option('#treeLineStyle', 'solid')
    expect(page.locator('#treeLineExample .tree-line')).to_be_visible()
    page.select_option('#treeLineStyle', 'none')


def check_passphrases(page):
    # Exercise the inputs without connecting a folder or submitting any credentials.
    assert page.evaluate("""() => {
        const fields = [...document.querySelectorAll('.pw-wrap input')];
        if (fields.length !== 2 || fields.some(f => f.type !== 'password')) return false;
        for (const field of fields) {
            const eye = field.parentElement.querySelector('.pw-eye');
            field.value = 'synthetic';
            eye.click();
            if (field.type !== 'text' || fields.some(f => f !== field && f.type !== 'password')) return false;
            ArboraUI.maskPassphrases();
            if (field.type !== 'password' || field.value !== 'synthetic' || eye.getAttribute('aria-pressed') !== 'false') return false;
            field.value = '';
        }
        return true;
    }""")


def check_stack_import(page):
    """#70: a real native tab group becomes a folder of the one new Tree; old Trees go."""
    page.evaluate("""async () => {
        const tabs = await chrome.tabs.query({});
        const ids = tabs.filter(t => /Page-F|Spare-F/.test(t.url)).map(t => t.id);
        const group = await chrome.tabs.group({tabIds: ids});
        await chrome.tabGroups.update(group, {title: 'Smoke stack'});
    }""")
    page.evaluate("ArboraSettingsTab('sessions')")
    page.wait_for_selector('[data-settings-section=sessions]:not(.hidden)')
    page.click('#stackImport')
    expect(page.locator('dialog.sheet')).to_contain_text('Smoke stack (1)')
    shot(page, 'full-stack-import-preview')
    sheet(page, 'Import')
    expect(page.locator('#managerTree .tree-row', has_text='Imported from Vivaldi')).to_have_count(1)
    expect(page.locator('#managerTree .tree-row', has_text='Smoke stack')).to_have_count(1)
    expect(page.locator('#managerTree .tree-row', has_text='Work F')).to_have_count(0)
    data = state(page)
    names = sorted(f['name'] for f in data['session']['folders'])
    assert names == ['Imported from Vivaldi', 'Inbox', 'Smoke stack'], names
    assert all(v == 'linked' for v in data['links'].values()), data['links']
    shot(page, 'full-stack-import')


def check_first_run_offer(p, base):
    """#70: a new installation with native stacks asks once to import them; Not now keeps Dynamic."""
    for answer in ['Not now', 'Import']:
        profile = tempfile.mkdtemp()
        context = p.chromium.launch_persistent_context(
            profile, channel='chromium', headless=True, has_touch=True, viewport=SIZE,
            args=[f'--disable-extensions-except={EXT}', f'--load-extension={EXT}'])
        try:
            worker = context.service_workers[0] if context.service_workers else context.wait_for_event('serviceworker')
            eid = worker.url.split('/')[2]
            blank = list(context.pages)
            for title in ['Page-S', 'Spare-S', 'Loose-S']:
                context.new_page().goto(base + title)
            for tab in blank:
                tab.close()
            worker.evaluate("""async () => {
                const ids = (await chrome.tabs.query({})).filter(t => /Page-S|Spare-S/.test(t.url)).map(t => t.id);
                await chrome.tabGroups.update(await chrome.tabs.group({tabIds: ids}), {title: 'First stack'});
            }""")
            page = open_view(context, eid, False)
            dialog = page.locator('dialog.sheet')
            expect(dialog).to_contain_text('Import your 1 stack?')
            expect(dialog).to_contain_text('First stack (2)')
            shot(page, 'first-run-offer')
            sheet(page, answer)
            expect(dialog).to_have_count(0)
            if answer == 'Import':
                expect(page.locator('#managerTree .tree-row', has_text='Imported from Vivaldi')).to_have_count(1)
                expect(page.locator('#managerTree .tree-row', has_text='First stack')).to_have_count(1)
            names = sorted(f['name'] for f in state(page)['session']['folders'])
            assert names == (['First stack', 'Imported from Vivaldi', 'Inbox'] if answer == 'Import' else ['Inbox']), names
            assert page.evaluate("async () => (await chrome.storage.local.get('arboraAndroidStackOfferV1')).arboraAndroidStackOfferV1") is None
            page.reload()
            page.wait_for_selector('#managerTree .tree-row')
            page.wait_for_timeout(500)
            expect(dialog).to_have_count(0)  # asked once only
            assert not page.errors, f'first run ({answer}) errors: {page.errors}'
        finally:
            context.close()


def main():
    base = start_server()
    profile = tempfile.mkdtemp()
    with sync_playwright() as p:
        context = p.chromium.launch_persistent_context(
            profile, channel='chromium', headless=True, has_touch=True, viewport=SIZE,
            args=[f'--disable-extensions-except={EXT}', f'--load-extension={EXT}'])
        try:
            worker = context.service_workers[0] if context.service_workers else context.wait_for_event('serviceworker')
            eid = worker.url.split('/')[2]
            for title in ['Page-P', 'Spare-P', 'Page-F', 'Spare-F']:
                context.new_page().goto(base + title)

            popup = open_view(context, eid, True)
            expect(popup.locator('#managerBar button')).to_have_count(6)
            expect(popup.locator('#managerSwap')).to_contain_text('Full')
            shot(popup, 'popup')
            check_tree_work(popup, 'pop-up', 'P')
            check_appearance(popup, 'popup')

            full = open_view(context, eid, False)
            expect(full.locator('#managerSwap')).to_contain_text('Pop-up')
            # The Dashboard reads the same Trees the pop-up just made.
            expect(full.locator('.tree-row', has_text='Work P')).to_have_count(1)
            check_tree_work(full, 'Dashboard', 'F')
            check_appearance(full, 'full')
            check_passphrases(full)
            access = context.new_page()
            access.goto(f'chrome-extension://{eid}/access.html?do=choose')
            check_passphrases(access)
            access.close()
            shot(full, 'full')

            # Same Settings pages in both (see the Android pop-up and Full differences list).
            pages = "[...document.querySelectorAll('[data-settings-section=list] [data-settings-tab]')].map(b => b.textContent.trim())"
            assert popup.evaluate(pages) == full.evaluate(pages), 'pop-up and Dashboard list different Settings pages'
            assert full.evaluate("async () => (await chrome.storage.local.get('arboraAndroidStackOfferV1')).arboraAndroidStackOfferV1") is None, \
                'no stacks at the first opening: the offer is dropped'
            check_stack_import(full)
            for page, label in [(popup, 'pop-up'), (full, 'Dashboard')]:
                assert not page.errors, f'{label} errors: {page.errors}'
        finally:
            context.close()
        check_first_run_offer(p, base)
    print('PASS: Android pop-up and Dashboard: button bar, New Tree/Folder, Move to…, Tree name style, '
          'Close and Closed Tabs, search, theme, row spacing, line between Trees, same Settings pages, Import native stacks, first-run stack offer')


if __name__ == '__main__':
    main()
