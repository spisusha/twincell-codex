#!/bin/bash
set -euo pipefail
export PATH="$HOME/.local/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
cd "$(dirname "$0")"
base="$PWD"
dest="$HOME/Applications/TwinCell Codex.app"
legacy_dest="$HOME/Applications/Codex Limits.app"
if [ "$(uname -s)" != Darwin ]; then echo "Нужна macOS 13 или новее"; exit 1; fi
if [ "$(sw_vers -productVersion | cut -d. -f1)" -lt 13 ]; then echo "Нужна macOS 13 или новее"; exit 1; fi
test -f "$base/src/main.cjs"
test -f "$base/package.json"

build_icns() {
  local icon_src="$1"
  local icon_out="$2"
  local work="$3"
  mkdir -p "$work/AppIcon.iconset"
  for px in 16 32 128 256 512; do
    sips -z "$px" "$px" "$icon_src" --out "$work/AppIcon.iconset/icon_${px}x${px}.png" >/dev/null
    sips -z "$((px*2))" "$((px*2))" "$icon_src" --out "$work/AppIcon.iconset/icon_${px}x${px}@2x.png" >/dev/null
  done
  iconutil -c icns "$work/AppIcon.iconset" -o "$icon_out"
}

find_existing_codex() {
  if command -v codex >/dev/null 2>&1; then command -v codex; return 0; fi
  for p in \
    /Applications/Codex.app/Contents/Resources/codex \
    "$HOME/Applications/Codex.app/Contents/Resources/codex" \
    /opt/homebrew/bin/codex \
    /usr/local/bin/codex \
    "$HOME/.local/bin/codex"; do
    if [ -x "$p" ]; then echo "$p"; return 0; fi
  done
  return 1
}

link_bundled_codex() {
  local target="$1"
  [ -x "$target" ] || return 0
  mkdir -p "$HOME/.local/bin"
  ln -sf "$target" "$HOME/.local/bin/codex"
  local path_line='export PATH="$HOME/.local/bin:$PATH"'
  for rc in "$HOME/.zshrc" "$HOME/.zprofile"; do
    if [ ! -f "$rc" ] || ! grep -Fq '.local/bin' "$rc"; then
      printf '\n# TwinCell Codex CLI\n%s\n' "$path_line" >> "$rc"
    fi
  done
  echo "Codex CLI подключён в ~/.local/bin/codex (доступен в терминале и агентах)."
}

# Stop legacy Codex Limits.app if present
if [ -e "$legacy_dest" ]; then
  osascript -e 'tell application "Codex Limits" to quit' >/dev/null 2>&1 || true
  pkill -x "Codex Limits" >/dev/null 2>&1 || true
  sleep 0.5
fi

# Fast in-place update if TwinCell Codex.app is already installed
if [ -e "$dest" ]; then
  echo "Обновление установленного TwinCell Codex в ${dest}..."
  osascript -e 'tell application "TwinCell Codex" to quit' >/dev/null 2>&1 || true
  sleep 1
  pkill -x "TwinCell Codex" >/dev/null 2>&1 || true
  pkill -f "$dest/Contents/MacOS/" >/dev/null 2>&1 || true
  sleep 0.5
  resources="$dest/Contents/Resources"
  app="$resources/app"
  temp="$(mktemp -d "$HOME/Applications/.twincell-upd.XXXXXXXX")"
  trap 'if [[ "$temp" == "$HOME/Applications/.twincell-upd."* && -d "$temp" ]]; then rm -rf -- "$temp"; fi' EXIT
  rm -rf "$app/src"
  cp -R "$base/src" "$app/"
  cp "$base/package.json" "$app/"
  build_icns "$app/src/icon.png" "$resources/Limits.icns" "$temp"
  if [ -x "$app/tools/codex" ] && ! command -v codex >/dev/null 2>&1; then
    link_bundled_codex "$app/tools/codex"
  fi
  echo "Переподпись приложения…"
  codesign --force --sign - "$dest"
  codesign --verify --deep --strict "$dest"
  open "$dest"
  echo "Готово. TwinCell Codex обновлён и запущен."
  exit 0
