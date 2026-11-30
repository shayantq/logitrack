"""Aggregate operational signals shared by the platform dashboard and metrics."""
import os
import time
from datetime import datetime, timezone
from pathlib import Path

from kombu.transport.redis import Channel
from redis.exceptions import RedisError

from app.core.rate_limit import _redis
from app.schemas.operations_health import MonitoringCheck, OperationsMonitoring

QUEUE_HEARTBEAT_KEY = "pasineh:monitor:queue-heartbeat"
QUEUE_HEARTBEAT_MAX_SECONDS = 90
QUEUE_DEPTH_WARNING = 20
OUTBOX_AGE_WARNING_SECONDS = 300
BACKUP_MAX_AGE_SECONDS = 30 * 3600
UPLOAD_BUCKET_SECONDS = 10
UPLOAD_WINDOW_SECONDS = 120
UPLOAD_FAILURE_WARNING = 3
UPLOAD_KEY_PREFIX = "pasineh:monitor:upload-failures:"

# The application uses the default Celery Redis queue, including its priority lists.
QUEUE_KEYS = ("celery", *(f"celery{Channel.sep}{priority}" for priority in Channel.priority_steps if priority))


def mark_queue_heartbeat() -> None:
    client = _redis()
    if client is not None:
        try:
            client.set(QUEUE_HEARTBEAT_KEY, int(time.time()), ex=86400)
        except RedisError:
            return


def mark_upload_failure() -> None:
    client = _redis()
    if client is not None:
        key = f"{UPLOAD_KEY_PREFIX}{int(time.time()) // UPLOAD_BUCKET_SECONDS}"
        try:
            with client.pipeline() as pipe:
                pipe.incr(key).expire(key, UPLOAD_WINDOW_SECONDS + UPLOAD_BUCKET_SECONDS).execute()
        except RedisError:
            return


def _redis_signals(now: int) -> tuple[int | None, int | None, int | None]:
    client = _redis()
    if client is None:
        return None, None, None
    bucket = now // UPLOAD_BUCKET_SECONDS
    upload_keys = [f"{UPLOAD_KEY_PREFIX}{bucket - offset}" for offset in range(UPLOAD_WINDOW_SECONDS // UPLOAD_BUCKET_SECONDS)]
    try:
        with client.pipeline(transaction=False) as pipe:
            for key in QUEUE_KEYS:
                pipe.llen(key)
            depths = pipe.get(QUEUE_HEARTBEAT_KEY).mget(upload_keys).execute()
        stamp, failures = depths[-2:]
        age = max(0, now - int(stamp)) if stamp is not None else None
        return sum(depths[:-2]), age, sum(int(value) for value in failures if value is not None)
    except (RedisError, ValueError):
        return None, None, None


def _backup_state(now: int) -> tuple[bool | None, int | None]:
    configured = os.getenv("BACKUP_STATUS_FILE", "").strip()
    if not configured:
        return None, None
    try:
        with Path(configured).open(encoding="ascii") as file:
            result, run, success = file.read(100).split()
        run_at, success_at = int(run), int(success)
        if result in ("ok", "failed") and 0 <= success_at <= run_at <= now + 60 and run_at > 0 and (
            result == "failed" or success_at == run_at
        ):
            return result == "ok", success_at or None
    except (OSError, ValueError):
        pass
    return None, None


def _queue_check(depth: int | None, age: int | None, oldest_message: int) -> MonitoringCheck:
    if depth is None:
        return MonitoringCheck(key="queue", status="critical", message="خواندن وضعیت صف از Redis ممکن نیست.")
    if age is None or age >= QUEUE_HEARTBEAT_MAX_SECONDS:
        return MonitoringCheck(key="queue", status="critical", message="در ۹۰ ثانیهٔ اخیر تپشی از اجرای صف دریافت نشد.")
    if depth >= QUEUE_DEPTH_WARNING or oldest_message >= OUTBOX_AGE_WARNING_SECONDS:
        return MonitoringCheck(key="queue", status="warning", message="کارها یا پیام‌های منتظر در صف انباشته شده‌اند.")
    return MonitoringCheck(key="queue", status="ok", message="تپش اجرای صف تازه است و کارها در حال پردازش‌اند.")


def _backup_check(now: int, succeeded: bool | None, last_success: int | None) -> MonitoringCheck:
    if succeeded is None:
        return MonitoringCheck(key="backup", status="unknown", message="هنوز وضعیت معتبری برای بکاپ خوانده نشده است.")
    if last_success is None or now - last_success >= BACKUP_MAX_AGE_SECONDS:
        return MonitoringCheck(key="backup", status="critical", message="در ۳۰ ساعت اخیر بکاپ کامل و تأییدشده‌ای ثبت نشده است.")
    if not succeeded:
        return MonitoringCheck(key="backup", status="warning", message="آخرین اجرای بکاپ ناموفق بود.")
    return MonitoringCheck(key="backup", status="ok", message="آخرین بکاپ دیتابیس و فایل‌ها با موفقیت بررسی شد.")


def _upload_check(failures: int | None) -> MonitoringCheck:
    if failures is None:
        return MonitoringCheck(key="uploads", status="unknown", message="شمار خطاهای بارگذاری در دسترس نیست.")
    if failures >= UPLOAD_FAILURE_WARNING:
        return MonitoringCheck(key="uploads", status="warning", message="بارگذاری فایل در دو دقیقهٔ اخیر چند بار با خطای سرور روبه‌رو شد.")
    return MonitoringCheck(key="uploads", status="ok", message="خطاهای سمت سرور در دو دقیقهٔ اخیر زیر آستانهٔ هشدارند.")


def snapshot(oldest_message: int, *, now: int | None = None) -> OperationsMonitoring:
    now = int(time.time()) if now is None else now
    depth, age, failures = _redis_signals(now)
    succeeded, last_success = _backup_state(now)
    return OperationsMonitoring(
        checked_at=datetime.fromtimestamp(now, timezone.utc),
        queue_depth=depth,
        queue_heartbeat_age_seconds=age,
        backup_last_success_at=datetime.fromtimestamp(last_success, timezone.utc) if last_success else None,
        upload_failures=failures,
        checks=[_queue_check(depth, age, oldest_message), _backup_check(now, succeeded, last_success), _upload_check(failures)],
    )
