#!/usr/bin/env bash
# ساختار مشترک جفت‌بکاپ‌های شبانه و نسخه‌های قدیمی با فایل‌های کنار هم.

backup_stamp_valid() {
  [[ "$1" =~ ^[0-9]{8}-[0-9]{4}([0-9]{2})?$ ]]
}

backup_set_files() {
  local stamp=$1
  printf '%s\n' "nightly-db-$stamp.sql.gz.gpg" "nightly-db-$stamp.sql.gz.gpg.sha256" \
    "nightly-media-$stamp.tar.gz.gpg" "nightly-media-$stamp.tar.gz.gpg.sha256"
}

backup_set_exists() {
  local directory=$1 stamp=$2 file
  backup_stamp_valid "$stamp" || return 1
  while IFS= read -r file; do
    [[ -f "$directory/$file" && -s "$directory/$file" && ! -L "$directory/$file" ]] || return 1
  done < <(backup_set_files "$stamp")
}

backup_set_check() (
  local directory=$1 stamp=$2 file digest recorded extra sum
  [[ ! -L "$directory" ]] && backup_set_exists "$directory" "$stamp" || { echo "❌ جفت‌بکاپ $stamp کامل نیست." >&2; return 1; }
  cd -- "$directory" || return 1
  for file in "nightly-db-$stamp.sql.gz.gpg" "nightly-media-$stamp.tar.gz.gpg"; do
    read -r digest recorded extra < "$file.sha256" || return 1
    recorded=${recorded%$'\r'}
    if [[ ! "$digest" =~ ^[0-9a-fA-F]{64}$ || "${recorded#\*}" != "$file" || -n "$extra" ]]; then
      echo "❌ فایل بررسی یکپارچگی $file معتبر نیست." >&2
      return 1
    fi
    sum=$(sha256sum -- "$file") || return 1
    if [[ "${sum%% *}" != "${digest,,}" ]]; then
      echo "❌ checksum فایل $file نمی‌خواند." >&2
      return 1
    fi
  done
)

backup_set_candidates() (
  set -o pipefail
  local root=$1 db stamp directory relative size
  cd -- "$root" || return 1
  for db in nightly-*/nightly-db-*.sql.gz.gpg nightly-db-*.sql.gz.gpg; do
    [[ -f "$db" ]] || continue
    stamp=${db##*/nightly-db-}
    stamp=${stamp#nightly-db-}
    stamp=${stamp%.sql.gz.gpg}
    backup_stamp_valid "$stamp" || continue
    directory=${db%/*}
    if [[ "$directory" == "$db" ]]; then
      relative=.
    else
      [[ "$directory" == "nightly-$stamp" && ! -L "$directory" ]] || continue
      relative=$directory
    fi
    backup_set_exists "$relative" "$stamp" || continue
    size=$(du -k -- "$db" "$relative/nightly-media-$stamp.tar.gz.gpg" | awk '{total+=$1} END {print total}') || return 1
    printf '%s\t%s\t%s\n' "$stamp" "$relative" "$size"
  done | LC_ALL=C sort -k1,1r -k2,2r
)

backup_set_remove_files() {
  local directory=$1 stamp=$2 file
  backup_stamp_valid "$stamp" || return 1
  while IFS= read -r file; do
    rm -f -- "$directory/$file" || return 1
  done < <(backup_set_files "$stamp")
}

backup_set_publish() {
  local root=$1 stage=$2 stamp=$3 destination
  backup_stamp_valid "$stamp" || return 1
  destination="$root/nightly-$stamp"
  [[ "${stage%/*}" == "$root" && "${stage##*/}" == .pending-"$stamp".* && -d "$stage" && ! -L "$stage" ]] || return 1
  if [[ -e "$destination" || -L "$destination" ]]; then
    echo "❌ نسخهٔ $stamp در مقصد وجود دارد." >&2
    return 1
  fi
  mv -T -- "$stage" "$destination"
}
