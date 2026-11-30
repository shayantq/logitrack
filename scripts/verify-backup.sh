#!/usr/bin/env bash
# تمرین بازیابی بکاپ: جفت دیتابیس و فایل‌ها در کانتینر موقت بدون شبکه بازیابی می‌شود.
# این اسکریپت به دیتابیس زنده وصل نمی‌شود و دستوری روی سرویس‌های در حال کار اجرا نمی‌کند.
#
#   cd /opt/logitrack && DRILL_ENV=production bash scripts/verify-backup.sh    # تازه‌ترین جفت کامل
#   bash scripts/verify-backup.sh backups/nightly-YYYYMMDD-HHMMSS
#   DRILL_ENV=local bash scripts/verify-backup.sh backups/db-20261026-0300.sql.gz
#
# نام‌های شناخته‌شده: db-*.sql.gz، pre-deploy-*.sql.gz، nightly-*.sql.gz.enc و nightly-db-*.sql.gz.gpg (scripts/backup-nightly.sh).
# فایل رمزشده با BACKUP_KEY_FILE (پیش‌فرض /root/.pasineh-backup-key) باز می‌شود. مسیر کلید به openssl یا gpg داده می‌شود و خود کلید
# در آرگومان پردازش، خروجی یا لاگ نمی‌آید. اگر کنار فایل .sha256 باشد، اول همان سنجیده می‌شود.
# دادن مسیر یک فایل، امکان بررسی بکاپ‌های قدیمی را حفظ می‌کند.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
source scripts/backup-set.sh

OUT="${BACKUP_DIR:-backups}"
DRILL_LOG="${BACKUP_DRILL_LOG:-$OUT/restore-drills.log}"
FILE="${1:-}"
PAIR_DIRECTORY=""
PAIR_STAMP=""
MEDIA=""
if [[ -d "$FILE" ]]; then
  PAIR_DIRECTORY=${FILE%/}
  pair_name=${PAIR_DIRECTORY##*/}
  PAIR_STAMP=${pair_name#nightly-}
  [[ "$pair_name" == "nightly-$PAIR_STAMP" ]] || { echo "❌ نام پوشهٔ جفت‌بکاپ معتبر نیست." >&2; exit 1; }
elif [[ -z "$FILE" ]]; then
  available=""
  if [[ -d "$OUT" ]]; then available=$(backup_set_candidates "$OUT"); fi
  IFS=$'\t' read -r PAIR_STAMP relative _ <<< "$available"
  if [[ -n "$PAIR_STAMP" ]]; then
    PAIR_DIRECTORY="$OUT/$relative"
  else
    FILE=$(ls -1t "$OUT"/db-*.sql.gz "$OUT"/pre-deploy-*.sql.gz "$OUT"/nightly-*.sql.gz.enc 2>/dev/null | head -n 1 || true)
  fi
fi
if [[ -n "$PAIR_DIRECTORY" ]]; then
  backup_set_check "$PAIR_DIRECTORY" "$PAIR_STAMP"
  FILE="$PAIR_DIRECTORY/nightly-db-$PAIR_STAMP.sql.gz.gpg"
  MEDIA="$PAIR_DIRECTORY/nightly-media-$PAIR_STAMP.tar.gz.gpg"
fi
if [ -z "$FILE" ] || [ ! -f "$FILE" ]; then
  echo "❌ جفت‌بکاپ کامل یا فایل بکاپ قدیمی پیدا نشد. برای بررسی یک فایل، مسیرش را مستقیم بدهید." >&2
  exit 1
fi
if [[ -z "$MEDIA" && -f "$FILE.sha256" ]]; then
  (cd "$(dirname "$FILE")" && sha256sum -c --quiet "$(basename "$FILE").sha256") || { echo "❌ checksum فایل نمی‌خواند؛ فایل خراب یا ناقص است." >&2; exit 1; }
fi
need_key() {
  KEY_FILE="${BACKUP_KEY_FILE:-/root/.pasineh-backup-key}"
  if [ ! -r "$KEY_FILE" ]; then
    echo "❌ فایل کلید خوانده نشد؛ مسیر آن را در BACKUP_KEY_FILE بدهید." >&2
    exit 1
  fi
}
gpg_decrypt() {
  gpg --batch --quiet --pinentry-mode loopback --passphrase-file "$KEY_FILE" --decrypt "$1"
}
case "$FILE" in
  *.tar.gz.gpg)
    need_key
    if ! count=$(gpg_decrypt "$FILE" | tar -tzf - | wc -l) || [ "$count" -lt 1 ]; then
      echo "❌ آرشیو فایل‌ها باز نشد: کلید نادرست است یا فایل خراب یا دستکاری شده است." >&2
      exit 1
    fi
    echo "✅ آرشیو فایل‌ها باز شد و ${count} مورد دارد: $FILE"
    exit 0
    ;;
  *.sql.gz.enc|*.sql.gz.gpg) need_key ;;
  *.sql.gz) ;;
  *)
    echo "❌ قالب فایل شناخته نشد؛ فقط .sql.gz، .sql.gz.enc، .sql.gz.gpg و .tar.gz.gpg پذیرفته می‌شود." >&2
    exit 1
    ;;
