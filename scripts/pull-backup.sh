#!/usr/bin/env bash
# دریافت تازه‌ترین جفت‌بکاپ منتشرشده و بررسی checksum پیش از انتشار کپی.
#
#   BACKUP_HOST=root@passineh.ir bash scripts/pull-backup.sh /c/PasinehBackups
#   BACKUP_LOCAL_SOURCE=/path/to/snapshots bash scripts/pull-backup.sh /path/to/separate-copy
#
# مقصد نباید داخل OneDrive یا این مخزن باشد. پیش از دریافت، فضای خالی سنجیده می‌شود و پس از دریافت، checksum.
# نگه‌داری: BACKUP_KEEP_COPIES نسخه آخر (پیش‌فرض ۷).
set -euo pipefail
umask 077

DEST="${1:-/c/PasinehBackups}"
KEEP="${BACKUP_KEEP_COPIES:-7}"
REMOTE_DIR="${BACKUP_REMOTE_DIR:-/opt/logitrack/backups}"
LOCAL_SOURCE="${BACKUP_LOCAL_SOURCE:-}"
SCRIPT_DIR=$(cd -- "$(dirname "$0")" && pwd -P)
REPO=$(cd -- "$SCRIPT_DIR/.." && pwd -P)
source "$SCRIPT_DIR/backup-set.sh"

[[ "$KEEP" =~ ^[1-9][0-9]*$ ]] || { echo "❌ تعداد نسخه‌های نگهداری باید عدد مثبت باشد." >&2; exit 1; }
DEST=$(realpath -m -- "$DEST")
case "${DEST,,}" in
  *onedrive*) echo "❌ مقصد داخل OneDrive است؛ بکاپ نباید به سرویس بیرونی همگام شود." >&2; exit 1 ;;
  "${REPO,,}"|"${REPO,,}"/*) echo "❌ مقصد داخل مخزن است؛ جای دیگری بدهید." >&2; exit 1 ;;
esac

if [[ -n "$LOCAL_SOURCE" ]]; then
  LOCAL_SOURCE=$(cd -- "$LOCAL_SOURCE" && pwd -P)
  case "${DEST,,}/" in
    "${LOCAL_SOURCE,,}/"*) echo "❌ برای کپی بکاپ، مقصدی جدا از مبدأ بدهید." >&2; exit 1 ;;
  esac
  case "${LOCAL_SOURCE,,}/" in
    "${DEST,,}/"*) echo "❌ مبدأ داخل مقصد است؛ مقصدی جدا بدهید." >&2; exit 1 ;;
  esac
  available=$(backup_set_candidates "$LOCAL_SOURCE")
else
  HOST="${BACKUP_HOST:?مقدار BACKUP_HOST را بدهید، مثلاً root@passineh.ir}"
  available=$(
    { cat "$SCRIPT_DIR/backup-set.sh"; printf '\n%s\n' 'backup_set_candidates "$1"'; } |
      ssh -- "$HOST" "$(printf 'bash -s -- %q' "$REMOTE_DIR")"
  )
fi
IFS=$'\t' read -r STAMP LOCATION SIZE <<< "$available"
if ! backup_stamp_valid "$STAMP" || [[ "$LOCATION" != . && "$LOCATION" != "nightly-$STAMP" ]] || [[ ! "$SIZE" =~ ^[0-9]+$ ]]; then
  echo "❌ جفت‌بکاپ کاملی در مبدأ پیدا نشد." >&2
  exit 1
fi

mkdir -p -- "$DEST"
DEST=$(cd -- "$DEST" && pwd -P)
target="$DEST/nightly-$STAMP"
if [[ -d "$target" ]]; then
  backup_set_check "$target" "$STAMP"
elif backup_set_exists "$DEST" "$STAMP"; then
  backup_set_check "$DEST" "$STAMP"
  target=$DEST
else
  need_kb=$((SIZE * 3))
  free_kb=$(df -Pk "$DEST" | awk 'NR==2 {print $4}')
  if [ "$free_kb" -lt "$need_kb" ]; then
    echo "❌ فضای خالی کافی نیست: ${free_kb}KB موجود، دست‌کم ${need_kb}KB لازم." >&2
    exit 1
  fi

  stage=$(mktemp -d "$DEST/.pending-$STAMP.XXXXXXXX")
  cleanup() {
    if [[ -d "$stage" ]]; then
      backup_set_remove_files "$stage" "$STAMP"
      rmdir -- "$stage"
    fi
  }
  trap cleanup EXIT
  files=()
  while IFS= read -r file; do
    if [[ -n "$LOCAL_SOURCE" ]]; then
      files+=("$LOCAL_SOURCE/$LOCATION/$file")
    else
      files+=("$HOST:$REMOTE_DIR/$LOCATION/$file")
    fi
  done < <(backup_set_files "$STAMP")
  if [[ -n "$LOCAL_SOURCE" ]]; then
    cp -p -- "${files[@]}" "$stage/"
  else
    scp -p -- "${files[@]}" "$stage/"
  fi
  backup_set_check "$stage" "$STAMP"
  backup_set_publish "$DEST" "$stage" "$STAMP"
fi

while IFS=$'\t' read -r old_stamp old_location _; do
  backup_set_remove_files "$DEST/$old_location" "$old_stamp"
  if [[ "$old_location" != . ]]; then rmdir -- "$DEST/$old_location"; fi
done < <(backup_set_candidates "$DEST" | tail -n +"$((KEEP + 1))")
echo "✅ جفت‌بکاپ $STAMP در $target تأیید شد."
