"""
ایمنی تمرین بازیابی (BAK-01، BAK-02): تمرین به سرویس زنده دست نمی‌زند و کلید را آشکار نمی‌کند.
اجرای واقعی اسکریپت به docker نیاز دارد و در docs/operations-guide.md ثبت شده است؛ این‌جا متن دستورها سنجیده می‌شود.
"""
import hashlib
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = (ROOT / "scripts/verify-backup.sh").read_text(encoding="utf-8")
COMMANDS = "\n".join(line for line in SCRIPT.splitlines() if not line.lstrip().startswith("#"))
WORKFLOW = (ROOT / ".github/workflows/ci-cd.yml").read_text(encoding="utf-8")


def test_drill_never_touches_compose_services():
    assert "docker compose" not in COMMANDS and "docker-compose" not in COMMANDS
    assert not re.search(r"\b(createdb|dropdb|pg_restore)\b", COMMANDS)
    assert "DROP " not in COMMANDS.upper()


def test_restore_container_is_isolated_and_backup_is_read_only():
    run = next(line for line in COMMANDS.splitlines() if "docker run" in line)
    assert "--network none" in run and "target=/backup/source,readonly" in run
    assert not re.search(r"\s(-p|--publish|-P)\s", run)


def test_every_container_command_targets_the_temporary_container():
    for line in COMMANDS.splitlines():
        if "docker exec" in line:
            assert 'docker exec "$NAME"' in line or 'docker exec -i "$NAME"' in line, line


def test_key_only_travels_as_a_file_path():
    assert '-pass "file:$KEY_FILE"' in COMMANDS
    assert not re.search(r"-pass\s+\"?(pass|env|stdin|fd):", COMMANDS)
    assert not re.search(r"(cat|echo|printf)\b.*\$\{?KEY_FILE", COMMANDS)


def test_all_real_backup_names_are_recognized():
    for pattern in ("/db-*.sql.gz", "/pre-deploy-*.sql.gz", "/nightly-*.sql.gz.enc"):
        assert pattern in COMMANDS


def test_truncated_dump_is_detected_and_results_carry_an_environment():
    assert "PostgreSQL database dump complete" in COMMANDS and "ON_ERROR_STOP=1" in COMMANDS
    assert "env=${DRILL_LABEL}" in COMMANDS


def test_security_doc_has_no_restore_on_the_live_service():
    doc = (ROOT / "docs/security.md").read_text(encoding="utf-8")
    assert "restore_check" not in doc and "createdb" not in doc and "dropdb" not in doc


def test_deploy_sends_a_digest_and_read_only_credentials_to_the_restricted_release_command():
    deploy = WORKFLOW.split("  deploy:\n", 1)[1].split("  report:\n", 1)[0]
    assert re.search(
        r'printf \'%s\\n\' "\$RELEASE_DIGEST" "\$GITHUB_ACTOR" "\$REGISTRY_TOKEN" \|\s+ssh -T',
        deploy,
    )
    assert re.search(r"^    permissions:\n      packages: read\n    env:", deploy, re.MULTILINE)
    assert '              -- "$DEPLOY_USER@$DEPLOY_HOST"\n' in deploy
    assert "-o StrictHostKeyChecking=yes" in deploy
    assert all(command not in deploy for command in ("git pull", "pg_dump", "docker image prune", "bash -s"))


NIGHTLY = (ROOT / "scripts/backup-nightly.sh").read_text(encoding="utf-8")
NIGHTLY_COMMANDS = "\n".join(line for line in NIGHTLY.splitlines() if not line.lstrip().startswith("#"))
PULL = (ROOT / "scripts/pull-backup.sh").read_text(encoding="utf-8")
BACKUP_SET = (ROOT / "scripts/backup-set.sh").read_text(encoding="utf-8")