esac

SOURCE="$(cd "$(dirname "$FILE")" && (pwd -W 2>/dev/null || pwd))/$(basename "$FILE")"
NAME="pasineh_backup_verify_$$_$RANDOM"
TABLES="organizations users products warehouses inventories stock_movements stock_documents orders audit_logs"
REQUIRED="organizations alembic_version"
cleanup() { docker rm -fv "$NAME" >/dev/null 2>&1 || true; }

echo "📦 بکاپ: $FILE ($(du -h "$FILE" | cut -f1))"
# بدون شبکه و بدون پورت باز: این کانتینر به هیچ سرویسی دسترسی ندارد. بکاپ فقط‌خواندنی وصل می‌شود.
docker run -d --name "$NAME" --network none --mount "type=bind,source=$SOURCE,target=/backup/source,readonly" \
  -e POSTGRES_PASSWORD=verify -e POSTGRES_DB=logitrack postgres:16-alpine >/dev/null
trap cleanup EXIT
ready=0
for _ in $(seq 1 60); do
  if docker exec "$NAME" sh -c 'pg_isready -q -U postgres -d logitrack && psql -U postgres -d logitrack -c "select 1"' >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 1
done
if [ "$ready" -ne 1 ]; then
  echo "❌ کانتینر موقت بالا نیامد." >&2
  exit 1
fi

RESTORE_STARTED=$(date +%s)
BACKUP_AGE_SECONDS=$((RESTORE_STARTED - $(date -r "$FILE" +%s)))
case "$FILE" in
  *.enc)
    # تصویر postgres ابزار openssl ندارد: روی میزبان باز می‌شود و فقط داخل همین کانتینر موقت می‌ماند
    openssl enc -d -aes-256-cbc -pbkdf2 -pass "file:$KEY_FILE" -in "$FILE" | docker exec -i "$NAME" sh -c 'cat > /tmp/restore.sql.gz'
    ;;
  *.gpg)
    # gpg با بررسی یکپارچگی (MDC) باز می‌کند؛ متن ساده فقط داخل همین کانتینر موقت است
    if ! gpg_decrypt "$FILE" | docker exec -i "$NAME" sh -c 'cat > /tmp/restore.sql.gz'; then
      echo "❌ بکاپ باز نشد: کلید نادرست است یا فایل خراب یا دستکاری شده است." >&2
      exit 1
    fi
    ;;
  *)
    docker exec "$NAME" cp /backup/source /tmp/restore.sql.gz
    ;;
esac
docker exec "$NAME" gzip -t /tmp/restore.sql.gz
# فایل نیمه‌کاره ممکن است gzip سالم داشته باشد؛ pg_dump فقط در پایان کار این خط را می‌نویسد
if ! docker exec "$NAME" sh -c 'gunzip -c /tmp/restore.sql.gz | tail -n 5 | grep -q "PostgreSQL database dump complete"'; then
  echo "❌ dump ناقص است: خط پایان pg_dump در فایل نیست." >&2
  exit 1
