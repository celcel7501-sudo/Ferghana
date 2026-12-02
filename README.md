# Ferghana Podcasts

Page web présentant le podcast Ferghana avec un lecteur intégré (widget Ausha) et un hôte vocal français (Grok Voice).

## Démarrage

```bash
npm install
export XAI_API_KEY=…   # requis pour l’hôte vocal
npm start
```

L'application est ensuite disponible sur [http://localhost:3000](http://localhost:3000).

## Hôte vocal

Le panneau **Hôte vocal** ouvre une session Grok Speech-to-Speech en français :

- le serveur mint un jeton éphémère via `POST /api/realtime/session` (la clé `XAI_API_KEY` ne quitte pas le serveur)
- le navigateur se connecte à `wss://api.x.ai/v1/realtime?model=grok-voice-latest`
- transcription biaisée en français (`language_hint: fr`) + recherche web pour les épisodes

Casque recommandé pour éviter l’écho micro/haut-parleur.

## Architecture

- `server.js` — Express : fichiers statiques + jeton éphémère xAI
- `public/` — page statique (HTML/CSS/JS), aucune étape de build nécessaire
- `public/voice.js` — client audio duplex (micro → WebSocket → lecture PCM)