def test_nightly_backup_is_encrypted_before_touching_disk():
    """متن ساده dump و آرشیو فقط در لوله است؛ تنها فایل نوشته‌شده خروجی gpg است."""
    assert "umask 077" in NIGHTLY_COMMANDS
    assert "--symmetric --cipher-algo AES256" in NIGHTLY_COMMANDS and '--passphrase-file "$KEY_FILE"' in NIGHTLY_COMMANDS
    assert re.search(r"pg_dump .*\| gzip \| encrypt", NIGHTLY_COMMANDS) and re.search(r"tar czf - .*\| encrypt", NIGHTLY_COMMANDS)
    assert not re.search(r">\s*\"?\$?\{?OUT\}?/[^\"]*\.(sql|tar)(\.gz)?\"?\s*$", NIGHTLY_COMMANDS, re.MULTILINE)
    assert not re.search(r"(cat|echo|printf)\b.*\$\{?KEY_FILE", NIGHTLY_COMMANDS)


def test_nightly_backup_is_atomic_locked_and_keeps_old_plain_files():
    assert 'mktemp -d "$OUT/.pending-' in NIGHTLY_COMMANDS and "flock -n 9" in NIGHTLY_COMMANDS
    assert NIGHTLY_COMMANDS.index('backup_set_check "$STAGE"') < NIGHTLY_COMMANDS.index('backup_set_publish "$OUT"')
    assert 'mv -T -- "$stage" "$destination"' in BACKUP_SET
    assert "600|400)" in NIGHTLY_COMMANDS                    # کلید با دسترسی باز پذیرفته نمی‌شود
    deletes = [line for line in NIGHTLY_COMMANDS.splitlines() if "-delete" in line]
    assert deletes and all("nightly-db-" in line and "'db-" not in line and "media-*.tar.gz'" not in line for line in deletes)
    assert "docker compose exec -T web" in NIGHTLY_COMMANDS and "docker run" not in NIGHTLY_COMMANDS


def test_drill_reads_gpg_backups_with_a_key_path_and_checks_the_checksum():
    assert 'nightly-db-$PAIR_STAMP.sql.gz.gpg' in COMMANDS and '--passphrase-file "$KEY_FILE"' in COMMANDS
    assert "sha256sum -c" in COMMANDS and "*.tar.gz.gpg)" in COMMANDS
    assert "backup_set_check" in COMMANDS and "scope=${SCOPE}" in COMMANDS
    assert 'docker rm -fv "$NAME"' in COMMANDS


def test_copy_to_the_owner_computer_stays_out_of_cloud_sync_and_is_verified():
    assert "*onedrive*" in PULL and '"${REPO,,}"/*)' in PULL
    assert PULL.index('backup_set_check "$stage"') < PULL.index('backup_set_publish "$DEST"') and "df -Pk" in PULL
    scp = next(line for line in PULL.splitlines() if line.strip().startswith("scp "))
    assert ".gpg" not in scp or "$DB" in scp                 # فقط فایل‌های رمزشده و checksum آن‌ها
    commands = "\n".join(line for line in PULL.splitlines() if not line.lstrip().startswith("#"))
    assert not re.search(r"\b(rclone|aws|gsutil|curl|wget)\b", commands)          # هیچ بارگذاری به سرویس بیرونی


@pytest.fixture
def backup_bash():
    if os.name == "nt":
        bash = Path(os.environ.get("ProgramFiles", "C:/Program Files")) / "Git/bin/bash.exe"
        return str(bash) if bash.is_file() else pytest.skip("Git Bash is required on Windows")
    return shutil.which("bash") or pytest.skip("Bash is required")


def _encrypted_pair(directory, stamp):
    directory.mkdir(parents=True, exist_ok=True)
    for name in (f"nightly-db-{stamp}.sql.gz.gpg", f"nightly-media-{stamp}.tar.gz.gpg"):
        payload = name.encode()
        (directory / name).write_bytes(payload)
        (directory / f"{name}.sha256").write_text(f"{hashlib.sha256(payload).hexdigest()}  {name}\n", encoding="ascii")


def _local_pull(bash, source, destination):
    return subprocess.run(
        [bash, "scripts/pull-backup.sh", destination.as_posix()],
        cwd=ROOT,
        env={**os.environ, "BACKUP_LOCAL_SOURCE": source.as_posix(), "BACKUP_KEEP_COPIES": "7"},
        capture_output=True, encoding="utf-8", timeout=25,
    )


