const path = require("path")

// Pinokio keys running scripts and local variables by the app's Pinokio path,
// such as PINOKIO_HOME/api/Storage-Manager/start.js. When this app itself has
// been moved to another drive, Pinokio loads this file through a directory
// link and Node resolves that link, so `info.running()` / `info.local()` would
// look in the app's real folder instead. Resolve `start.js` through Pinokio's
// api folder so this menu keeps showing the Web UI after a move.
function runtime(kernel, info) {
  const dir = path.dirname(__filename)
  const root = kernel && typeof kernel.path === "function"
    ? kernel.path("api", path.basename(dir))
    : dir
  const script = path.resolve(root, "start.js")
  const direct = kernel && typeof kernel.status === "function" && typeof kernel.local === "function"
  if (direct) {
    try {
      return { running: kernel.status(script), local: kernel.local(script) || {} }
    } catch (error) {}
  }
  return { running: info.running("start.js"), local: info.local("start.js") || {} }
}

module.exports = {
  version: "8.0",
  title: "Storage Manager",
  description: "Discover drives, scan installed app sizes, and migrate apps to another drive with automatic directory junctions.",
  icon: "icon.png",
  menu: async (kernel, info) => {
    const state = runtime(kernel, info)
    if (state.running) {
      if (state.local.url) {
        return [{
          default: true,
          icon: "fa-solid fa-hard-drive",
          text: "Open Storage Manager",
          href: state.local.url,
        }, {
          icon: "fa-solid fa-terminal",
          text: "Terminal",
          href: "start.js",
        }]
      }
      return [{
        default: true,
        icon: "fa-solid fa-terminal",
        text: "Terminal",
        href: "start.js",
      }]
    }
    return [{
      default: true,
      icon: "fa-solid fa-hard-drive",
      text: "Open Storage Manager",
      href: "start.js",
    }]
  }
}
