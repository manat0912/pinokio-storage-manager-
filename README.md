# Storage Manager

A Pinokio app for freeing space on your main drive. It moves installed apps to another local volume and leaves a link at the original location in `PINOKIO_HOME/api` so you can keep launching them from Pinokio.

## Platform support

| Platform | Example destination | Link at the original app path |
| --- | --- | --- |
| Windows | `E:\PinokioApps\ComfyUI` | Directory junction |
| macOS | `/Volumes/Apps/PinokioApps/ComfyUI` | Symbolic link |
| Linux | `/mnt/apps/PinokioApps/ComfyUI` | Symbolic link |

Windows uses PowerShell and Robocopy. macOS uses Python 3 and the system BSD tar. Linux uses Python 3 and GNU tar. Pinokio supplies Node.js and Python. For a standalone run, use Node.js 20 or later and run `node app/server.js --port 42091` from the Storage Manager checkout inside `PINOKIO_HOME/api`.

On macOS and Linux the destination must be mounted and writable by the account running Pinokio. That account needs write access to the mount root or its existing `PinokioApps` directory. Use a filesystem that supports the app's links and permissions, such as APFS on macOS or ext4 on Linux.

## How to use

1. Launch **Storage Manager** from the Pinokio home screen.
2. Stop the installed app you want to move, then select it in **Installed applications**.
3. Select a different drive or mounted volume and click **Move selected app**.
4. Follow the **Move application** progress bar. The app stays accessible from its original Pinokio entry after the move. Keep the destination connected when using the moved app.
5. If an app was moved before this version, or its **Open Web UI** entry is missing, click **Repair Web UI Activation** on its row. If the report says no URL was captured, start the app once from Pinokio and run it again.

## Transfer and recovery features

- **Drive and app scans.** The drive list shows capacity, free space, and filesystem. App sizes are calculated without following links, so shared models outside the app are excluded from its total. Background size scans pause during a move.
- **Scan speeds.** Run short sequential read and write tests on available volumes, one at a time. Each uses a temporary sample of up to 32 MiB. If you skip the scan, Storage Manager measures the source and destination when you move an app. Successful measurements are reused for 30 minutes.
- **Automatic speed tuning.** Fast NVMe transfers use the full-speed path, with 16 Robocopy workers on Windows. Other transfers aim below the slower of the source read and destination write measurements, with lower ceilings for USB. A conservative default applies when the speed is unavailable. A probe timeout or drive I/O error stops the move before copying.
- **Progress and verification.** Windows estimates copy progress from bytes written. macOS and Linux estimate it from archive bytes streamed. Storage Manager compares directory entries, file sizes, modification times, and link targets. It also checks file and directory permissions on macOS and Linux. The progress bar reaches 100% after the link is verified and the temporary backup is removed.
- **Automatic backup cleanup.** The original is temporarily renamed inside `PINOKIO_HOME/api`. Once the link resolves to the verified copy, Storage Manager removes the backup created by that move and frees the space.
- **Retry transfer and Retry cleanup.** A failed copy or verification leaves the original available. After fixing the reported issue, use **Retry transfer** to start the move again. If the app moved and backup removal failed, **Retry cleanup** checks the remaining backup against the destination and continues cleanup. Retry buttons are available for jobs in the current Storage Manager session.
- **Link a manually moved app.** Enter the absolute path of an existing app folder and its Pinokio app name. Storage Manager creates a launch link without moving files. Relocated apps are marked as linked, and a missing target is shown as disconnected.
- **Automatic firewall acceptance (Windows).** After a move or manual link, Storage Manager scans the relocated app for its interpreters (`python.exe`, `pythonw.exe`, `node.exe`) and reads each virtual environment's `pyvenv.cfg` to find the base interpreter it launches, such as Pinokio's bundled Python or a uv-managed CPython. Windows keys firewall rules by executable path, so a relocated interpreter would otherwise be treated as a brand-new program and silently blocked or prompted, which makes the app's web URL appear broken in Pinokio. Because the app is launched through its original Pinokio path, rules are added for both the new physical path and that linked path, so a rule matches whichever path Windows reports. Real-time protection would also walk the whole virtual environment the first time it is read from the new drive, which makes that first launch slow, so the app folder and its interpreters are excluded from Windows Defender scanning in the same step. Everything needs administrator rights, so Storage Manager asks for approval once per app and applies every rule and exclusion in that single elevated step; if you dismiss the prompt, it reports what was skipped and the transfer still succeeds. These settings persist, so later launches need no prompt. For an app moved earlier, or one whose prompt was dismissed, use **Allow firewall** on its row under **Installed applications**: it changes only what is missing and asks for nothing when everything is already allowed.
- **Running apps are protected.** Before copying, Storage Manager checks for processes running from the app folder or naming a file inside it. If it finds any, the move stops with the process names instead of copying a live install, which would leave locked files and a Pinokio shell pointed at the old folder. Close the app and its terminal, then start the move again.
- **Web URL is preserved.** Because the app keeps its original Pinokio path through the directory link (`PINOKIO_HOME/api/<name>`), the app launches from the same path as before and Pinokio captures the same web URL. No ports or URLs are rewritten during a move.
- **Web UI activation after a move.** Pinokio records a running script's variables under the app's Pinokio path, such as `PINOKIO_HOME/api/<name>/start.js`. Node resolves the directory link when it loads the launcher, so the launcher's own `info.running()` and `info.local()` look in the app's real folder on the other drive instead. The app keeps running and its URL stays reachable, but Pinokio never shows the **Open Web UI** entry. A move therefore keeps the original launcher as `pinokio.relocated-original.js` and, for a launcher that reads its state through `info.*`, installs a small launcher in its place that resolves the same state through the Pinokio path. Use **Repair Web UI Activation** on an app that was moved before this existed; **Undo launcher change** puts the original file back.
- **Repair Web UI Activation.** For one relocated app, this checks the link, the registered URL, whether the URL belongs to that app, and the menu Pinokio renders, then adapts the launcher and asks Pinokio to open that URL in its browser surface. It reports every check, never restarts the app, and only changes what is missing. Run it after reconnecting a drive or after a Pinokio update. Launchers that do not use Pinokio's `info.running()` / `info.local()` helpers, such as one that exports a function and resolves paths itself, are left untouched and the report says so. If Pinokio never captured a URL for a running app, the report asks for one restart from Pinokio, because Pinokio only registers that value while a launcher runs.

