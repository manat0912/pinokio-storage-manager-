const fs = require("fs")
const path = require("path")

const apiDir = process.argv[2]
let names = []
try { names = JSON.parse(process.argv[3] || "[]") } catch (e) { names = [] }

function dirSize(dir) {
  let total = 0
  let count = 0
  let largestFile = 0
  let archiveBytes = 1024
  const hardLinks = new Set()
  const stack = [dir]
  while (stack.length) {
    const p = stack.pop()
    let entries
    try { entries = fs.readdirSync(p, { withFileTypes: true }) } catch (e) { continue }
    for (const ent of entries) {
      // Allow for one archive record and a typical PAX metadata record.
      archiveBytes += 1024
      const full = path.join(p, ent.name)
      if (ent.isSymbolicLink()) continue
      if (ent.isDirectory()) stack.push(full)
      else if (ent.isFile()) {
        try {
          const stats = fs.lstatSync(full)
          const size = stats.size
          total += size
          count++
          largestFile = Math.max(largestFile, size)
          if (stats.nlink > 1) {
            const identity = stats.dev + ":" + stats.ino
            if (hardLinks.has(identity)) continue
            hardLinks.add(identity)
          }
          archiveBytes += Math.ceil(size / 512) * 512
        } catch (e) {}
      }
    }
  }
  return { size: total, fileCount: count, largestFile, archiveBytes }
}

for (const name of names) {
  const full = path.join(apiDir, name)
  let size = 0
  let fileCount = 0
  let largestFile = 0
  let archiveBytes = 0
  let error = null
  try {
    const st = fs.lstatSync(full)
    if (st.isSymbolicLink()) {
      error = "junction"
    } else if (st.isDirectory()) {
      const r = dirSize(full)
      size = r.size
      fileCount = r.fileCount
      largestFile = r.largestFile
      archiveBytes = r.archiveBytes
    }
  } catch (e) {
    error = String(e)
  }
  process.stdout.write(JSON.stringify({ name, size, fileCount, largestFile, archiveBytes, error }) + "\n")
}
