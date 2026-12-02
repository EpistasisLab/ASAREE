"""Container storage preparation preserves private files and external boundaries."""

import importlib.util
import os
import stat
import subprocess
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("container_storage", ROOT / "scripts/prepare-container-storage.py")
storage = importlib.util.module_from_spec(spec)
spec.loader.exec_module(storage)


def observe_repairs(monkeypatch):
    repaired = []
    monkeypatch.setattr(
        storage.os, "fchown", lambda fd, uid, gid: repaired.append(Path(os.readlink(f"/proc/self/fd/{fd}")))
    )
    return repaired


def test_repairs_nested_private_files_without_following_links(tmp_path, monkeypatch):
    root = tmp_path / "data"
    private = root / "scratch/private"
    private.mkdir(parents=True, mode=0o700)
    asset = private / "asset.bin"
    asset.write_bytes(b"\x00\xffExact\r\n")
    asset.chmod(0o600)
    outside = tmp_path / "outside"
    outside.mkdir()
    external = outside / "keep.bin"
    external.write_bytes(b"outside")
    (root / "external").symlink_to(outside, target_is_directory=True)
    (root / "external-file").symlink_to(external)
    (root / "missing").symlink_to(tmp_path / "absent")
    repaired = observe_repairs(monkeypatch)
    storage.prepare_storage(root, os.getuid() + 1, os.getgid() + 1, set())
    assert set(repaired) == {root, root / "scratch", private, asset}
    assert asset.read_bytes() == b"\x00\xffExact\r\n"
    assert stat.S_IMODE(private.stat().st_mode) == 0o700
    assert stat.S_IMODE(asset.stat().st_mode) == 0o600
    assert external.read_bytes() == b"outside"


def test_skips_nested_mounts_and_is_idempotent_for_matching_ownership(tmp_path, monkeypatch):
    root = tmp_path / "data"
    external = root / "external-bundles"
    external.mkdir(parents=True)
    (external / "keep").write_text("outside")
    repaired = observe_repairs(monkeypatch)
    storage.prepare_storage(root, os.getuid(), os.getgid(), {external})
    assert repaired == []
    storage.prepare_storage(root, os.getuid() + 1, os.getgid() + 1, {external})
    assert repaired == [root]


def test_refuses_root_symlinks_and_external_hardlinks(tmp_path, monkeypatch):
    outside = tmp_path / "outside"
    outside.mkdir()
    root = tmp_path / "data"
    root.symlink_to(outside, target_is_directory=True)
    with pytest.raises(OSError):
        storage.prepare_storage(root, os.getuid() + 1, os.getgid() + 1, set())
    root.unlink()
    root.mkdir()
    external = outside / "keep"
    external.write_text("untouched")
    os.link(external, root / "hardlink")
    repaired = observe_repairs(monkeypatch)
    with pytest.raises(OSError, match="multiply-linked"):
        storage.prepare_storage(root, os.getuid() + 1, os.getgid() + 1, set())
    assert external not in repaired and root / "hardlink" not in repaired
    assert external.read_text() == "untouched"


def test_file_replaced_with_symlink_cannot_escape_repair(tmp_path, monkeypatch):
    root = tmp_path / "data"
    root.mkdir()
    victim = root / "victim"
    victim.write_text("old")
    outside = tmp_path / "outside"
    outside.write_text("untouched")
    original = os.open

    def replace_before_open(path, flags, *args, **kwargs):
        if path == "victim":
            victim.unlink()
            victim.symlink_to(outside)
        return original(path, flags, *args, **kwargs)

    repaired = observe_repairs(monkeypatch)
    monkeypatch.setattr(storage.os, "open", replace_before_open)
    with pytest.raises(OSError):
        storage.prepare_storage(root, os.getuid() + 1, os.getgid() + 1, set())
    assert outside not in repaired
    assert outside.read_text() == "untouched"


def test_mountinfo_decodes_spaces(monkeypatch):
    monkeypatch.setattr(Path, "read_text", lambda self: "1 2 0:1 / /app/data/external\\040bundle rw - tmpfs tmpfs rw")
    assert storage.mounted_paths() == {Path("/app/data/external bundle")}


