# Nghma 🎵

Lecteur de musique **Desktop (Linux)** & **iPhone (iOS)** — streaming en ligne + téléchargement & écoute hors-ligne, sans publicité.

## Fonctionnalités
- **En ligne** : Recherche instantanée et streaming audio M4A haute qualité.
- **Hors-ligne (sans Wi-Fi)** : Téléchargement des titres et pochettes sur l'appareil (`~/Music/Nghma` sur Linux, stockage interne `Filesystem` sur iPhone). Passage automatique en mode hors-ligne.
- **Playlists & Titres likés** : Téléchargement automatique optionnel des titres likés, file d'attente, lecture aléatoire et répétition.
- **iPhone (iOS)** :
  - Interface mobile adaptée (barre d'onglets en bas, Dynamic Island / Safe Area, mini-lecteur + lecteur plein écran).
  - **Audio en arrière-plan** (`UIBackgroundModes: audio` + `AVAudioSession.Category.playback`) : la musique continue même écran verrouillé avec contrôles sur l'écran de verrouillage.
  - Moteur autonome intégré (aucun serveur PC requis).

## Structure du projet
- `web/` : Interface HTML/CSS/JS responsive (Desktop + iPhone) et moteur iOS autonome (`CapacitorHttp` + `Filesystem`).
- `ios-assets/` : Ressources et script de configuration native Xcode iOS (`setup-ios.mjs`, icône 1024×1024, Splash sombre, Background Audio `AVAudioSession`).
- `codemagic.yaml` : Pipeline CI Codemagic générant automatiquement `Nghma.ipa` (Unsigned IPA installable gratuitement via **Sideloadly**, **AltStore** ou **SideStore**).
- `main.py` & `server.py` : Application et serveur local pour Linux Desktop (`pywebview` + `yt-dlp`).
- `install.sh` : Installation en une commande sur Linux.

## Build iPhone (`.ipa`) avec Codemagic
1. Connectez ce dépôt GitHub sur [Codemagic](https://codemagic.io/).
2. Lancez le workflow **`Nghma iOS (Unsigned IPA)`** (`codemagic.yaml`).
3. Téléchargez **`Nghma.ipa`** dans les *Artifacts* à la fin du build.
4. Installez `Nghma.ipa` sur votre iPhone avec **Sideloadly**, **AltStore** ou **SideStore** (gratuit avec un Apple ID classique).

## Installation sur Linux Desktop
```bash
bash install.sh
```
