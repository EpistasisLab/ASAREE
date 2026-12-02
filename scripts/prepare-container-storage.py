"""Prepare only ASAREE's application mounts, without following external links."""

import argparse
import os
import re
import stat
import sys
from pathlib import Path


def mounted_paths() -> set[Path]:
    """Include bind mounts, which a device-number check alone cannot detect."""
    text = Path("/proc/self/mountinfo").read_text()
    return {
        Path(re.sub(r"\\([0-7]{3})", lambda match: chr(int(match[1], 8)), line.split()[4]))
        for line in text.splitlines()
    }


def prepare_storage(root: Path, uid: int, gid: int, mounts: set[Path]) -> int:
    """Repair ownership through directory descriptors; preserve bytes and modes."""
    root = root.absolute()
    root.mkdir(parents=True, exist_ok=True)
    repaired = 0
    root_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        device = os.fstat(root_fd).st_dev
        def fail(error: OSError) -> None:
            raise error

        for relative, directories, files, directory_fd in os.fwalk(
            ".", dir_fd=root_fd, follow_symlinks=False, onerror=fail,
        ):
            directory = root / relative
            info = os.fstat(directory_fd)
            if (info.st_uid, info.st_gid) != (uid, gid):
                os.fchown(directory_fd, uid, gid)
                repaired += 1
            # Neither separate filesystem mounts nor nested bind mounts belong
            # to this preparer. Their owners manage their own permissions.
            directories[:] = [
                name for name in directories
                if directory / name not in mounts
                and os.stat(name, dir_fd=directory_fd, follow_symlinks=False).st_dev == device
            ]
            for name in files:
                info = os.stat(name, dir_fd=directory_fd, follow_symlinks=False)
                if not stat.S_ISREG(info.st_mode) or directory / name in mounts or info.st_dev != device:
                    continue
                if (info.st_uid, info.st_gid) != (uid, gid):
                    file_fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory_fd)
                    try:
                        current = os.fstat(file_fd)
                        if not stat.S_ISREG(current.st_mode) or current.st_dev != device or current.st_nlink != 1:
                            raise OSError(
                                f"Refusing ownership repair of a special or multiply-linked file: {directory / name}"
                            )
                        os.fchown(file_fd, uid, gid)
                        repaired += 1
                    finally:
                        os.close(file_fd)
    finally:
        os.close(root_fd)
    return repaired


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--uid", required=True, type=int)
    parser.add_argument("--gid", required=True, type=int)
    parser.add_argument("roots", nargs="+", type=Path)
    args = parser.parse_args()
    if set(args.roots) != {Path("/app/data"), Path("/app/backups")}:
        parser.error("Only the application data and backup mounts may be prepared.")
    if not (0 < args.uid <= 2147483647 and 0 < args.gid <= 2147483647):
        parser.error("Storage ownership requires positive, non-root UID/GID values.")
    try:
        mounts = mounted_paths()
        for root in args.roots:
            count = prepare_storage(root, args.uid, args.gid, mounts)
            print(f"Prepared {root} for {args.uid}:{args.gid}; repaired ownership on {count} entries.", flush=True)
    except OSError as exc:
        print(f"ASAREE storage preparation failed: {exc}. Check that application storage is writable.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
