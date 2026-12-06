#!/usr/bin/env bash
# Nightly backup: consistent DB snapshot + photos. Run by castomo-backup.timer (see README, "Backups").
# Optional: set BACKUP_BUCKET=gs://your-bucket/castomo to also copy off the VM (gsutil must be authorised).
set -euo pipefail
APP_DIR="${APP_DIR:-/opt/castomo}"
export DATA_DIR="${DATA_DIR:-/var/lib/castomo}"
OUT="${BACKUP_DIR:-$DATA_DIR/backups}"
node "$APP_DIR/backup.js" "$OUT"
if [ -n "${BACKUP_BUCKET:-}" ]; then
  gsutil -q -m rsync -r "$OUT" "$BACKUP_BUCKET/db"
  gsutil -q -m rsync -r "$DATA_DIR/uploads" "$BACKUP_BUCKET/uploads"
fi