fi
echo "♻️  بازیابی در دیتابیس موقت..."
# dump مالکیت و مجوزهای نقش‌های جدا را نگه می‌دارد. در تمرین، این دو نقش فقط برای بازیابی مالکیت‌اند.
docker exec -i "$NAME" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d logitrack \
  -v "runtime_role=${APP_DB_USER:-pasineh_app}" -v "migration_role=${MIGRATION_DB_USER:-pasineh_migrator}" <<'SQL'
SELECT DISTINCT format('CREATE ROLE %I NOLOGIN', role_name)
FROM (VALUES (:'runtime_role'), (:'migration_role')) AS restore_roles(role_name)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name)
\gexec
SQL
docker exec "$NAME" sh -c 'set -o pipefail; gunzip -c /tmp/restore.sql.gz | psql -q -v ON_ERROR_STOP=1 -U postgres -d logitrack' >/dev/null
SCOPE=database
MEDIA_FILES=0
if [[ -n "$MEDIA" ]]; then
  SCOPE=pair
  echo "♻️  بازیابی فایل‌ها در همان محیط موقت..."
  MEDIA_FILES=$(gpg_decrypt "$MEDIA" | docker exec -i "$NAME" sh -ec \
    'mkdir /tmp/restore-media; tar xzf - -C /tmp/restore-media; find /tmp/restore-media -type f | wc -l')
fi
RESTORE_SECONDS=$(( $(date +%s) - RESTORE_STARTED ))

count() { docker exec "$NAME" psql -U postgres -d logitrack -tAc "SELECT count(*) FROM $1" 2>/dev/null | tr -d '[:space:]'; }
status=0
printf "%-18s %12s\n" "جدول" "ردیف"
for TABLE in $TABLES; do
  restored=$(count "$TABLE" || true)
  mark="✓"
  if [ -z "$restored" ]; then mark="✗"; status=1; fi
  printf "%-18s %12s  %s\n" "$TABLE" "${restored:-?}" "$mark"
done
for TABLE in $REQUIRED; do
  restored=$(count "$TABLE" || true)
  if [ -z "$restored" ] || [ "$restored" = "0" ]; then
    echo "✗ جدول $TABLE خالی است یا وجود ندارد." >&2
    status=1
  fi
done

BACKUP_AGE_MINUTES=$((BACKUP_AGE_SECONDS / 60))
DRILL_LABEL="${DRILL_ENV:-unlabeled}"
echo "🏷️  محیط: $DRILL_LABEL"
echo "⏱️  عمر بکاپ هنگام تمرین: ${BACKUP_AGE_SECONDS} ثانیه — زمان باز کردن و بازیابی: ${RESTORE_SECONDS} ثانیه"
mkdir -p -- "$(dirname "$DRILL_LOG")"
echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) env=${DRILL_LABEL} file=$(basename "$FILE") scope=${SCOPE} rpo_minutes=${BACKUP_AGE_MINUTES} backup_age_seconds=${BACKUP_AGE_SECONDS} rto_seconds=${RESTORE_SECONDS} media_files=${MEDIA_FILES} status=${status}" >> "$DRILL_LOG"
version=$(docker exec "$NAME" psql -U postgres -d logitrack -tAc "SELECT version_num FROM alembic_version" | tr -d '[:space:]')
echo "🧬 نسخه دیتابیس در بکاپ: $version"
if [ "$status" -eq 0 ]; then
  if [[ "$SCOPE" == pair ]]; then
    echo "✅ دیتابیس و ${MEDIA_FILES} فایل در محیط موقت بازیابی شدند."
  else
    echo "✅ بازیابی بکاپ دیتابیس در محیط موقت موفق بود."
  fi
else
  echo "❌ بکاپ ناقص است؛ اسکریپت بکاپ شبانه را بررسی کنید." >&2
fi
exit "$status"
