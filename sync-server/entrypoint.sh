#!/bin/sh
set -e

DATA_DIR="${DATA_DIR:-/data}"
mkdir -p "$DATA_DIR/history"

export CAN_DROP_TO_NODE=0
if [ "$(id -u)" = "0" ]; then
  chown -R 1000:1000 "$DATA_DIR" 2>/dev/null || true
  chmod -R u+rwX "$DATA_DIR" 2>/dev/null || true
  if su -s /bin/sh node -c "touch '$DATA_DIR/.probe' && rm -f '$DATA_DIR/.probe' && touch '$DATA_DIR/history/.probe' && rm -f '$DATA_DIR/history/.probe'" 2>/dev/null; then
    export CAN_DROP_TO_NODE=1
  fi
fi

exec node /app/server.mjs
