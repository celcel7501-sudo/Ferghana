const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const XAI_API_KEY = process.env.XAI_API_KEY;
const CLIENT_SECRETS_URL = 'https://api.x.ai/v1/realtime/client_secrets';

app.use(express.json({ limit: '256kb' }));
app.use(express.static(path.join(__dirname, 'public')));

/**
 * Mint a short-lived ephemeral token for browser WebSocket auth.
 * The long-lived XAI_API_KEY never leaves the server.
 */
app.post('/api/realtime/session', async (_req, res) => {
  if (!XAI_API_KEY) {
    return res.status(503).json({
      error: 'XAI_API_KEY manquant',
      message:
        'Configurez XAI_API_KEY côté serveur pour activer l’hôte vocal Ferghana.',
    });
  }

  try {
    const upstream = await fetch(CLIENT_SECRETS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${XAI_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        expires_after: { seconds: 300 },
      }),
    });

    const body = await upstream.json().catch(() => ({}));
    if (!upstream.ok) {
      return res.status(upstream.status).json({
        error: 'Échec de création du jeton éphémère',
        details: body,
      });
    }

    // Normalize common response shapes from client_secrets.
    const value =
      body?.value ||
      body?.client_secret?.value ||
      body?.client_secret ||
      body?.secret;

    if (!value || typeof value !== 'string') {
      return res.status(502).json({
        error: 'Réponse client_secrets inattendue',
        details: { keys: Object.keys(body || {}) },
      });
    }

    return res.json({
      value,
      expires_at: body.expires_at || body.expires_after || null,
      model: 'grok-voice-latest',
    });
  } catch (err) {
    console.error('client_secrets error:', err.message);
    return res.status(502).json({
      error: 'Impossible de joindre l’API xAI',
      message: err.message,
    });
  }
});

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    voiceConfigured: Boolean(XAI_API_KEY),
  });
});

app.listen(PORT, () => {
  console.log(`Ferghana Podcasts démarré sur http://localhost:${PORT}`);
  console.log(
    XAI_API_KEY
      ? 'Hôte vocal Grok: prêt (XAI_API_KEY présent)'
      : 'Hôte vocal Grok: en attente de XAI_API_KEY'
  );
});
