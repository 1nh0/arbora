export async function openPrivateWindow(url, browser = chrome) {
  if (!await browser.extension.isAllowedIncognitoAccess()) {
    throw new Error("Arbora couldn't open the private window.");
  }
  // --D-- RM1 / PW8 / ED5 / LT12: open a copy by URL in a new private window.
  await browser.windows.create({ url, incognito: true });
}
