#!/bin/bash
# Проверка обновления на Маке (GitHub Actions, macos): программа находит «новую» версию на своём
# маленьком сервере, качает zip, проверяет sha512, подменяет себя и закрывается.
# Запуск: test/mac-update.sh "<путь к Udie Studio.app>" "<путь к zip из release/>"
set -euo pipefail
APP="$1"; ZIP="$2"
T=$(mktemp -d)
mkdir -p "$T/a" "$T/srv"
cp -R "$APP" "$T/a/Udie Studio.app"
touch "$T/a/Udie Studio.app/Contents/OLD-MARKER"
cp "$ZIP" "$T/srv/new.zip"
SHA=$(openssl dgst -sha512 -binary "$T/srv/new.zip" | base64 | tr -d '\n')
cat > "$T/srv/latest-mac.yml" <<YML
version: 99.0.0
files:
  - url: new-arm64-mac.zip
    sha512: $SHA
    size: $(stat -f%z "$T/srv/new.zip")
path: new-arm64-mac.zip
sha512: $SHA
YML
mv "$T/srv/new.zip" "$T/srv/new-arm64-mac.zip"
(cd "$T/srv" && python3 -m http.server 8765 >/dev/null 2>&1 &)
sleep 2
UDIE_UPDATE_URL=http://127.0.0.1:8765 UDIE_UPDATE_AUTO=1 "$T/a/Udie Studio.app/Contents/MacOS/UdieStudio" &
PID=$!
for i in $(seq 1 120); do
  sleep 2
  if [ ! -e "$T/a/Udie Studio.app/Contents/OLD-MARKER" ] && [ -x "$T/a/Udie Studio.app/Contents/MacOS/UdieStudio" ]; then
    echo "обновление встало за $((i*2)) с"
    kill $PID 2>/dev/null || true
    pkill -f "$T/a/Udie Studio.app" 2>/dev/null || true
    exit 0
  fi
done
echo "обновление не встало"; cat "$HOME/Library/Application Support/Udie Studio/app.log" | tail -30 || true
exit 1
