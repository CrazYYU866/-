#!/usr/bin/env bash
# Приложение для Expo Go на iPhone/Android. Использование: bash infra/codespace/expo.sh client|partner
#
# В Codespaces телефон подключается через публичный адрес самого Codespaces (https://<имя>-<порт>.app.github.dev):
# не нужны ни аккаунт Expo, ни сторонний туннель, ни новые пакеты. Перед показом QR-кода выполняется проверка
# (infra/codespace/check.cjs): тестовая база, нет реальных данных и платежей, демо-входы работают, API и приложение
# открываются из интернета, по QR-коду открывается именно это приложение.
# Код собирается в рабочем режиме (--no-dev --minify) — скорость близка к настоящему приложению.
# DEV=1 bash infra/codespace/expo.sh partner — режим разработки (подробные ошибки на экране, медленнее).
set -euo pipefail
APP="${1:-}"
case "$APP" in
  client) PORT=8081; NAME="Ковш на Час" ;;
  partner) PORT=8082; NAME="Ковш на Час Партнёр" ;;
  *) echo "Укажите: client или partner"; exit 1 ;;
esac
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
LOG_DIR="${KOVSH_DEMO_DIR:-$HOME/.kovsh-demo}/logs"
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/expo-$APP.log"

if [ -n "${CODESPACE_NAME:-}" ]; then
  DOMAIN="${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN:-app.github.dev}"
  API="https://${CODESPACE_NAME}-3000.${DOMAIN}"
  PUBLIC="https://${CODESPACE_NAME}-${PORT}.${DOMAIN}"
  GO_URL="exps://${CODESPACE_NAME}-${PORT}.${DOMAIN}"
  # Адреса в описании приложения — публичные, а не внутренние адреса Codespaces.
  export EXPO_PACKAGER_PROXY_URL="$PUBLIC"
else
  # Ноутбук: телефон в той же Wi-Fi сети.
  API="${EXPO_PUBLIC_API_URL:?укажите EXPO_PUBLIC_API_URL=http://<IP ноутбука в Wi-Fi>:3000}"
  HOST="$(echo "$API" | sed -E 's#^https?://([^:/]+).*#\1#')"
  PUBLIC="http://${HOST}:${PORT}"
  GO_URL="exp://${HOST}:${PORT}"
  export REACT_NATIVE_PACKAGER_HOSTNAME="$HOST" KOVSH_PUBLIC_URL_3000="$API" "KOVSH_PUBLIC_URL_${PORT}=$PUBLIC"
fi

echo "▶ Проверка стенда перед раздачей приложения"
node "$ROOT/infra/codespace/check.cjs" || { echo "Исправьте замечания и запустите снова."; exit 1; }

echo "▶ Запуск «$NAME» (порт $PORT, первый запуск — 1–3 минуты)"
pkill -f "expo start.*--port $PORT" 2>/dev/null || true
MODE=(--no-dev --minify)
[ "${DEV:-0}" = "1" ] && MODE=()
cd "$ROOT/apps/$APP"
EXPO_PUBLIC_API_URL="$API" CI=1 nohup npx expo start --go --port "$PORT" "${MODE[@]}" > "$LOG" 2>&1 &
EXPO_PID=$!
trap 'kill $EXPO_PID 2>/dev/null || true' EXIT INT TERM
for _ in $(seq 1 120); do
  curl -fsS -o /dev/null "http://127.0.0.1:$PORT/status" 2>/dev/null && break
  kill -0 "$EXPO_PID" 2>/dev/null || { echo "Сервер Expo остановился, последние строки журнала:"; tail -n 30 "$LOG"; exit 1; }
  sleep 1
done

if [ -n "${CODESPACE_NAME:-}" ]; then
  for _ in 1 2 3 4 5; do
    gh codespace ports visibility "$PORT:public" -c "$CODESPACE_NAME" >/dev/null 2>&1 && break
    sleep 3
  done || true
fi

echo "▶ Проверка приложения по публичному адресу (заодно собирается код — телефон потом загрузит его быстрее)"
if ! node "$ROOT/infra/codespace/check.cjs" app "$APP"; then
  echo "⚠ Если порт $PORT не публичный: вкладка PORTS → правый клик по $PORT → Port Visibility → Public, затем запустите снова."
  exit 1
fi

node -e '
  const path = require("path");
  const cli = path.dirname(require.resolve("@expo/cli/package.json", { paths: [path.dirname(require.resolve("expo/package.json"))] }));
  require(path.join(cli, "build/src/utils/qr.js")).printQRCode(process.argv[1]).print();
' "$GO_URL"
cat <<TXT

════════════════ «$NAME» ════════════════
QR-код выше. iPhone — камерой; Android — «Scan QR code» в Expo Go.
Или вручную в Expo Go: ${GO_URL}
Адрес API в приложении: ${API}
Режим: $([ "${DEV:-0}" = "1" ] && echo "разработка" || echo "рабочий (как настоящее приложение)")
Держите этот терминал открытым, пока проверяете. Остановить — Ctrl+C.
═══════════════════════════════════════════════
TXT
wait "$EXPO_PID"
