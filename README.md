# Arbora: tab and session manager for Vivaldi

Arbora organises your Vivaldi tabs into **Trees** and folders, keeps a history of what you closed, and saves your sessions to files you control. It runs on **Vivaldi for Windows** and **Vivaldi for Android**, and can show (sync) your tabs from one device on the other.

> **Public beta.** Arbora is under active development. Read [About this beta](#about-this-beta) and [Beta status and known limits](#beta-status-and-known-limits) before you install it, and keep a backup of your sessions.

New to Arbora? Start with the [how-to guide](HOWTO.md).

## About this beta

Arbora is a hobby project that I build with the help of AI tools. A few things to know before you start:

- **Replies may take a while.** I may not answer requests right away.
- **Back up your sessions.** A beta build may lose saved Trees, so export or save your sessions regularly.
- **Data may not carry over.** Settings or saved data may not move across from one beta version to the next.
- **No data is collected.** Your tabs and sessions stay on your device, and sync writes only to the folder you choose. The only connection Arbora makes is the optional release check, which reads this repository on GitHub.
- **Provided as is.** Use Arbora at your own risk.
- **Found a bug or have an idea?** Please [open an issue](https://github.com/1nh0/arbora/issues) on this repository.
- **Want to contribute?** Open an issue to tell me how you'd like to help.
- **Why not publish in Chrome Web Store?** I'd need a dev account, for that I'd need to provide copy of my documents to Google. I don't trust Google to hold a copy of my documents. (https://keepandroidopen.org)

- **If you like it, share it, if you don't, please tell me why**

<p>
  <img src="docs/images/windows-trees.png" width="250" align="top" alt="The Arbora panel in Vivaldi for Windows, with tabs grouped into the Dynamic, Work and AI Trees and nested folders">
  &nbsp;&nbsp;&nbsp;&nbsp;
  <img src="docs/images/windows-sessions.png" width="250" align="top" alt="Session Management in the Arbora panel, listing autosaved sessions with their tab and Tree counts">
  &nbsp;&nbsp;&nbsp;&nbsp;
  <img src="docs/images/windows-synced-tabs.png" width="250" align="top" alt="The Synced Tabs section on Windows, showing the Trees and folders of a device named VM 2">
</p>

<p>
  <img src="docs/images/android-dashboard.png" width="190" align="top" alt="The Arbora Dashboard on Android in dark theme, with the Dynamic and Work Trees, Duplicate Tabs, Closed Tabs and the button bar">
  &nbsp;&nbsp;&nbsp;&nbsp;
  <img src="docs/images/android-Rename.png" width="190" align="top" alt="Renaming the Guides folder in place in the Arbora pop-up on Android">
  &nbsp;&nbsp;&nbsp;&nbsp;
  <img src="docs/images/android-Pop-up-size.png" width="190" align="top" alt="Choosing the pop-up size on Android: Standard, Full, Narrow or Short">
  &nbsp;&nbsp;&nbsp;&nbsp;
  <img src="docs/images/android-appearance.png" width="190" align="top" alt="Settings, Appearance on Android: theme, what the Arbora icon opens, pop-up size, text size and row spacing">
</p>

## Features

### Windows (side panel)

- **Trees and folders:** group tabs into Trees, with folders up to 16 levels deep. Drag and drop, multi-select, and rename tabs, folders and Trees inline.
- **Every tab has a place:** each window has a **Dynamic** Tree that collects tabs Arbora can't place yet, such as links opened from other apps. A new tab opened from a page goes into that page's folder.
- **Views:** Unread, Duplicate, Inactive and Hibernated tabs are listed in their own sections without leaving their folders. Turn each view on or off with **Views ›**.
- **Closed tabs:** closed tabs, folders and windows are kept with their original place, so you can restore them where they were.
- **Search:** filter the Trees or show a flat list, by title, address, folder name or custom name.
- **Look:** Tree icons (built-in, emoji or your own PNG, SVG or ICO), Tree colours, bold or italic Tree names (for all Trees, or each Tree on its own with **Tree name style**), folder icons from tab favicons, dividers, light and dark themes, and adjustable text size.
- **Session management:** Arbora saves every change as it happens. Choose a session folder to keep an always-current session file, automatic safety copies (one at each browser start and one each day, the last 5 kept) and Named Sessions that you save yourself. Session files are encrypted with your passphrase.
- **Closing a Tree:** only a Tree with no tabs can be closed. Empty folders inside it don't count.
- **Private windows:** work in Arbora like normal windows, but are never saved or synced.
- **Settings backup:** download your settings to a file and restore them later.
- **Import Vivaldi session:** turn a saved Vivaldi session into Trees, one per Workspace with its name and icon, and its tab stacks as folders.

### Android (pop-up and Dashboard)

- **Built for touch:** the Arbora icon opens a **pop-up** over the page you're on, or, if you choose, the full **Dashboard** in a tab. Both show the same Trees and have the same features; only the layout differs. A button bar at the bottom holds **New**, **Select**, **Full** (**Pop-up** in the Dashboard), **Synced**, **Settings** and **More**.
- **Trees and folders:** create Trees, folders and tabs from **New**. Each row's **⋯** menu moves, renames, closes or deletes it. Long-press a tab to select several, then **Move to…** or **Close** them together.
- A **Dynamic** Tree for tabs that don't have a place yet. A new tab goes under the tab that opened it when Vivaldi reports it.
- **Duplicate Tabs** and **Closed Tabs** sections. Closed tabs remember their folder, and a whole closed folder or Tree can be reopened or deleted.
- **Open all** reopens saved tabs that aren't open, one at a time, with a progress bar and **Stop**.
- **Search** across tabs and Tree names, and a choice of what a single tap does (open or select).
- **Look:** light, dark or system theme, text size, row spacing, bold or italic Tree names, a line between Trees (style, colour, thickness, length), folder icons, and pop-up size.
- **Sessions:** save sessions inside Arbora, and **Export** or **Import** a session file to keep a copy outside it.
- **Diagnostics:** an optional tab journal and debug log to help investigate problems. Private browsing is never recorded.

### Sync between devices

- Each device writes its tabs as an **encrypted file** into a **sync folder you choose**. A file-sync tool such as Syncthing copies that folder between your devices. Arbora itself sends nothing over the network for sync.
- Other devices' tabs appear in **Synced Tabs**, read-only. Opening from Synced Tabs (or from a saved session) keeps the structure:
  - a **tab** opens at the end of **Dynamic**;
  - a **folder** asks which of your Trees or folders to add it to;
  - a **Tree** is added to your Trees as a new Tree.
  - A page that is already open loose in Dynamic moves into the new Tree or folder instead of opening twice.
- For a whole device, window or Tree you can instead replace all your tabs with it.
- One passphrase (16 to 60 characters) protects every device's file. When you change it on Windows, your other devices follow.
- On Android, choose what the phone shares: Vivaldi's tab stacks (the default) or your Arbora Trees.

## Privacy

- Your Trees, history and sessions stay on your device, in Arbora's own storage and in the folders you choose.
- Session and sync files are encrypted with your passphrase. Nobody, the developer included, can recover a forgotten passphrase.
- Exported Android session files hold full addresses, titles and closed-tab history. Keep them private.
- The only network request Arbora makes is the optional check for new releases, which reads this repository on GitHub. It is off by default and runs only when you turn it on or press **Check now**.

## Requirements

- **Vivaldi for Windows** or **Vivaldi for Android**, on a version based on Chromium 114 or later.
- For sync: a folder that each device can reach, kept in step by a file-sync tool you run yourself.

## Download

Arbora packages are published as assets on the [Releases page](https://github.com/1nh0/arbora/releases). The newest release is marked **Latest**.

| Platform | File | Extension ID |
| --- | --- | --- |
| Windows | `arbora-windows-<version>.crx` | `mffmjpkgilgboojmmabjjpgibadfncfp` |
| Android | `arbora-android-<version>.crx` | `iaglicopobaebfmlcfhnoaambflpjibb` |

Windows and Android are released separately, so the Latest release may hold only one platform's file. If it has no file for your platform, use the most recent release that does. Each release's notes list the SHA-256 of its files, so you can check your download.

## Install

**Windows**

1. Download the newest `arbora-windows-<version>.crx`.
2. Open `vivaldi://extensions` and turn on **Developer mode** (top right). Vivaldi accepts the CRX only after Developer mode is on.
3. Drag the CRX file onto the extensions page and confirm the install.
4. Open Arbora from its icon in Vivaldi's panel bar.

**Android**

1. Download the newest `arbora-android-<version>.crx`.
2. Make sure **Desktop site** is on in Vivaldi's menu. Vivaldi for Android needs it to install extensions.
3. Open Vivaldi's extensions page: tap the **Extensions** button on the address bar, then **Manage Extensions**.
4. Turn on **Developer mode** (top right).
5. Open Vivaldi and your file manager side by side in split screen.
6. In the file manager, find the CRX file, press and hold it for a second or two, then drag it onto Vivaldi's extensions page. Not every file manager supports dragging a file into another app; if yours doesn't, try a different one.
7. Open Arbora from Vivaldi's extensions. Arbora opens as a pop-up; **Full** opens it as a Dashboard tab.

More on installing extensions in Vivaldi for Android: [Extensions on Android](https://help.vivaldi.com/android/android-tools/extensions-on-android/) (Vivaldi Help).

The [how-to guide](HOWTO.md) walks through first use on each platform.

You don't have to organise everything again. On Windows, **Settings › Sessions › Import Vivaldi session** turns your Vivaldi Workspaces and tab stacks into Trees and folders; the [how-to guide](HOWTO.md#3-make-your-first-tree) shows the steps.

## Updates

Installed CRXs update themselves. They check the `update-feed` pre-release on this repository, which holds `android-updates.xml` and `windows-updates.xml`. Don't delete that release or its tag: every installed copy depends on it.

Arbora can also tell you about new releases. On Windows, set a check interval in **Settings → Appearance → Release notifications**. On Android, use **Settings › Status**. Both have **Check now**.

## Configuration

Arbora works with its default settings. The settings most people look at first:

| Where (Windows) | What it does |
| --- | --- |
| Settings → Sessions | Session folder, passphrase, device name, import a session file, settings backup |
| Settings → Sync | Sync folder, this device, other devices |
| Settings → Appearance | Text size, theme, colours, Tree icons, folder icons, release notifications |
| Settings → Behaviour | Middle-click action, confirmation limits, when a tab counts as inactive |
| Settings → Closed tabs | How long closed items are kept |

| Where (Android) | What it does |
| --- | --- |
| Settings › Status | Saved tabs that aren't open, **Open all**, release check |
| Settings › Appearance | Theme (light, dark or system), pop-up or Dashboard when you tap the icon, pop-up size, text size, row spacing, Tree name style, line between Trees, folder icons, how long messages stay |
| Settings › Behavior | Single-tap action, how new tabs open, confirmations, how many closed tabs to show |
| Settings › Sync | Sync folder, passphrase, phone name, what this phone syncs |
| Settings › Sessions and Backups | Save a session, saved sessions, **Export** or **Import** a session file |
| Settings › Diagnostics | Tab journal, debug log, repair |

## Beta status and known limits

- **Android skips YouTube pages when opening tabs in bulk or restoring a session.** Videos can start playing automatically in the background, increasing memory use enough to crash Vivaldi or the phone. YouTube pages stay saved in your Trees. Tap a tab individually when you’re ready to open it.
- Installation and automatic updates have been tested on the developer's own devices only. They may behave differently on other Vivaldi versions or devices.
- Automatic Updates work only with installation of the **crx file**, in both Windows and Android. 
- Sync works through a sync folder only. Google Drive and OneDrive show as **Coming soon** and aren't available yet.
- Android has no session folder and won't get one: it would lose access the same way the sync folder does (see below). Back up by hand with **Export** in **Settings › Sessions and Backups**.
- On Android, changing the passphrase, resetting encryption and removing other devices' files aren't available. Do these on Windows.
- **Android: access to the sync folder doesn't last.** This is a Vivaldi for Android limitation and affects folder sync only; your Trees, tabs and saved sessions are kept inside Arbora and aren't affected.
  - Vivaldi for Android keeps access to the folder only while an Arbora tab is open. The pop-up doesn't count.
  - Access is lost when every Arbora tab is closed, when Vivaldi restarts, and when Android puts Vivaldi to sleep. Sync then pauses and Arbora shows **Arbora lost access to the sync folder** with a **Fix** button.
  - The pop-up can't ask for access itself: Vivaldi closes the pop-up as soon as the question appears. So **the workaround** is to open a small **Arbora sync** tab at the start of your tab bar. Tap **Allow access** there once.
  - Keep that small tab open: while it's open, Arbora keeps access and sync carries on. If you close it, Arbora may ask again. If it's still open the next time you tap **Fix**, Arbora uses the same tab instead of opening another.
  - If Vivaldi doesn't give the folder back, choose the same sync folder again in **Settings › Sync**.
- Windows will ask write permission when selecting a folder. After restart it will ask permission again, but this time it will have the **Allow every visit** option. If selected Windows won't ask again. 
- Windows and Android includes a **Diagnostic** (debug) settings tab.

- Windows and Android share the first two parts of their version number (for example 0.9) and keep separate patch numbers.

## Roadmap

What comes next in Arbora's development.

**First priority**

1. Bug fixes, before anything else.
2. Better debugging tools, to find and fix problems faster.
3. Resolve issues

**Planned, in no particular order**

- Sync through Google Drive and OneDrive.
- Bug reports and feature requests from inside the extension.

## Licence

Arbora is licensed under [Creative Commons Attribution-NonCommercial-ShareAlike 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) (CC BY-NC-SA 4.0). In plain words:

- **See and share:** you may look at, copy, share and change Arbora.
- **Credit Arbora:** name Arbora and keep the copyright notice.
- **No commercial use:** you may not use Arbora, or a changed version of it, for commercial purposes.
- **Same licence:** if you share a changed version, it must use this same licence.
- **Mark your changes:** say that you changed it, and please add the date of each change.

Because commercial use isn't allowed, Arbora is source-available rather than open source. The full terms are in [LICENSE](LICENSE).
