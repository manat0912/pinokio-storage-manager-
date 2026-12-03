# Storage Manager

A Pinokio app that discovers your storage drives, scans the real on-disk size of every installed app, and migrates apps to another drive using an automatic NTFS directory junction.

## What it does

- **Drive discovery** — lists every fixed/removable drive, its filesystem, total space and free space (Windows `Get-CimInstance Win32_LogicalDisk`).
- **Drive speed checks** — **Scan speeds** measures sequential read and write speeds on detected drives, one at a time. Each check writes and reads a temporary sample of up to 32 MiB.
- **App size scan** — recursively measures the physical size of each folder under `PINOKIO_HOME/api`, skipping junctions/symlinks so shared virtual-drive data is not double-counted.
- **Full app migration** — copies an app folder to `<drive>:\PinokioApps\<app>`, renames the original to `<app>.pinokio-backup`, and leaves a directory junction at the original path so the app keeps launching through the same Pinokio path.
- **Relocation awareness** — apps that are already junctions are shown as "relocated" and are excluded from migration. If the target drive is disconnected, the app is marked accordingly.
- **Link a manually moved app** — if you already moved an app folder to another drive yourself, enter its path and a name. A directory junction `PINOKIO_HOME/api/<name>` is created pointing at that folder. Nothing is copied or moved.

## How to use

1. Launch **Storage Manager** from the Pinokio home screen.
2. Select an installed app on the right. You can start a move while sizes are still loading, or click **Scan speeds** to measure all detected drives first.
3. Pick a target drive.
4. Click **Move selected app**.
5. Follow the progress bar in the **Move application** panel. It estimates progress from bytes written and reaches 100% after the Pinokio junction is created.

When the migration finishes, verify the app still launches. The original copy is kept at
`C:\pinokio\api\<app>.pinokio-backup` — delete it to reclaim space once you are satisfied.

## Important notes

- **Windows only.** Transfers use multithreaded Robocopy. Size scans pause during a move so they do not compete for disk I/O.
- Storage Manager checks the source and destination before moving, reusing successful measurements for 30 minutes. Fast NVMe-to-NVMe moves keep the 16-worker path. Other moves use fewer workers and request a rate below the slower measured read or write speed. USB drives have lower ceilings. Short speed checks estimate throughput, while the requested rate leaves headroom for the sustained transfer.
- Drives that cannot be measured use a conservative default. If a test times out or reports a drive I/O error, the move stops before copying the app.
- **Stop the app first.** Migration is not blocked while the app is running; copy a stopped app to avoid locked-file errors.
- Keep the target drive connected before launching the app. Apps whose junction target is missing are shown as "drive disconnected".
- The copy preserves internal junctions and symbolic links. Shared files referenced by those links stay in place. The destination filesystem must support any links in the app.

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