@pytest.mark.parametrize("overrides,expected", [
    ({}, "4311:4312"),
    ({"ASAREE_UID": "5321", "ASAREE_GID": "5322"}, "5321:5322"),
    ({"OWNER_UID": "0", "OWNER_GID": "0"}, "1000:1000"),
    ({"HOME": "/custom/home"}, "4311:4312"),
    ({"ASAREE_EXEC_ONLY": "1"}, "4311:4312"),
])
def test_launcher_infers_identity_and_executes_command(tmp_path, overrides, expected):
    owner = tmp_path / "owner"
    owner.touch()
    commands = {
        "id": "printf 0",
        "stat": 'if [ "$2" = %u ]; then printf "%s" "$OWNER_UID"; else printf "%s" "$OWNER_GID"; fi',
        "mkdir": "exit 0",
        "chown": "exit 0",
        "groupmod": "exit 0",
        "usermod": "exit 0",
        "gosu": 'printf "%s\\n" "$1"; shift; unset HOME; exec "$@"',
    }
    for name, body in commands.items():
        if overrides.get("ASAREE_EXEC_ONLY") == "1" and name in {"mkdir", "chown", "groupmod", "usermod"}:
            body = "exit 99"
        command = tmp_path / name
        command.write_text(f"#!/bin/sh\n{body}\n")
        command.chmod(0o755)
    env = {
        "PATH": str(tmp_path), "ASAREE_OWNER_FILE": str(owner),
        "OWNER_UID": "4311", "OWNER_GID": "4312", **overrides,
    }
    result = subprocess.run(
        ["/bin/sh", str(ROOT / "scripts/container-entrypoint.sh"),
         "/bin/sh", "-c", 'printf "executed\\n%s\\n" "$HOME"'],
        env=env, capture_output=True, text=True, check=True,
    )
    assert result.stdout.splitlines() == [expected, "executed", overrides.get("HOME", "/home/asaree")]


def test_direct_nonroot_image_use_does_not_attempt_privileged_setup(tmp_path):
    command = tmp_path / "id"
    command.write_text("#!/bin/sh\nprintf 501\n")
    command.chmod(0o755)
    result = subprocess.run(
        ["/bin/sh", str(ROOT / "scripts/container-entrypoint.sh"), "/bin/echo", "executed"],
        env={"PATH": str(tmp_path)}, check=True, capture_output=True, text=True,
    )
    assert result.stdout == "executed\n"


def test_cli_cannot_be_used_to_repair_database_storage(monkeypatch):
    monkeypatch.setattr("sys.argv", ["prepare", "--uid", "1001", "--gid", "1001", "/var/lib/postgresql/data"])
    monkeypatch.setattr(storage, "mounted_paths", lambda: pytest.fail("Must reject before inspecting storage."))
    with pytest.raises(SystemExit) as error:
        storage.main()
    assert error.value.code == 2


@pytest.mark.parametrize("identifier", ["0", "-1", "root", "1;echo unsafe", "2147483648"])
def test_launcher_rejects_invalid_explicit_identity(tmp_path, identifier):
    command = tmp_path / "id"
    command.write_text("#!/bin/sh\nprintf 0\n")
    command.chmod(0o755)
    result = subprocess.run(
        ["/bin/sh", str(ROOT / "scripts/container-entrypoint.sh"), "/bin/echo", "executed"],
        env={"PATH": str(tmp_path), "ASAREE_UID": identifier, "ASAREE_OWNER_FILE": "/absent"},
        capture_output=True, text=True,
    )
    assert result.returncode != 0
    assert "executed" not in result.stdout
    assert "ASAREE_UID" in result.stderr


def test_compose_orders_storage_before_backup_and_keeps_database_separate():
    compose = yaml.safe_load((ROOT / "compose.yml").read_text())
    services = compose["services"]
    assert services["db-backup"]["depends_on"]["asaree-storage-init"]["condition"] == "service_completed_successfully"
    mounts = services["asaree-storage-init"]["volumes"]
    assert "./data:/app/data" in mounts and "./backups:/app/backups" in mounts
    assert not any("postgres" in mount for mount in mounts)
    assert "./LICENSE:/run/asaree/checkout-owner:ro" in mounts
    assert services["asaree-app"]["healthcheck"]["test"][:4] == [
        "CMD", "env", "ASAREE_EXEC_ONLY=1", "asaree-entrypoint",
    ]
    assert services["asaree-migrate"]["command"] == ["upgrade"]
    assert services["asaree-migrate"]["entrypoint"] == ["asaree-entrypoint", "python", "-m", "asaree.migrations"]
    assert services["motoro-migrate"]["command"][0] == "deploy"
    assert services["motoro-migrate"]["entrypoint"] == ["asaree-entrypoint", "python", "-m", "motoro.migrations"]