## API

The server exposes a JSON API on `http://127.0.0.1:<port>` (the port is chosen automatically).

### Get state
```bash
curl http://127.0.0.1:<port>/api/state
```
Returns drives and installed apps with sizes.

### Scan drive speeds
```bash
curl -X POST -H 'Content-Type: application/json' http://127.0.0.1:<port>/api/drive-scan
```

Poll `/api/state` for `driveScanActive` and each drive's `speed` result. Rates are in bytes per second.

### List migration jobs
```bash
curl http://127.0.0.1:<port>/api/jobs
```

### Start a migration

Use a connected drive letter on Windows, or use a mount path from `/api/state` on macOS and Linux.

```bash
curl -X POST http://127.0.0.1:<port>/api/migrate \
  -H "Content-Type: application/json" \
  -d '{"app":"ComfyUI","drive":"E:"}'

curl -X POST http://127.0.0.1:<port>/api/migrate \
  -H "Content-Type: application/json" \
  -d '{"app":"ComfyUI","drive":"/Volumes/Apps"}'
```

### Retry a failed migration
```bash
curl -X POST -H 'Content-Type: application/json' \
  http://127.0.0.1:<port>/api/jobs/job-1/retry
```

### Link a manually moved app
Creates `PINOKIO_HOME/api/<name>` as a link to an existing folder. Use an absolute path.
```bash
curl -X POST http://127.0.0.1:<port>/api/link \
  -H "Content-Type: application/json" \
  -d '{"name":"ComfyUI","target":"E:\\PinokioApps\\ComfyUI"}'
```

### Allow a relocated app's new paths (Windows)
Adds only the firewall rules and Microsoft Defender scan exclusions that are missing. When something is missing it asks for administrator approval once; when everything is already in place it changes nothing and asks for nothing.
```bash
curl -X POST http://127.0.0.1:<port>/api/firewall \
  -H "Content-Type: application/json" \
  -d '{"app":"ComfyUI"}'
```

### Repair an app's Web UI activation
The repair keeps the app running: it resolves the link, verifies the URL, adapts the launcher so Pinokio can read the app's runtime state, and opens the URL in Pinokio's own browser surface. `action` is `repair`, `diagnose` (change nothing; also the default when `action` is omitted) or `restore` (put the original launcher back). Send `"activate": false` to skip opening the Web UI.
```bash
curl -X POST http://127.0.0.1:<port>/api/webui \
  -H "Content-Type: application/json" \
  -d '{"app":"ComfyUI","action":"repair"}'
```

The response contains a `status` (`ready`, `needs-repair`, `needs-start`, `needs-restart` or `failed`), a `message`, the `url` that was verified, an `opened` flag for the open request, and a `steps` array with each check and repair. `needs-start` means the app is not running, `needs-restart` means it is running but Pinokio has no URL for it, so one restart from Pinokio is needed; in both cases the launcher is still adapted for the next start. `needs-repair` means a diagnose found the launcher still unadapted. `ready` means the checks finished; the message says whether Pinokio's menu already lists the URL or a reload is still needed. The open request is best effort, because Pinokio may fall back to the system browser.

### JavaScript example
```js
const state = await fetch("http://127.0.0.1:<port>/api/state").then(r => r.json())
console.log(state.drives, state.apps)

await fetch("http://127.0.0.1:<port>/api/migrate", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ app: "ComfyUI", drive: "E:" })
})
```

### Python example
```python
import requests
s = requests.get("http://127.0.0.1:<port>/api/state").json()
print(s["drives"], s["apps"])

requests.post("http://127.0.0.1:<port>/api/migrate",
              json={"app": "ComfyUI", "drive": "E:"})

repair = requests.post("http://127.0.0.1:<port>/api/webui",
                       json={"app": "ComfyUI", "action": "repair"}).json()
print(repair["status"], repair["message"])
```
