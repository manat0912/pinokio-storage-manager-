const fs = require("fs").promises
const path = require("path")

async function verifyCopy(source, destination, timeTolerance, allowExtra = false) {
  const pending = [[source, destination]]
  while (pending.length) {
    const [from, to] = pending.pop()
    const [original, copied] = await Promise.all([
      fs.readdir(from, { withFileTypes: true }),
      fs.readdir(to, { withFileTypes: true }),
    ])
    const byName = new Map(copied.map(entry => [entry.name, entry]))
    if (!allowExtra && original.length !== copied.length) {
      throw new Error("Folder contents differ at " + (path.relative(source, from) || "."))
    }

    // Use small batches so metadata verification does not overload USB drives.
    for (let offset = 0; offset < original.length; offset += 8) {
      await Promise.all(original.slice(offset, offset + 8).map(async entry => {
        const match = byName.get(entry.name)
        const oldPath = path.join(from, entry.name)
        const newPath = path.join(to, entry.name)
        if (match) {
          if (entry.isDirectory() && match.isDirectory()) {
            if (process.platform !== "win32") {
              const [oldDir, newDir] = await Promise.all([fs.lstat(oldPath), fs.lstat(newPath)])
              if ((oldDir.mode & 0o7777) !== (newDir.mode & 0o7777)) {
                throw new Error("Directory permissions differ at " + path.relative(source, oldPath))
              }
            }
            pending.push([oldPath, newPath])
            return
          }
          if (entry.isSymbolicLink() && match.isSymbolicLink()) {
            const [originalLink, copiedLink] = await Promise.all([fs.readlink(oldPath), fs.readlink(newPath)])
            if (originalLink === copiedLink) return
          }
          if (entry.isFile() && match.isFile()) {
            const [originalFile, copiedFile] = await Promise.all([fs.lstat(oldPath), fs.lstat(newPath)])
            const permissionsMatch = process.platform === "win32" ||
              (originalFile.mode & 0o7777) === (copiedFile.mode & 0o7777)
            if (permissionsMatch && originalFile.isFile() && copiedFile.isFile() && originalFile.size === copiedFile.size &&
                Math.abs(originalFile.mtimeMs - copiedFile.mtimeMs) <= timeTolerance) return
          }
        }
        throw new Error("Copied entry differs at " + path.relative(source, oldPath))
      }))
    }
  }
}

module.exports = { verifyCopy }
