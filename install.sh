#!/bin/bash
# Installe Nghma dans ~/.local/share/nghma + raccourci dans le menu des applications
set -e
SRC="$(cd "$(dirname "$0")" && pwd)"
DEST="$HOME/.local/share/nghma"
mkdir -p "$DEST" "$HOME/.local/bin" "$HOME/.local/share/applications" "$HOME/.local/share/icons/hicolor/scalable/apps"

cp -r "$SRC/server.py" "$SRC/main.py" "$SRC/web" "$DEST/"

if [ ! -x "$DEST/.venv/bin/python" ]; then
  python3 -m venv --system-site-packages --without-pip "$DEST/.venv"
  curl -sSL https://bootstrap.pypa.io/get-pip.py -o /tmp/get-pip.py
  "$DEST/.venv/bin/python" /tmp/get-pip.py -q
fi
"$DEST/.venv/bin/python" -m pip install -q -U yt-dlp pywebview

cat > "$HOME/.local/bin/nghma" <<EOF
#!/bin/bash
# met a jour yt-dlp en arriere-plan (YouTube change souvent)
( "$DEST/.venv/bin/python" -m pip install -q -U yt-dlp >/dev/null 2>&1 & )
exec "$DEST/.venv/bin/python" "$DEST/main.py" "\$@"
EOF
chmod +x "$HOME/.local/bin/nghma"

cp "$SRC/web/icon.svg" "$HOME/.local/share/icons/hicolor/scalable/apps/nghma.svg"
python3 - <<'PYEOF' 2>/dev/null || true
import os, gi
gi.require_version('GdkPixbuf', '2.0')
from gi.repository import GdkPixbuf
src = os.path.expanduser('~/.local/share/icons/hicolor/scalable/apps/nghma.svg')
for s in (48, 128, 256):
    d = os.path.expanduser(f'~/.local/share/icons/hicolor/{s}x{s}/apps')
    os.makedirs(d, exist_ok=True)
    GdkPixbuf.Pixbuf.new_from_file_at_size(src, s, s).savev(f'{d}/nghma.png', 'png', [], [])
PYEOF
gtk-update-icon-cache -f -t "$HOME/.local/share/icons/hicolor" 2>/dev/null || true
cat > "$HOME/.local/share/applications/nghma.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Nghma
GenericName=Lecteur de musique
Comment=Écouter et télécharger de la musique, même hors-ligne
Exec=$HOME/.local/bin/nghma
Icon=nghma
Terminal=false
Categories=AudioVideo;Audio;Player;
StartupWMClass=nghma
EOF
update-desktop-database "$HOME/.local/share/applications" 2>/dev/null || true
if [ -d "$HOME/Bureau" ]; then DESK="$HOME/Bureau"; else DESK="$HOME/Desktop"; fi
if [ -d "$DESK" ]; then
  cp "$HOME/.local/share/applications/nghma.desktop" "$DESK/"
  chmod +x "$DESK/nghma.desktop"
  gio set "$DESK/nghma.desktop" metadata::trusted true 2>/dev/null || true
fi
echo "Nghma installé ✔  (menu Applications > Son et vidéo > Nghma)"
