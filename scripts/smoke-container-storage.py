"""Build the real images and test Compose storage using disposable mounts only."""

import copy
import json
import os
import subprocess
import tempfile
import time
import uuid
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]


def run(command: list[str], *, capture: bool = False, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(
        command, check=check, text=True, capture_output=capture,
        env={**os.environ, "GH_TOKEN": ""},
    )


def main() -> None:
    project = f"asaree-storage-smoke-{uuid.uuid4().hex[:10]}"
    backend = f"{project}-backend"
    frontend = f"{project}-frontend"
    with tempfile.TemporaryDirectory(prefix=f"{project}-") as temporary:
        work = Path(temporary)
        owner = work / "owner"
        owner.write_text("Ownership marker; contains no credentials.\n")
        definition = yaml.safe_load((ROOT / "compose.yml").read_text())
        definition["volumes"] = {"postgres_data": {}, "frontend_dependencies": {}}
        for name, service in definition["services"].items():
            service.pop("container_name", None)
            service["env_file"] = []
            if "build" in service:
                service["image"] = frontend if name == "asaree-frontend" else backend
                build = service["build"] = dict(service["build"])
                build["context"] = str(ROOT)
                if "additional_contexts" in build:
                    build["additional_contexts"] = {"gitdir": str(ROOT / ".git")}
                environment = service["environment"] = dict(service.get("environment", {}))
                environment.update(ASAREE_UID="", ASAREE_GID="")
                if "ASAREE_DATA_ROOT" in environment:
                    environment["ASAREE_DATA_ROOT"] = "/app/data"
                if "ASAREE_OKF_BUNDLE_ROOT" in environment:
                    environment["ASAREE_OKF_BUNDLE_ROOT"] = "/app/data/external-bundles"
            volumes = []
            for mount in service.get("volumes", []):
                if mount == "/app/node_modules":
                    volumes.append("frontend_dependencies:/app/node_modules")
                    continue
                source, target, *mode = mount.split(":")
                replacements = {
                    "./data": str(work / "data"), "./backups": str(work / "backups"),
                    "./LICENSE": str(owner), "./frontend": str(ROOT / "frontend"),
                }
                volumes.append(":".join([replacements.get(source, source), target, *mode]))
            service["volumes"] = volumes
        # A real nested bind mount and external symlink target must retain their
        # own ownership. Neither belongs to the managed application's storage.
        external = work / "external"
        external.mkdir()
        definition["services"]["asaree-storage-init"]["volumes"].extend([
            f"{external}:/external:ro", f"{external}:/app/data/external-bundles:ro",
        ])
        config = work / "compose.yml"

        def save() -> None:
            config.write_text(yaml.safe_dump(definition))

        def compose(*arguments: str, capture: bool = False, check: bool = True) -> subprocess.CompletedProcess:
            return run(
                ["docker", "compose", "--project-name", project, "--file", str(config), *arguments],
                capture=capture, check=check,
            )

        def fixture(code: str, *, check: bool = True) -> subprocess.CompletedProcess:
            return run([
                "docker", "run", "--rm", "--user", "0:0", "--entrypoint", "python",
                "--mount", f"type=bind,source={work},target=/fixture", backend, "-c", code,
            ], capture=True, check=check)

        save()
        built = False
        try:
            compose("build", "asaree-app", "asaree-frontend")
            built = True
            # Normal host ownership, including a non-default GitHub runner UID.
            uid, gid = os.getuid(), os.getgid()
            assert uid > 0 and gid > 0, "Run this smoke test as an ordinary host user."
            compose("run", "--rm", "--no-deps", "asaree-storage-init")
            for name, destination in [
                ("asaree-app", "/app/data"), ("asaree-worker", "/app/data"),
                ("asaree-results-worker", "/app/data"), ("db-backup", "/app/backups"),
                ("asaree-migrate", None), ("motoro-migrate", None), ("asaree-tests", None),
            ]:
                probe = (
                    "import os,pathlib,pwd; "
                    f"assert (os.getuid(),os.getgid())==({uid},{gid}); "
                    "home=pathlib.Path.home(); assert str(home)=='/home/asaree'; "
                    "assert pwd.getpwuid(os.getuid()).pw_dir==str(home); "
                    "(home/'smoke').write_text('home writable'); "
                )
                if destination:
                    probe += (
                        f"p=pathlib.Path('{destination}/{name}.bin'); "
                        "p.write_bytes(b'private'); p.chmod(0o600)"
                    )
                options = (
                    ["--entrypoint", "asaree-entrypoint"] if definition["services"][name].get("entrypoint") else []
                )
                compose("run", "--rm", "--no-deps", *options, name, "python", "-c", probe)
                if destination:
                    path = work / ("backups" if destination.endswith("backups") else "data") / f"{name}.bin"
                    assert path.read_bytes() == b"private", "Host must retain access to private application files."
            for name in ("db-backup", "motoro-migrate", "asaree-migrate"):
                compose("run", "--rm", "--no-deps", name, "--help")

            # Simulate the previous root-writing release, retaining exact bytes
            # and 0700/0600 permissions. Source/external files stay out of scope.
            fixture(
                "import os,pathlib; "
                "p=pathlib.Path('/fixture/data/scratch/private'); p.mkdir(parents=True,exist_ok=True); "
                "p.chmod(0o700); (p/'asset').write_bytes(b'\\x00\\xffExact\\r\\n'); (p/'asset').chmod(0o600); "
                "outside=pathlib.Path('/fixture/external/keep'); outside.write_bytes(b'external'); "
                "outside.chmod(0o600); "
                "pathlib.Path('/fixture/data/external-link').symlink_to('/external/keep')"
            )
            compose("run", "--rm", "--no-deps", "asaree-storage-init")
            private = work / "data/scratch/private"
            assert private.stat().st_uid == uid and private.stat().st_gid == gid
            assert private.stat().st_mode & 0o777 == 0o700
            assert (private / "asset").read_bytes() == b"\x00\xffExact\r\n"
            assert (private / "asset").stat().st_mode & 0o777 == 0o600
            assert json.loads(fixture(
                "import json,pathlib; p=pathlib.Path('/fixture/external/keep'); "
                "print(json.dumps([p.stat().st_uid,p.stat().st_gid,p.read_text()]))"
            ).stdout) == [0, 0, "external"]
            again = compose("run", "--rm", "--no-deps", "asaree-storage-init", capture=True)
            assert "repaired ownership on 0 entries" in again.stdout

            # Retained root-owned dependencies must remain read-only; the real
            # Vite server must start as the inferred user and write cache in /tmp.
            compose("run", "--rm", "--no-deps", "--user", "0:0", "--entrypoint", "node", "asaree-frontend", "-e",
                    "const fs=require('fs'); const p='/app/node_modules/.vite-temp'; "
                    "fs.mkdirSync(p,{recursive:true}); fs.chownSync(p,0,0); fs.chmodSync(p,0o500); "
                    "fs.chownSync('/app/node_modules',0,0); fs.chmodSync('/app/node_modules',0o555)")
            container = compose("run", "--detach", "--no-deps", "asaree-frontend", capture=True).stdout.strip()
            try:
                deadline = time.monotonic() + 90
                while True:
                    ready = run(["docker", "exec", container, "node", "-e",
                                 "fetch('http://127.0.0.1:5173').then(r=>{if(!r.ok||"
                                 "!require('fs').existsSync('/tmp/asaree-vite'))process.exit(1)})"
                                 ".catch(()=>process.exit(1))"], capture=True, check=False)
                    if ready.returncode == 0:
                        break
                    if time.monotonic() >= deadline:
                        run(["docker", "logs", container], check=False)
                        raise RuntimeError("Vite did not become ready under the inferred non-root identity.")
                    time.sleep(1)
                run(["docker", "exec", container, "node", "-e",
                     "const fs=require('fs'),assert=require('assert'); "
                     f"assert.match(fs.readFileSync('/proc/1/status','utf8'),/^Uid:\\s+{uid}\\s+{uid}\\s/m); "
                     "assert.equal(fs.statSync('/app/node_modules/.vite-temp').mode&0o777,0o500); "
                     f"assert.equal(fs.statSync('/tmp/asaree-vite').uid,{uid})"])
            finally:
                run(["docker", "rm", "--force", container], check=False)

            # Exercise a real `up` upgrade, including old root workers which
            # write their final private file during graceful shutdown.
            complete = definition
            selected = ("asaree-app", "asaree-worker")
            definition = {
                **complete,
                "services": {
                    name: copy.deepcopy(complete["services"][name])
                    for name in (*selected, "asaree-storage-init")
                },
            }
            old_writer = """
import os, pathlib, signal, sys, time
p = pathlib.Path('/app/data/legacy-' + os.environ['SMOKE_ROLE'])
p.write_bytes(b'root-start'); p.chmod(0o600)
def stop(*_):
    time.sleep(2)
    p.write_bytes(b'root-final'); p.chmod(0o600)
    sys.exit(0)
signal.signal(signal.SIGTERM, stop)
while True:
    time.sleep(0.1)
"""
            for name in selected:
                service = definition["services"][name]
                service.update(entrypoint=["python", "-c", old_writer], command=[], depends_on={},
                               healthcheck={"disable": True}, restart="no", stop_grace_period="10s")
                service["environment"]["SMOKE_ROLE"] = name
            save()
            try:
                compose("up", "--detach", "--no-build", *selected)
                deadline = time.monotonic() + 30
                while True:
                    seeded = fixture(
                        "import pathlib; "
                        "assert all((pathlib.Path('/fixture/data')/('legacy-'+n)).exists() "
                        "for n in ('asaree-app','asaree-worker'))", check=False,
                    )
                    if seeded.returncode == 0:
                        break
                    if time.monotonic() >= deadline:
                        raise RuntimeError("Legacy writer fixture did not start.")
                    time.sleep(0.5)
                for name in selected:
                    service = copy.deepcopy(complete["services"][name])
                    service.update(
                        depends_on={"asaree-storage-init": {"condition": "service_completed_successfully"}},
                        command=["python", "-c",
                                 "import os,pathlib,time; "
                                 f"assert (os.getuid(),os.getgid())==({uid},{gid}); "
                                 "p=pathlib.Path('/app/data'); "
                                 f"assert all(f.stat().st_uid=={uid} and f.read_bytes()==b'root-final' "
                                 "for f in p.glob('legacy-*')); "
                                 f"(p/'ready-{name}').write_text('ready'); time.sleep(3600)"],
                        restart="no", stop_grace_period="10s",
                        healthcheck={
                            "test": ["CMD", "env", "ASAREE_EXEC_ONLY=1", "asaree-entrypoint", "python", "-c",
                                     "import pathlib; "
                                     f"assert pathlib.Path('/app/data/ready-{name}').read_text()=='ready'"],
                            "interval": "1s", "timeout": "3s", "retries": 10,
                        },
                    )
                    definition["services"][name] = service
                save()
                compose("up", "--detach", "--no-build", "--wait", "--wait-timeout", "40", *selected)
                print("Compose up upgraded the legacy root writers successfully.", flush=True)
            finally:
                compose("down", check=False)
                definition = complete
                save()

            # macOS-style IDs and an existing Debian group ID must also work.
            # This exercises identity handling, not Docker Desktop's VM sharing.
            fixture("import os; os.chown('/fixture/owner',501,20)")
            compose("run", "--rm", "--no-deps", "asaree-storage-init")
            compose("run", "--rm", "--no-deps", "asaree-app", "python", "-c",
                    "import os,pathlib,pwd; assert (os.getuid(),os.getgid())==(501,20); "
                    "assert pwd.getpwuid(501).pw_dir=='/home/asaree'; "
                    "assert pathlib.Path('/app/data/scratch/private/asset').read_bytes()==b'\\x00\\xffExact\\r\\n'")
            compose("run", "--rm", "--no-deps", "asaree-frontend", "node", "-e",
                    "const os=require('os'),fs=require('fs'),assert=require('assert'); "
                    "assert.equal(process.getuid(),501); assert.equal(process.getgid(),20); "
                    "assert.equal(os.homedir(),'/home/node'); fs.writeFileSync(os.homedir()+'/probe','writable')")

            # Explicit service identities work at runtime, with no image rebuild.
            for service in definition["services"].values():
                if "build" in service:
                    service["environment"].update(ASAREE_UID="24001", ASAREE_GID="24002")
            save()
            compose("run", "--rm", "--no-deps", "asaree-storage-init")
            compose("run", "--rm", "--no-deps", "asaree-app", "python", "-c",
                    "import os,pathlib; assert (os.getuid(),os.getgid())==(24001,24002); "
                    "assert pathlib.Path('/app/data/scratch/private/asset').read_bytes()==b'\\x00\\xffExact\\r\\n'")
            print("Container storage smoke tests passed.", flush=True)
        finally:
            compose("down", "--volumes", "--remove-orphans", check=False)
            if built:
                # Only the disposable fixture mount is visible to this cleanup.
                fixture(
                    "import pathlib,shutil; "
                    "[(shutil.rmtree(p) if p.is_dir() and not p.is_symlink() else p.unlink()) "
                    "for p in pathlib.Path('/fixture').iterdir()]", check=False,
                )


if __name__ == "__main__":
    main()