fi

arch="$(uname -m)"
if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" = 1 ]; then arch=arm64; fi
case "$arch" in
  arm64)
    triple=aarch64
    electron_hash=4b70082b29acbb746d1a0d4f20290ca7f988f2c07a29a2082b2b3b88bac79b1e
    codex_hash=076dfdc04ee919e3a68f295fa8bca60c8c2e2f8420411ee9419739a611e9677b7c515927a3d012ddd34f129ae6ec0cd91f0de47f623a51ffae3857e319e8042d
    ;;
  x86_64)
    arch=x64
    triple=x86_64
    electron_hash=5f24b6b10fdc4c40ca1ff4927cc4f7f29a3743f63230a4970d10c282f5b8ab2f
    codex_hash=86b2fd350c07f44d16a8af18a1fa9ee9f8a91355c3497c7f0b67f048e6a05dd4d17236173ab7d0f5f48229a2995ebff19b8dc04ddb114a3186027f082611a684
    ;;
  *) echo "Процессор не поддерживается"; exit 1;;
esac

mkdir -p "$HOME/Applications"
temp="$(mktemp -d "$HOME/Applications/.twincell-build.XXXXXXXX")"
trap 'if [[ "$temp" == "$HOME/Applications/.twincell-build."* && -d "$temp" ]]; then rm -rf -- "$temp"; fi' EXIT
cd "$temp"
echo "Установка TwinCell Codex для $arch. Загрузка Electron…"
curl -fL --proto '=https' --proto-redir '=https' --retry 2 -o electron.zip "https://github.com/electron/electron/releases/download/v45.8.2/electron-v45.8.2-darwin-$arch.zip"
echo "$electron_hash  electron.zip" | shasum -a 256 -c -
ditto -x -k electron.zip "$temp"
plist=Electron.app/Contents/Info.plist
resources=Electron.app/Contents/Resources
app="$resources/app"
mkdir -p "$app/tools"
cp -R "$base/src" "$app/"
cp "$base/package.json" "$app/"

need_link_codex=0
existing_codex=""
if existing_codex="$(find_existing_codex)"; then
  echo "Найден уже установленный Codex ($existing_codex) — повторная загрузка не требуется."
else
  echo "Установленный Codex CLI не найден. Загрузка официального Codex CLI…"
  curl -fL --proto '=https' --proto-redir '=https' --retry 2 -o codex.tgz "https://registry.npmjs.org/@openai/codex/-/codex-0.172.0-darwin-$arch.tgz"
  echo "$codex_hash  codex.tgz" | shasum -a 512 -c -
  tar -xOf codex.tgz "package/vendor/$triple-apple-darwin/bin/codex" > "$app/tools/codex"
  chmod 755 "$app/tools/codex"
  "$app/tools/codex" --version
  need_link_codex=1
fi

mv "$resources/default_app.asar" "$temp/default_app.asar"
plutil -replace CFBundleDisplayName -string 'TwinCell Codex' "$plist"
plutil -replace CFBundleName -string 'TwinCell Codex' "$plist"
plutil -replace CFBundleIdentifier -string 'local.twincell.codex' "$plist"
build_icns "$app/src/icon.png" "$resources/Limits.icns" "$temp"
plutil -replace CFBundleIconFile -string 'Limits.icns' "$plist"
echo "Локальная подпись приложения…"
codesign --force --sign - Electron.app
codesign --verify --deep --strict Electron.app
if [ -e "$dest" ]; then echo "Папка уже существует"; exit 1; fi
mv Electron.app "$dest"
if [ "$need_link_codex" = "1" ]; then
  link_bundled_codex "$dest/Contents/Resources/app/tools/codex"
fi
open "$dest"
echo "Готово. TwinCell Codex установлен в $dest"
