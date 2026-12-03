import pytest

from app.models_productivity import DeliveryAttempt, DeliveryEvidence
from tests.api.test_operations_reliability import PNG, _auth, _order, _status, env  # noqa: F401


@pytest.fixture()
def in_transit(env):  # noqa: F811
    order_id = _order(env)["id"]
    assert _status(env, order_id, "picked_up").status_code == 200
    assert _status(env, order_id, "in_transit").status_code == 200
    return order_id


@pytest.mark.parametrize("outcome", ["delivered", "failed"])
def test_repeat_outcome_returns_the_original_attempt(env, in_transit, outcome):  # noqa: F811
    url = f"/orders/{in_transit}/delivery-outcome"
    body = {"order_status": outcome, "expected_attempt_no": 1,
            "recipient_name": "گیرندهٔ نمونه", "recipient_role": "guard", "failure_reason": "refused"}
    headers = {**_auth(env.driver), "Idempotency-Key": "queued-outcome-1"}

    assert env.client.post(url, headers=_auth(env.driver), json=body).status_code == 422
    assert env.client.post(url, headers=headers, json={**body, "expected_attempt_no": 2}).status_code == 400
    initial = env.client.post(url, headers=headers, json=body)
    retried = env.client.post(url, headers=headers, json=body)
    assert initial.status_code == retried.status_code == 200
    assert retried.json()["id"] == initial.json()["id"]
    assert retried.json()["attempt_no"] == 1 and retried.json()["outcome"] == outcome
    assert env.client.post(url, headers=headers, json={**body, "note": "تغییر محتوا"}).status_code == 409
    assert env.client.post(url, headers={**_auth(env.rival), "Idempotency-Key": headers["Idempotency-Key"]}, json=body).status_code == 404
    assert env.client.post(url, headers={**headers, "Idempotency-Key": "queued-outcome-2"}, json=body).status_code == 400
    env.db.expire_all()
    assert env.db.query(DeliveryAttempt).filter_by(order_id=in_transit).count() == 1


def test_repeat_photo_keeps_one_immutable_record_and_file(env, in_transit, tmp_path, monkeypatch):  # noqa: F811
    monkeypatch.setattr("app.core.storage.MEDIA_ROOT", tmp_path)
    assert _status(env, in_transit, "delivered", recipient_name="نگهبان", recipient_role="guard").status_code == 200
    url = f"/orders/{in_transit}/attempts/1/photo"
    headers = {**_auth(env.driver), "Idempotency-Key": "queued-photo-1"}

    def upload(keyed_headers, byte_content):
        return env.client.post(url, headers=keyed_headers, data={"delivery_method": "handed_to_recipient"},
                               files={"file": ("delivery.png", byte_content, "image/png")})

    initial = upload(headers, PNG)
    retried = upload(headers, PNG)
    assert initial.status_code == retried.status_code == 200
    assert retried.json()["evidence"] == initial.json()["evidence"]
    assert upload(headers, PNG + b"different").status_code == 409
    env.db.expire_all()
    assert env.db.query(DeliveryEvidence).count() == 1
    assert len(list(tmp_path.rglob("*.png"))) == 1

    assert upload({**headers, "Idempotency-Key": "queued-photo-2"}, PNG).status_code == 200
    assert env.db.query(DeliveryEvidence).count() == 2
    assert len(list(tmp_path.rglob("*.png"))) == 2