def test_copy_skips_newer_incomplete_backup_and_can_be_retried(tmp_path, backup_bash):
    source, destination = tmp_path / "source", tmp_path / "destination"
    stamp = "20261128-0300"
    _encrypted_pair(source, stamp)  # قالب تختِ نسخه‌های قبلی هم قابل دریافت است.
    (source / "nightly-db-20261129-0300.sql.gz.gpg").write_bytes(b"unfinished")
    for _ in range(2):
        result = _local_pull(backup_bash, source, destination)
        assert result.returncode == 0, result.stderr
    copied = destination / f"nightly-{stamp}"
    assert len(list(copied.iterdir())) == 4
    assert list(destination.iterdir()) == [copied]


def test_copy_does_not_publish_a_tampered_pair(tmp_path, backup_bash):
    source, destination = tmp_path / "source", tmp_path / "destination"
    stamp = "20261129-030000"
    package = source / f"nightly-{stamp}"
    _encrypted_pair(package, stamp)
    (package / f"nightly-media-{stamp}.tar.gz.gpg").write_bytes(b"changed")
    result = _local_pull(backup_bash, source, destination)
    assert result.returncode != 0 and "checksum" in result.stderr
    assert list(destination.iterdir()) == []


def test_nightly_backup_does_not_publish_when_media_capture_fails(tmp_path, backup_bash):
    output = tmp_path / "nightly"
    monitor = tmp_path / "monitor"
    monitor.mkdir()
    (monitor / "status").write_text("ok 1700000000 1700000000\n", encoding="ascii")
    key = tmp_path / "dummy-key"
    key.write_bytes(b"fixture")
    simulate_failure = """
docker() {
  case "$4" in
    db) printf 'synthetic dump';;
    web) return 17;;
    *) return 1;;
  esac
}
gpg() {
  while [[ "$1" != --output ]]; do shift; done
  cat > "$2"
}
export -f docker gpg
exec bash scripts/backup-nightly.sh
"""
    result = subprocess.run(
        [backup_bash, "-c", simulate_failure], cwd=ROOT,
        env={**os.environ, "BACKUP_DIR": output.as_posix(), "BACKUP_KEY_FILE": key.as_posix(), "BACKUP_MONITOR_DIR": monitor.as_posix(),
             "BACKUP_ALLOW_LOOSE_KEY": "1"},
        capture_output=True, encoding="utf-8", timeout=25,
    )
    assert result.returncode == 17, result.stderr
    assert list(output.glob("nightly-*")) == []
    assert list(output.glob(".pending-*")) == []
    outcome, attempted_at, succeeded_at = (monitor / "status").read_text(encoding="ascii").split()
    assert outcome == "failed" and succeeded_at == "1700000000" and int(attempted_at) >= int(succeeded_at)


def test_ssh_copy_handles_a_complete_set_from_a_path_with_spaces(tmp_path, backup_bash):
    source, destination = tmp_path / "backup source", tmp_path / "destination"
    stamp = "20261129-030000"
    _encrypted_pair(source / f"nightly-{stamp}", stamp)
    simulate_transport = """
ssh() {
  [[ "$1" == -- && "$2" == test-host ]] || return 1
  bash -c "$3"
}
scp() {
  [[ "$1" == -p && "$2" == -- ]] || return 1
  shift 2
  local sources=()
  while [ "$#" -gt 1 ]; do
    [[ "$1" == test-host:* ]] || return 1
    sources+=("${1#test-host:}")
    shift
  done
  cp -p -- "${sources[@]}" "$1"
}
export -f ssh scp
exec bash scripts/pull-backup.sh "$1"
"""
    result = subprocess.run(
        [backup_bash, "-c", simulate_transport, "test-ssh-copy", destination.as_posix()], cwd=ROOT,
        env={**os.environ, "BACKUP_LOCAL_SOURCE": "", "BACKUP_HOST": "test-host",
             "BACKUP_REMOTE_DIR": source.as_posix(), "BACKUP_KEEP_COPIES": "7"},
        capture_output=True, encoding="utf-8", timeout=25,
    )
    assert result.returncode == 0, result.stderr
    assert len(list((destination / f"nightly-{stamp}").iterdir())) == 4
