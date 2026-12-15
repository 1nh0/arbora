# How to get started with Arbora

This guide takes you from installing Arbora to your first organised Tree and your first saved session. For the full feature list and known limits, see the [README](README.md).

Arbora is in **public beta**. Before you start, consider using a Vivaldi profile you don't mind experimenting with.

## Words used in Arbora

- **Tree:** a top-level group of tabs, such as "Work" or "Holiday".
- **Folder:** a group inside a Tree. Folders can hold tabs and other folders.
- **Dynamic:** the Tree that collects tabs Arbora can't place yet. Each window has one.
- **Session:** a saved copy of your Trees, folders and tabs that you can open again later.

## Windows

### 1. Install

1. Go to the [Releases page](https://github.com/1nh0/arbora/releases) and download the newest `arbora-windows-<version>.crx`.
2. In Vivaldi, open `vivaldi://extensions` and turn on **Developer mode** (top right). Do this first: Vivaldi accepts the CRX only after Developer mode is on.
3. Drag the CRX file onto the extensions page and confirm the install.
4. Optional: to use Arbora in private windows, turn on **Allow in Private** for Arbora on the same page.

### 2. Open the panel

Click Arbora's icon in Vivaldi's panel bar. Your open tabs appear in the **Dynamic** Tree of each window.

### 3. Make your first Tree

1. Click **+ New Tree** in the panel header, type a name and press Enter.
2. Right-click the new Tree and choose **New Folder** to add a folder inside it.
3. Drag tabs from **Dynamic** into your Tree or folder. To move several at once, Ctrl+click or Shift+click to select them first, then drag.
4. To rename a tab, folder or Tree, double-click it.

New tabs that you open from a page land in that page's folder, so a Tree tends to stay tidy once you've set it up.

<img src="docs/images/windows-trees.png" width="320" alt="The Arbora panel in Vivaldi for Windows, with tabs grouped into the Dynamic, Work and AI Trees and nested folders">

*Trees and folders in the Arbora panel.*

### 4. Set up your session folder

Arbora saves your Trees all the time, but a session folder also keeps a copy as files outside the browser.

1. Click **⚙** (Settings) in the panel header. Settings opens in a tab.
2. Go to **Sessions** and click **Choose folder**. Pick an empty folder.
3. Type a passphrase of 16 to 60 characters, twice, and tick the warning.
4. Save the passphrase in your password manager. If you forget it, nobody can open your session files on another computer or after reinstalling Arbora.

Arbora now keeps a current session file in that folder, plus a safety copy at each browser start and one each day.

### 5. Save a session

1. Use the switch in the middle of the panel header to go to **Session Management**.
2. Click **+**, type a name, choose **All Windows** or **Only This Window**, and click **Save**.

You can also save a single Tree or folder: right-click it and choose **Save Tree** or **Save Folder**. To open a saved session, double-click it in Session Management.

<img src="docs/images/windows-sessions.png" width="320" alt="Session Management in the Arbora panel, listing autosaved sessions with their tab and Tree counts">

*Session Management, with the autosaved sessions.*

### 6. Back up your settings

In **Settings → Sessions**, click **Download settings backup**. Keep the file somewhere safe. **Restore settings backup** brings it back.

## Android

### 1. Install

1. Go to the [Releases page](https://github.com/1nh0/arbora/releases) on your phone and download the newest `arbora-android-<version>.crx`.
2. Make sure **Desktop site** is on in Vivaldi's menu. Vivaldi for Android needs it to install extensions.
3. Open Vivaldi's extensions page: tap the **Extensions** button on the address bar, then **Manage Extensions**.
4. Turn on **Developer mode** (top right).
5. Open Vivaldi and your file manager side by side in split screen.
6. In the file manager, find the CRX file, press and hold it for a second or two, then drag it onto Vivaldi's extensions page.

Not every file manager supports dragging a file into another app. If yours doesn't, try a different file manager.

Vivaldi's help page [Extensions on Android](https://help.vivaldi.com/android/android-tools/extensions-on-android/) describes the same method.

### 2. Open Arbora

Open Arbora from Vivaldi's extensions. The **Full Dashboard** opens in a tab and shows your tabs under **Dynamic**.

If you'd rather get a quick popup, go to **Settings › Appearance › Toolbar opening mode** and choose **Quick Tab Manager (popup)**. Files, settings and diagnostics stay in the Full Dashboard.

### 3. Organise your tabs

1. Tap **＋** (New Tree) at the top of the dashboard and name your Tree. To add a folder, open the Tree's **⋯** menu and choose **New Subfolder**.
2. To move one tab, open its **⋯** menu and choose **Move to Folder**. To move several, tap **Select tabs** (or long-press a tab), select them, then tap **Move selected**.
3. Tap a tab to open it. To make a tap select a tab instead, change **Settings › Behavior › Single-tap action**.

A blue dot marks the tab you're looking at.

### 4. Bring back tabs that aren't open

After a restart, saved tabs that Vivaldi hasn't opened show as "not open". Go to **Settings › Status** and tap **Open all**. Arbora opens them one at a time in the background, and **Stop** halts it.

### 5. Export your session

Android doesn't back up to an external folder by itself yet. Go to **Settings › Storage & backup** and export your session from time to time. The file holds full addresses, titles and closed-tab history, so keep it private.

## Sync between Windows and Android (optional)

Sync shows each device's tabs on your other devices, read-only. Arbora doesn't send anything over the network for it: you choose a folder on each device and keep the folders in step with a file-sync tool such as Syncthing.

1. Set up your file-sync tool so the same folder is copied to each device. Don't use your Windows session folder for this; sync needs its own folder.
2. **On the first device:** open **Settings → Sync** (Windows) or **Settings › Sync** (Android), choose the sync folder, and set a passphrase of 16 to 60 characters. On Windows, Arbora uses one passphrase for session files and sync, so if you already set one for your session folder, that's the one to use.
3. **On each other device:** choose that device's copy of the folder. Once the key file has been copied there, Arbora asks for the same passphrase.
4. Other devices' tabs appear under **Synced Tabs** on Windows, or on the **☁** page on Android. Tap or click a tab to open it here, or use **Restore** to add a whole device, window, Tree or folder to your own Trees.

<img src="docs/images/windows-synced-tabs.png" width="320" alt="The Synced Tabs section on Windows, showing the Trees and folders of a device named VM 2">

*Another device's tabs under Synced Tabs on Windows.*

On Android, **Settings › Sync › What this phone syncs** chooses whether the phone shares Vivaldi's tab stacks (the default) or your Arbora Trees.

Change or reset the passphrase on Windows; Android follows the change.

## If something goes wrong

- **The extension didn't update:** updates come from the `update-feed` release on this repository. You can check for a new release yourself with **Check now** (Windows: **Settings → Appearance → Release notifications**; Android: **Settings › Status**).
- **Android says the sync folder can't be reached:** go to **Settings › Sync** and tap **Choose sync folder again**, then pick the same folder.
- **Tabs appear twice or show as "not open" on Android:** turn on the tab journal in **Settings › Diagnostics**, repeat what you did, then export the journal. It records Arbora's decisions without full addresses unless you choose otherwise.
