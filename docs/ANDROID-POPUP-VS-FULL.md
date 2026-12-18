# Arbora for Android: pop-up and Full, the differences

**Rule:** everything in Full (the tab view) must also be in the pop-up. Only the layout may differ.

This list holds every exception. Add a line whenever one appears. It was started on 2026-12-18 from the code of test build 0.9.10.4.

## 1. Exceptions: it works differently in the pop-up

| # | What | Full | Pop-up | Why | Status |
|---|---|---|---|---|---|
| E1 | Asking for the sync folder again while the "lost access" message is open | Any tap in Arbora asks | Only **Fix** asks | Vivaldi closes the pop-up when it shows its Allow message, so any tap could close it | Decided by the user, 2026-12-18 |
| E2 | Refresh (Synced tabs, Settings › Sync) while access is lost | Asks for the folder, then syncs | Doesn't ask. Says "Tap Fix" | Same reason as E1 | Follows from E1, to be confirmed by the user |
| E3 | Fix, when access to the sync folder is lost | Asks right there, then opens the small page in the background | Opens the small page with **Allow access**, then goes back to the tab you were on | Vivaldi closes the pop-up at its Allow message and doesn't keep the answer (phone log, 2026-12-17, 0.9.10.4) | Decided by the user, 2026-12-18. Asking worked on the phone in 0.9.10.5, but the access was lost when the page closed. Since 0.9.10.6 the page stays open: works on the phone |
| E4 | Choose sync folder | Asks right there, passphrase in Settings › Sync | Uses the same small page, with the passphrase there | Same reason as E3 | Same as E3 |

**The small page (`access.html`) stays open while sync is connected**, first in Vivaldi's tab bar. Vivaldi takes the folder access away about 5 seconds after the last Arbora tab closes, and the pop-up isn't a tab. The page isn't shown in Trees, counts or Closed tabs. Disconnect closes it. After Vivaldi restarts, Fix is needed once. Decided by the user, 2026-12-18.

## 2. Layout only

| # | What | Full | Pop-up |
|---|---|---|---|
| L1 | Size | The whole page | The size chosen in Settings › Appearance › Pop-up size. Vivaldi's limit is 800 × 600 |
| L2 | Third button of the bar | **Pop-up**, opens the pop-up | **Full**, opens the tab view and closes the pop-up |
| L3 | Wide screens (900 px or more) | Content centered, at most 1000 px wide | Not used |
| L4 | After the keyboard closes | Nothing needed | Arbora sets the pop-up's size again, because Vivaldi leaves it cut |

## 3. To check on the phone

The code is the same in both. These may still fail in the pop-up, because Vivaldi may close it when another window or tab comes up.

| # | What | What could go wrong in the pop-up |
|---|---|---|
| C2 | Import a session file | The file is chosen but nothing is imported |
| C3 | Change icon › Upload image | The image is chosen but the icon doesn't change |
| C4 | Line between Trees › Color › Other | The color isn't saved |
| C5 | Open all, and opening a Tree or folder with many tabs | The page opens the tabs one by one, so closing the pop-up stops it. The rest stay as saved tabs that are not open |
| C6 | Check for updates, when Vivaldi asks for GitHub access | The check doesn't continue after Allow |

When a line in part 3 is tested, remove it if it works, or move it to part 1 if it doesn't.
