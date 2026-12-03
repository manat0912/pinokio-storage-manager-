import errno
import fcntl
import json
import os
import plistlib
import re
import stat
import subprocess
import sys
import time


def mount_path(value):
    return re.sub(r"\\([0-7]{3})", lambda match: chr(int(match[1], 8)), value)


def linux_mounts(lines):
    mounts = []
    for line in lines:
        fields, _, details = line.partition(" - ")
        left, right = fields.split(), details.split()
        if len(left) >= 6 and len(right) >= 2:
            mounts.append((mount_path(left[4]), mount_path(right[1]), right[0], left[0]))
    return mounts


def mac_mounts(output):
    mounts = []
    for line in output.splitlines():
        match = re.fullmatch(r"(.+?) on (.+) \(([^,()]+)[^()]*\)", line)
        if match:
            source, target, filesystem = match.groups()
            mounts.append((mount_path(target), source, filesystem, source))
    return mounts


def mounted_filesystems():
    if sys.platform == "darwin":
        return mac_mounts(subprocess.check_output(["/sbin/mount"], text=True))
    with open("/proc/self/mountinfo", encoding="utf-8", errors="surrogateescape") as table:
        return linux_mounts(table)


def disk_info(source):
    if sys.platform == "darwin":
        try:
            result = subprocess.check_output(
                ["/usr/sbin/diskutil", "info", "-plist", source],
                stderr=subprocess.DEVNULL, timeout=2,
            )
            info = plistlib.loads(result)
        except (OSError, ValueError, subprocess.SubprocessError):
            return "Unknown", None
        protocol = str(info.get("BusProtocol", "")).lower()
        if "usb" in protocol or "thunderbolt" in protocol or info.get("Internal") is False:
            bus = "USB"
        elif "nvme" in protocol or (info.get("SolidState") and protocol in ("pci-express", "apple fabric")):
            bus = "NVMe"
        else:
            bus = "Unknown"
        return bus, info.get("VolumeName")
    try:
        info = os.stat(source)
        if stat.S_ISBLK(info.st_mode):
            location = os.path.realpath(f"/sys/dev/block/{os.major(info.st_rdev)}:{os.minor(info.st_rdev)}")
            if re.search(r"/usb\d+/", location):
                return "USB", None
            if "/nvme/" in location:
                return "NVMe", None
            if re.search(r"/ata\d+/", location):
                return "SATA", None
    except OSError:
        pass
    return "Unknown", None


def discover(mounts):
    drives = {}
    for target, source, filesystem, identity in mounts:
        if not (source.startswith("/dev/") or filesystem == "zfs" or target == "/"):
            continue
        if target.startswith(("/boot/", "/snap/", "/private/var/vm")) or filesystem == "squashfs":
            continue
        if sys.platform == "darwin" and target.startswith("/System/Volumes/") and target != "/System/Volumes/Data":
            continue
        try:
            info = os.stat(target)
            space = os.statvfs(target)
            local_destination = os.path.join(target, "PinokioApps")
            writable = not (space.f_flag & os.ST_RDONLY) and (
                os.access(target, os.W_OK | os.X_OK) or os.access(local_destination, os.W_OK | os.X_OK)
            )
        except OSError:
            continue
        bus, label = disk_info(source)
        drives[target] = {
            "device": target, "volume": label or os.path.basename(target) or "System",
            "fs": filesystem, "size": space.f_blocks * space.f_frsize, "free": space.f_bavail * space.f_frsize,
            "volumeId": str(info.st_dev), "serial": identity, "bus": bus, "writable": bool(writable),
        }
    return list(drives.values())


def probe(filename):
    block_size = 1024 * 1024
    data = os.urandom(block_size)
    size = 0
    with open(filename, "xb", buffering=0) as sample:
        if sys.platform == "darwin":
            # F_NOCACHE from Darwin's sys/fcntl.h.
            fcntl.fcntl(sample.fileno(), 48, 1)
        started = time.monotonic()
        while size < 32 * block_size and time.monotonic() - started < 1.2:
            count = sample.write(data)
            if count != block_size:
                raise OSError(errno.EIO, "Incomplete speed test write")
            size += count
        os.fsync(sample.fileno())
        write_rate = round(size / (time.monotonic() - started))

    size_read = 0
    with open(filename, "rb", buffering=0) as sample:
        if sys.platform == "darwin":
            fcntl.fcntl(sample.fileno(), 48, 1)
        else:
            # Drop the probe file's cached pages after its writes have been flushed.
            os.posix_fadvise(sample.fileno(), 0, 0, os.POSIX_FADV_DONTNEED)
        started = time.monotonic()
        while size_read < size and time.monotonic() - started < 1.2:
            data = sample.read(block_size)
            if not data:
                raise OSError(errno.EIO, "Incomplete speed test read")
            size_read += len(data)
        read_rate = round(size_read / (time.monotonic() - started))
    return {"read": read_rate, "write": write_rate}


def main():
    operation = sys.argv[1]
    if operation == "probe":
        try:
            result = probe(sys.argv[2])
        except (OSError, AttributeError) as error:
            unavailable = getattr(error, "errno", None) in (
                errno.EACCES, errno.EPERM, errno.EINVAL, errno.ENOTSUP, errno.ENOSYS, errno.EROFS
            ) or isinstance(error, AttributeError)
            result = {"error": str(error), "unavailable": unavailable}
    else:
        mounts = mounted_filesystems()
        result = [mount[0] for mount in mounts] if operation == "mounts" else discover(mounts)
    print(json.dumps(result))


if __name__ == "__main__":
    main()
