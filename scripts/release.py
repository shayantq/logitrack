"""Install and roll back the app images in an existing Pasineh Compose project."""
import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from datetime import datetime, timezone
from functools import partial
from pathlib import Path
from urllib.error import URLError
from urllib.parse import urlsplit
from urllib.request import ProxyHandler, build_opener

ROOT = Path(__file__).resolve().parents[1]
SERVICES = ("web", "celery_worker", "celery_beat")
IMAGE_ID = re.compile(r"sha256:[0-9a-f]{64}")
IMAGE_REF = re.compile(r"(?:[a-z0-9][a-z0-9._:/-]+@)?sha256:[0-9a-f]{64}")
PIN = re.compile(rb"(?m)^[ \t]*PASINEH_IMAGE[ \t]*=[^\r\n]*")


class ReleaseError(RuntimeError):
    pass


def timestamp():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def replace_file(path, content):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as temp:
        temporary = Path(temp.name)
        try:
            temp.write(content)
            temp.flush()
            os.fsync(temp.fileno())
        except OSError:
            temp.close()
            temporary.unlink(missing_ok=True)
            raise
    try:
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


@contextmanager
def release_lock(path):
    with path.open("a+b") as file:
        if os.name == "nt":
            import msvcrt

            if file.tell() == 0:
                file.write(b"\0")
                file.flush()
            file.seek(0)
            lock = partial(msvcrt.locking, file.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl

            lock = partial(fcntl.flock, file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            lock()
        except OSError as error:
            raise ReleaseError("Another release is already running.") from error
        yield


class Deployment:
    def __init__(self, args):
        self.docker = ["docker", "--context", args.context] if args.context else ["docker"]
        self.project = args.project
        self.health_url = args.health_url
        self.bash = args.bash
        self.files = ["docker-compose.yml"]
        if args.production:
            self.files.append("docker-compose.prod.yml")
        self.files.append("docker-compose.db-roles.yml")
        self.env_file = ROOT / ".env"
        self.state_dir = ROOT / ".pasineh-release" / self.project
        self.state_file = self.state_dir / "state.json"

    def run(self, step, command, *, env=None, timeout=240):
        try:
            result = subprocess.run(command, cwd=ROOT, env=env, stdin=subprocess.DEVNULL,
                                    capture_output=True, encoding="utf-8", errors="replace", timeout=timeout, check=False)
        except (OSError, subprocess.TimeoutExpired) as error:
            raise ReleaseError(f"{step} could not finish ({type(error).__name__}).") from error
        if result.returncode:
            raise ReleaseError(f"{step} failed with exit code {result.returncode}.")
        return result.stdout.strip()

    def compose(self, image, step, *command, timeout=240):
        args = [*self.docker, "compose", "--project-name", self.project, "--env-file", str(self.env_file)]
        for file in self.files:
            args.extend(("-f", file))
        return self.run(step, [*args, *command], env={**os.environ, "PASINEH_IMAGE": image}, timeout=timeout)

    def image(self, reference, *, pull=False):
        if not isinstance(reference, str) or not IMAGE_REF.fullmatch(reference):
            raise ReleaseError("Pass a local sha256 image ID or an image reference pinned by digest.")
        if pull and "@" in reference:
            self.run("Pull pinned image", [*self.docker, "pull", reference], timeout=600)
        image = self.run("Inspect pinned image", [*self.docker, "image", "inspect", "--format", "{{.Id}}", reference])
        if not IMAGE_ID.fullmatch(image):
            raise ReleaseError("Docker did not return an immutable image ID.")
        return image

    def running_images(self):
        images = {}
        for service in SERVICES:
            container = self.compose("", "Find current service", "ps", "-q", service)
            if not re.fullmatch(r"[0-9a-f]{12,64}", container):
                raise ReleaseError(f"The existing {service} service is not running as a single container.")
            images[service] = self.run("Read running image", [*self.docker, "inspect", "--format", "{{.Image}}", container])
        return images

    def schema(self, image):
        output = self.compose(image, "Check database revision and migration role", "run", "--rm", "--no-deps", "-T",
                              "--pull", "never", "db_migrate", "python", "-m", "app.db_roles", "release-schema")
        try:
            return json.loads(output)
        except ValueError as error:
            raise ReleaseError("The migration service did not report a database revision.") from error

    def check_config(self, image):
        config = json.loads(self.compose(image, "Validate Compose settings", "config", "--format", "json"))["services"]
        if any(config[s]["image"] != image for s in (*SERVICES, "db_migrate")):
            raise ReleaseError("App services must use the same pinned image.")
        if any(config[s]["environment"].get("MIGRATION_DATABASE_URL") for s in SERVICES):
            raise ReleaseError("The migration credential must be limited to db_migrate.")
        if any(config[s].get("privileged") for s in (*SERVICES, "db_migrate")):
            raise ReleaseError("App services require ordinary container privileges.")

    def preflight(self, image):
        self.check_config(image)
        self.compose(image, "Check the candidate runtime role", "run", "--rm", "--no-deps", "-T", "--pull", "never",
                     "web", "python", "-m", "app.security_preflight", "--release")
        return self.schema(image)

    def backup(self, old_image, offline):
        env = {**os.environ, "PASINEH_IMAGE": old_image, "COMPOSE_PROJECT_NAME": self.project,
               "COMPOSE_FILE": os.pathsep.join(self.files), "COMPOSE_PATH_SEPARATOR": os.pathsep,
               "BACKUP_OFFLINE": "1" if offline else "0"}
        if len(self.docker) > 1:
            env["DOCKER_CONTEXT"] = self.docker[-1]
        output = self.run("Create verified encrypted backup", [self.bash, "scripts/backup-nightly.sh"], env=env, timeout=900)
        match = re.search(r"backup ok: .*[/\\](nightly-\d{8}-\d{6})$", output)
        if not match:
            raise ReleaseError("The backup did not report a verified encrypted pair.")
        return match[1]

    def verify(self, release):
        images = self.running_images()
        if set(images.values()) != {release["id"]}:
            raise ReleaseError("A running service has the wrong image ID.")
        try:
            with build_opener(ProxyHandler({})).open(self.health_url, timeout=5) as response:
                if response.status != 200 or json.load(response).get("status") != "ok":
                    raise ReleaseError("The application health check failed.")
        except (URLError, ValueError) as error:
            raise ReleaseError("The application health endpoint is unavailable.") from error
        self.compose(release["ref"], "Check the running worker through Redis", "exec", "-T", "web",
                     "python", "-m", "scripts.check_task_queue", timeout=45)
        return images

    def switch(self, release):
        self.compose(release["ref"], "Start the pinned app services", "up", "-d", "--no-deps", "--no-build",
                     "--pull", "never", "--force-recreate", "--wait", "--wait-timeout", "75", *SERVICES)
        return self.verify(release)

    def pin(self, reference):
        settings = self.env_file.read_bytes()
        entries = list(PIN.finditer(settings))
        if len(entries) > 1:
            raise ReleaseError("The Compose settings have duplicate PASINEH_IMAGE entries.")
        line = f"PASINEH_IMAGE={reference}".encode("ascii")
        if entries:
            updated = PIN.sub(line, settings, count=1)
        else:
            newline = b"\r\n" if b"\r\n" in settings else b"\n"
            updated = settings.rstrip(b"\r\n") + newline + line + newline
        if updated != settings:
            replace_file(self.env_file, updated)

    def save(self, state):
        replace_file(self.state_file, (json.dumps(state, indent=2) + "\n").encode())

    def retain(self, release, slot):
        self.run("Retain an immutable image locally", [*self.docker, "image", "tag", release["id"], f"pasineh-app:{slot}-{self.project}"])

    def apply(self, reference, state, report):
        if state.get("pending"):
            raise ReleaseError("An interrupted release is pending. Run rollback to finish recovery.")
        target_id = self.image(reference, pull=True)
        schema = self.preflight(reference)
        ids = set(self.running_images().values())
        if len(ids) != 1:
            raise ReleaseError("The existing app services have different images.")
        old_id = ids.pop()
        previous = state.get("current") or {}
        old_ref = previous.get("ref", old_id) if previous.get("id") == old_id else old_id
        old = {"id": old_id, "ref": old_ref, "revision": schema["current"]}
        target = {"id": target_id, "ref": reference, "revision": schema["target"]}
        report.update(previous=old, target=target, roles={key: schema[key] for key in ("migration_role", "runtime_role")})
        if old_id == target_id and old["revision"] == target["revision"]:
            report.update(running=self.verify(target), health="ok", result="unchanged")
            self.retain(target, "current")
            self.pin(reference)
            self.save({**state, "current": target, "schema_probe": reference})
            return

        self.retain(old, "rollback")
        pending = {"previous": old, "target": target, "schema_probe": reference}
        self.save({**state, "pending": pending})
        changed_services = False
        try:
            migrate = old["revision"] != target["revision"]
            if migrate:
                changed_services = True
                self.compose(old_ref, "Stop writes before migrating", "stop", "--timeout", "60", *SERVICES)
            report["backup"] = self.backup(old_ref, offline=migrate)
            if migrate:
                self.compose(reference, "Apply migrations with the separate role", "run", "--rm", "--no-deps", "-T",
                             "--pull", "never", "db_migrate", timeout=900)
                if self.schema(reference)["current"] != target["revision"]:
                    raise ReleaseError("The database revision does not match the candidate image.")
            changed_services = True
            report["running"] = self.switch(target)
            self.retain(target, "current")
            self.pin(reference)
            self.save({"current": target, "previous": old, "schema_probe": reference})
        except (ReleaseError, OSError) as error:
            if not changed_services:
                self.save(state)
                raise
            report["release_error"] = str(error)
            self.restore(pending, state, report, interrupted=True)
            raise ReleaseError("Release failed and the previous image was restored.") from error
        report.update(health="ok", result="applied")

    def restore(self, pending, state, report, *, interrupted):
        previous, target = pending["previous"], pending["target"]
        probe = pending["schema_probe"]
        report.update(previous=target, target=previous)
        try:
            schema = self.schema(probe)
            if schema["current"] != previous["revision"]:
                raise ReleaseError("The database revision changed. Use the verified backup and recovery runbook before rollback.")
            self.image(previous["ref"])
            if not interrupted:
                self.save({**state, "pending": pending})
            report["running"] = self.switch(previous)
            self.retain(previous, "current")
            self.pin(previous["ref"])
            retained = state.get("previous") if interrupted else target
            if retained:
                self.retain(retained, "rollback")
            self.save({"current": previous, "previous": retained, "schema_probe": probe})
        except (ReleaseError, OSError):
            report["result"] = "recovery_required"
            raise
        report.update(health="ok", result="rolled_back")

    def execute(self, args):
        self.state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        with release_lock(self.state_dir / "lock"):
            state = json.loads(self.state_file.read_text()) if self.state_file.exists() else {}
            report = {"started_at": timestamp(), "project": self.project, "action": args.action, "result": "failed"}
            try:
                if args.action == "apply":
                    self.apply(args.image, state, report)
                else:
                    pending = state.get("pending")
                    if pending is None:
                        if not state.get("previous") or not state.get("current"):
                            raise ReleaseError("There is no recorded previous release.")
                        pending = {"previous": state["previous"], "target": state["current"], "schema_probe": state["schema_probe"]}
                        if set(self.running_images().values()) != {pending["target"]["id"]}:
                            raise ReleaseError("The live app images differ from the last recorded release.")
                    self.restore(pending, state, report, interrupted=bool(state.get("pending")))
            except ReleaseError as error:
                report["error"] = str(error)
                raise
            finally:
                report["finished_at"] = timestamp()
                encoded = json.dumps(report)
                with (self.state_dir / "history.jsonl").open("a", encoding="utf-8") as file:
                    file.write(encoded + "\n")
                print(encoded, flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", default="logitrack-main")
    parser.add_argument("--context")
    parser.add_argument("--production", action="store_true", help="Include the existing Caddy Compose configuration.")
    parser.add_argument("--health-url", default="http://127.0.0.1:8001/health")
    parser.add_argument("--bash", default="bash")
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("apply").add_argument("image")
    actions.add_parser("rollback")
    args = parser.parse_args()
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,47}", args.project):
        parser.error("Use a valid existing Compose project name.")
    health = urlsplit(args.health_url)
    if health.scheme != "http" or health.hostname not in ("localhost", "127.0.0.1", "::1") or health.path != "/health":
        parser.error("Use the existing loopback /health URL for the Compose project.")
    try:
        Deployment(args).execute(args)
    except (ReleaseError, OSError, ValueError) as error:
        print(f"Release stopped: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
