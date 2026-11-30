#!/usr/bin/env bash
# بکاپ شبانه رمزگذاری‌شده: دیتابیس و فایل‌های آپلودی، هر کدام با GPG متقارن AES256. متن ساده هیچ‌وقت روی دیسک نوشته نمی‌شود.
#
#   cron کاربر root:   0 3 * * * /opt/logitrack/scripts/backup-nightly.sh >> /var/log/logitrack-backup.log 2>&1
#   آزمون دستی:        sudo /opt/logitrack/scripts/backup-nightly.sh
#
# کلید: BACKUP_KEY_FILE (پیش‌فرض /root/.pasineh-backup-key)، فقط با دسترسی 600 یا 400. مسیر کلید به gpg داده می‌شود و خود کلید
# در آرگومان پردازش، خروجی یا لاگ نمی‌آید. نسخه بازیابی کلید جای دیگری (مدیر رمز یا کاغذ) است، نه کنار بکاپ‌ها.
# خروجی: پوشهٔ nightly-<زمان> شامل جفت دیتابیس و فایل‌ها و checksum هرکدام.
# نگه‌داری: BACKUP_KEEP_DAYS روز (پیش‌فرض ۱۴). بکاپ‌های قدیمی بی‌رمز (db-*، media-*) را این اسکریپت دست نمی‌زند.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
source scripts/backup-set.sh

KEY_FILE="${BACKUP_KEY_FILE:-/root/.pasineh-backup-key}"
OUT="${BACKUP_DIR:-backups}"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"
MONITOR_DIR="${BACKUP_MONITOR_DIR:-backup-status}"
STAGE=""
RESULT=failed
REPORT_STATUS=1

# Only the result and timestamps are shared with the application.
report_backup() (
  local now last_success previous temporary
  now=$(date -u +%s) || return 1
  (umask 022; mkdir -p -- "$MONITOR_DIR") || return 1
  last_success=0
  if [[ "$RESULT" == ok ]]; then
    last_success=$now
  elif [[ -f "$MONITOR_DIR/status" && ! -L "$MONITOR_DIR/status" ]]; then
    read -r _ _ previous < "$MONITOR_DIR/status" || true
    previous=${previous%$'\r'}
    if [[ "$previous" =~ ^[1-9][0-9]{0,10}$ ]] && (( previous <= now )); then
      last_success=$previous
    fi
  fi
  temporary=$(mktemp "$MONITOR_DIR/.status.XXXXXXXX") || return 1
  trap 'rm -f -- "$temporary"' EXIT
  printf '%s %s %s\n' "$RESULT" "$now" "$last_success" > "$temporary" &&
    chmod 0644 -- "$temporary" && mv -fT -- "$temporary" "$MONITOR_DIR/status"
)

finish() {
  local exit_status=$?
  if [[ -n "$STAGE" && -d "$STAGE" ]]; then
    backup_set_remove_files "$STAGE" "$STAMP" && rmdir -- "$STAGE" || true
  fi
  if [[ "$REPORT_STATUS" == 1 ]] && ! report_backup; then
    echo "وضعیت بکاپ برای پایش ثبت نشد." >&2
  fi
  return "$exit_status"
}
trap finish EXIT

mkdir -p "$OUT"
OUT=$(cd -- "$OUT" && pwd -P)

# دو اجرای هم‌زمان (cron و اجرای دستی) روی هم نمی‌نویسند
if command -v flock >/dev/null 2>&1; then
  exec 9>"$OUT/.backup.lock"
  flock -n 9 || { REPORT_STATUS=0; echo "❌ بکاپ دیگری در حال اجراست." >&2; exit 1; }
fi

[[ "$KEEP_DAYS" =~ ^[0-9]+$ ]] || { echo "❌ BACKUP_KEEP_DAYS باید عدد باشد." >&2; exit 1; }
if [ ! -r "$KEY_FILE" ]; then
  echo "❌ فایل کلید خوانده نشد؛ مسیر آن را در BACKUP_KEY_FILE بدهید." >&2
  exit 1
fi
case "$(stat -c %a "$KEY_FILE" 2>/dev/null || echo unknown)" in
  600|400) ;;
  *) [ "${BACKUP_ALLOW_LOOSE_KEY:-}" = "1" ] || { echo "❌ دسترسی فایل کلید باید 600 یا 400 باشد." >&2; exit 1; } ;;
esac
STAMP=$(date -u +%Y%m%d-%H%M%S)
DB="nightly-db-$STAMP.sql.gz.gpg"
MEDIA="nightly-media-$STAMP.tar.gz.gpg"
STAGE=$(mktemp -d "$OUT/.pending-$STAMP.XXXXXXXX")

encrypt() {
  gpg --batch --yes --quiet --pinentry-mode loopback --passphrase-file "$KEY_FILE" \
    --symmetric --cipher-algo AES256 --compress-algo none --output "$1"
}

docker compose exec -T db pg_dump -U postgres -d logitrack | gzip | encrypt "$STAGE/$DB"
if [[ "${BACKUP_OFFLINE:-}" == 1 ]]; then
  docker compose run --rm -T --no-deps --pull never web sh -c 'tar czf - -C "${MEDIA_ROOT:-/code/media}" .' | encrypt "$STAGE/$MEDIA"
else
  docker compose exec -T web sh -c 'tar czf - -C "${MEDIA_ROOT:-/code/media}" .' | encrypt "$STAGE/$MEDIA"
fi
(cd -- "$STAGE" && sha256sum -- "$DB" > "$DB.sha256" && sha256sum -- "$MEDIA" > "$MEDIA.sha256")
backup_set_check "$STAGE" "$STAMP"
backup_set_publish "$OUT" "$STAGE" "$STAMP"
RESULT=ok

find "$OUT" -maxdepth 1 -type f \( -name 'nightly-db-*.sql.gz.gpg*' -o -name 'nightly-media-*.tar.gz.gpg*' \) -mtime +"$KEEP_DAYS" -delete
while IFS= read -r directory; do
  old_stamp=${directory##*/nightly-}
  backup_stamp_valid "$old_stamp" || continue
  backup_set_remove_files "$directory" "$old_stamp"
  rmdir -- "$directory"
done < <(find "$OUT" -maxdepth 1 -type d -name 'nightly-*' -mtime +"$KEEP_DAYS")
echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) backup ok: $OUT/nightly-$STAMP"
