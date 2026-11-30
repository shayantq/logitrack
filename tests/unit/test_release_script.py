import json
from types import SimpleNamespace

import pytest

from scripts.release import Deployment, ReleaseError

OLD = "sha256:" + "1" * 64
NEW = "sha256:" + "2" * 64
REVISION = "0049_driver_identity_retention"


def make_deployment(tmp_path):
    deployment = Deployment(SimpleNamespace(context=None, project="fixture", health_url="http://127.0.0.1:8001/health",
                                            bash="bash", production=False))
    deployment.state_file = tmp_path / "state.json"
    deployment.env_file = tmp_path / ".env"
    deployment.env_file.write_bytes(b"APP_ENV=production\r\n")
    return deployment


def test_mutable_image_never_reaches_docker(tmp_path, monkeypatch):
    deployment = make_deployment(tmp_path)
    monkeypatch.setattr(deployment, "run", lambda *a, **k: pytest.fail("Docker was called before validating the image"))
    with pytest.raises(ReleaseError, match="pinned by digest"):
        deployment.image("pasineh-app:latest", pull=True)


def test_failed_health_restores_the_previous_pin(tmp_path, monkeypatch):
    deployment = make_deployment(tmp_path)
    history = []
    schema = {"current": REVISION, "target": REVISION, "migration_role": "migrator", "runtime_role": "app"}
    monkeypatch.setattr(deployment, "image", lambda reference, **options: reference)
    monkeypatch.setattr(deployment, "preflight", lambda image: schema)
    monkeypatch.setattr(deployment, "schema", lambda image: schema)
    monkeypatch.setattr(deployment, "running_images", lambda: {"web": OLD, "celery_worker": OLD, "celery_beat": OLD})
    monkeypatch.setattr(deployment, "retain", lambda snapshot, slot: history.append((slot, snapshot["id"])))

    def backup(image, offline):
        assert not offline
        history.append(("backup", image))
        return "nightly-20261130-090000"

    def switch(image):
        history.append(("switch", image["id"]))
        if image["id"] == NEW:
            assert json.loads(deployment.state_file.read_text())["pending"]["previous"]["id"] == OLD
            raise ReleaseError("Health endpoint is unavailable.")
        return {"web": OLD, "celery_worker": OLD, "celery_beat": OLD}

    monkeypatch.setattr(deployment, "backup", backup)
    monkeypatch.setattr(deployment, "switch", switch)
    report = {}
    with pytest.raises(ReleaseError, match="previous image was restored"):
        deployment.apply(NEW, {}, report)
    assert history == [("rollback", OLD), ("backup", OLD), ("switch", NEW), ("switch", OLD), ("current", OLD)]
    assert deployment.env_file.read_bytes().endswith(f"PASINEH_IMAGE={OLD}\r\n".encode())
    assert report["result"] == "rolled_back" and report["health"] == "ok"
    assert "pending" not in json.loads(deployment.state_file.read_text())


def test_rollback_refuses_a_changed_database_revision(tmp_path, monkeypatch):
    deployment = make_deployment(tmp_path)
    monkeypatch.setattr(deployment, "schema", lambda image: {"current": "later_revision"})
    monkeypatch.setattr(deployment, "switch", lambda image: pytest.fail("Started an image against a changed schema"))
    report = {}
    with pytest.raises(ReleaseError, match="database revision changed"):
        deployment.restore({"previous": {"ref": OLD, "revision": REVISION}, "target": {"ref": NEW}, "schema_probe": NEW},
                           {}, report, interrupted=False)
    assert report["result"] == "recovery_required" and not deployment.state_file.exists()
