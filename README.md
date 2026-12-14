# Nghma 🎵

Lecteur de musique desktop pour Linux (streaming en ligne + téléchargement & écoute hors-ligne, sans publicité).

## Structure du projet
- `main.py` : Lanceur de l'application de bureau (`pywebview` GTK, avec fallback navigateur en mode `--app`).
- `server.py` : Serveur local HTTP (`127.0.0.1:47823`) gérant la recherche, le proxy streaming audio HTTP Range, les téléchargements hors-ligne (`~/Music/Nghma`) et les playlists.
- `web/index.html` : Structure HTML de l'interface.
- `web/style.css` : Styles CSS (thème sombre inspiré de Spotify).
- `web/app.js` : Logique frontend (lecteur audio, file d'attente, playlists, détection automatique en ligne / hors-ligne, raccourcis clavier & MediaSession).
- `web/icon.svg` : Icône vectorielle de l'application.
- `install.sh` : Script d'installation automatique sur Linux (`~/.local/share/nghma`, lanceur `~/.local/bin/nghma`, icônes et entrée `.desktop`).
- `requirements.txt` : Dépendances Python (`yt-dlp`, `pywebview`).

## Installation sur Linux
```bash
bash install.sh
```

## Lancement manuel (sans installation)
```bash
python3 -m venv --system-site-packages .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python main.py
```
