# Moving a Vivaldi session into Arbora

Version 0.3 · 2026-12-15

> **On Windows, you don't need this script.** Arbora can import a saved Vivaldi session itself: **Settings › Sessions › Import Vivaldi session** (steps in the [how-to guide](HOWTO.md#3-make-your-first-tree)). Use the script if you want an `.arbora` file you can keep or open elsewhere.

## What it does

The script turns a saved Vivaldi session into a file that Arbora can import. It only reads your Vivaldi files and never changes them.

| In Vivaldi | In Arbora |
| --- | --- |
| Window | Window |
| Workspace | Tree with the same name |
| Tabs outside any workspace | The default Tree (shown as **Dynamic** in the script's summary) |
| Tab stack | Folder, closed. It takes the stack's custom name, or the first tab's website |
| Custom tab title | Custom tab name |

Pinned status and back/forward history are not carried over. Web panels and pop-up windows are left out.

## What you need

- **Node.js 18.17 or newer.** Install the current LTS version from [nodejs.org](https://nodejs.org). No other packages are needed.
- **The script,** `vivaldi-to-arbora.mjs`, in a folder you can write to, such as Documents.
- **A saved Vivaldi session** (a `.bin` file).
- **Arbora,** with its session folder and passphrase already set up.

## Convert your session

1. In Vivaldi, open the menu and choose **File > Save Open Tabs as a Session** ([Vivaldi help](https://help.vivaldi.com/article/session-management/)). Give it a name, and include all windows and workspaces.
2. Open the folder that holds the script. Right-click an empty space and choose **Open in Terminal**.
3. Type this and press Enter:

    ```
    node vivaldi-to-arbora.mjs
    ```

4. When asked for the path, press **Enter** to use the newest saved session. To pick another one, right-click the `.bin` file, choose **Copy as path**, paste it and press Enter.
5. Check the summary. It lists each Tree with its number of tabs and folders.
6. **Copy the passphrase** shown on the last line. It is shown only once.

The new `.arbora` file is in the same folder as the script.

Saved sessions are normally in `%LOCALAPPDATA%\Vivaldi\User Data\Default\Sessions`. For another profile or a standalone install, give the full path. If you copy a `.bin` file elsewhere, copy `sessions.json` with it to keep the workspace names.

## Import into Arbora

1. In Arbora, open **Settings > Sessions**.
2. Choose **Import session** and pick the new `.arbora` file.
3. In the **Enter passphrase** box, paste the passphrase from the script and choose **Open**.
4. Find the session in the **Session Management** panel.

Arbora saves its own copy, locked with your usual passphrase. After checking the tabs, you can delete the converted file from the script's folder.

## If something goes wrong

| What you see | What to do |
| --- | --- |
| `node` is not recognized | Install Node.js, then open a new terminal window |
| `URL.canParse is not a function` | Update Node.js to 18.17 or newer |
| `Give the path of the Vivaldi session (.bin) file.` | The default sessions folder wasn't found. Run the script again with the file's path |
| `No saved session (.bin) in …` | Save a session in Vivaldi first |
| `No such file` | Check the path, or use **Copy as path** again |
| `Not a readable Vivaldi session file` | Pick a `.bin` file that Vivaldi saved |
| `No tabs found` | Choose a session that has normal tabs |
| `Warning: workspace names not found` | Put `sessions.json` next to the `.bin` file and run it again |
| You lost the passphrase | Run the script again. It makes a new file with a new passphrase |
