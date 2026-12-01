# Storage Manager

A Pinokio app that discovers your storage drives, scans the real on-disk size of every installed app, and migrates apps to another drive using an automatic NTFS directory junction.

## What it does

- **Drive discovery** — lists every fixed/removable drive, its filesystem, total space and free space (Windows `Get-CimInstance Win32_LogicalDisk`).
- **App size scan** — recursively measures the physical size of each folder under `PINOKIO_HOME/api`, skipping junctions/symlinks so shared virtual-drive data is not double-counted.
- **Full app migration** — copies an app folder to `<drive>:\PinokioApps\<app>`, renames the original to `<app>.pinokio-backup`, and leaves a directory junction at the original path so the app keeps launching through the same Pinokio path.
- **Relocation awareness** — apps that are already junctions are shown as "relocated" and are excluded from migration. If the target drive is disconnected, the app is marked accordingly.
- **Link a manually moved app** — if you already moved an app folder to another drive yourself, enter its path and a name. A directory junction `PINOKIO_HOME/api/<name>` is created pointing at that folder. Nothing is copied or moved.

## How to use

1. Launch **Storage Manager** from the Pinokio home screen.
2. Wait for the app-size scan to finish (sizes fill in progressively).
3. Select an installed app on the right.
4. Pick a target drive.
5. Click **Move selected app**.
6. Monitor progress in the **Move application** panel.

When the migration finishes, verify the app still launches. The original copy is kept at
`C:\pinokio\api\<app>.pinokio-backup` — delete it to reclaim space once you are satisfied.

## Important notes

- **Windows only.** This launcher uses `robocopy` and `mklink /J`.
- **Stop the app first.** Migration is not blocked while the app is running; copy a stopped app to avoid locked-file errors.
- Keep the target drive connected before launching the app. Apps whose junction target is missing are shown as "drive disconnected".
- Apps that rely on internal junctions (virtual drives / shared models) keep those links pointing at their original locations; only the app's own files are moved.

## API

The server exposes a JSON API on `http://127.0.0.1:<port>` (the port is chosen automatically).

### Get state
```bash
curl http://127.0.0.1:<port>/api/state
```
Returns drives and installed apps with sizes.

### List migration jobs
```bash
curl http://127.0.0.1:<port>/api/jobs
```

### Start a migration
```bash
curl -X POST http://127.0.0.1:<port>/api/migrate \
  -H "Content-Type: application/json" \
  -d '{"app":"ComfyUI","drive":"E:"}'
```

### Link a manually moved app
Creates `PINOKIO_HOME/api/<name>` as a junction to an existing folder (the target must be an absolute path).
```bash
curl -X POST http://127.0.0.1:<port>/api/link \
  -H "Content-Type: application/json" \
  -d '{"name":"ComfyUI","target":"E:\\PinokioApps\\ComfyUI"}'
```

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
```
