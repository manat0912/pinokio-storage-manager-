module.exports = {
  version: "8.0",
  title: "Storage Manager",
  description: "Discover drives, scan installed app sizes, and migrate apps to another drive with automatic directory junctions.",
  icon: "icon.png",
  menu: async (kernel, info) => {
    let running = info.running("start.js")
    if (running) {
      let local = info.local("start.js")
      if (local && local.url) {
        return [{
          default: true,
          icon: "fa-solid fa-hard-drive",
          text: "Open Storage Manager",
          href: local.url,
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
