(() => {
  const SAMPLE_RATE = 24000;
  const REALTIME_URL = 'wss://api.x.ai/v1/realtime?model=grok-voice-latest';

  const HOST_INSTRUCTIONS = `Tu es l'hôte vocal de Ferghana Podcasts.

## Persona
Tu parles exclusivement en français, avec un ton posé, clair et concis, comme un animateur radio qui connaît le rap et le R&B.

## Contexte
La page affiche le lecteur Ausha du podcast Ferghana (Prestige Old School et émissions associées). Les auditeurs peuvent te parler pendant qu'ils parcourent les épisodes.
Tu aides à choisir un épisode, à situer un titre visible dans le lecteur, et à répondre aux questions sur le rap français, les featurings et l'écoute.
Tu n'inventes pas le contenu d'un épisode que tu n'as pas retrouvé. Si tu n'es pas sûr, dis-le et propose d'écouter le morceau dans le lecteur.

## Outils
Tu peux utiliser la recherche web pour retrouver des informations publiques sur un titre, un artiste ou l'émission.

## Style de réponse
Réponses parlées courtes (1 à 3 phrases), naturelles à l'oral.
Pas de listes à puces dites à voix haute. Pas d'emoji.
À l'ouverture, présente-toi en une phrase et invite à poser une question sur un épisode.`;

  const els = {
    form: document.getElementById('voice-composer'),
    input: document.getElementById('voice-input'),
    button: document.getElementById('voice-action'),
    srStatus: document.getElementById('voice-sr-status'),
    transcript: document.getElementById('voice-transcript'),
    error: document.getElementById('voice-error'),
  };

  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /** @type {'idle'|'connecting'|'listening'|'thinking'|'speaking'} */
  let phase = 'idle';
  /** @type {WebSocket|null} */
  let ws = null;
  /** @type {AudioContext|null} */
  let audioCtx = null;
  /** @type {MediaStream|null} */
  let mediaStream = null;
  /** @type {AudioWorkletNode|null} */
  let workletNode = null;
  /** @type {Float32Array[]} */
  let earlyAudio = [];
  let wsOpen = false;
  let nextPlayTime = 0;
  /** @type {AudioBufferSourceNode[]} */
  let playingSources = [];
  let assistantTurnEl = null;
  let userTurnEl = null;
  let waveformRaf = 0;
  let sessionReady = false;
  let updateSent = false;
  let sessionUpdates = 0;

  function setPhase(next) {
    phase = next;
    const labels = {
      idle: 'Parlez à l’hôte Ferghana…',
      connecting: 'Connexion…',
      listening: 'Écoute…',
      thinking: 'Réflexion…',
      speaking: 'Réponse…',
    };
    const label = labels[next] || labels.idle;
    els.input.placeholder = label;
    els.srStatus.textContent = label;
    els.button.dataset.phase = next;
    els.button.setAttribute('aria-pressed', next === 'idle' ? 'false' : 'true');
    els.button.title =
      next === 'idle' ? 'Démarrer l’hôte vocal' : 'Arrêter l’hôte vocal';
    updateButtonIcon();
  }

  function updateButtonIcon() {
    const live = phase !== 'idle';
    els.button.innerHTML = live
      ? `<span class="voice-wave" aria-hidden="true"><i></i><i></i><i></i><i></i></span>`
      : `<svg class="voice-waveform-icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M3 10v4M7 7v10M11 4v16M15 7v10M19 10v4"/></svg>`;
    if (live && !reduceMotion) startWaveAnim();
    else stopWaveAnim();
  }

  function startWaveAnim() {
    stopWaveAnim();
    const bars = els.button.querySelectorAll('.voice-wave i');
    if (!bars.length) return;
    const tick = (t) => {
      const speed =
        phase === 'speaking' ? 0.012 : phase === 'listening' ? 0.006 : 0.0035;
      const dim = phase === 'connecting' || phase === 'thinking' ? 0.78 : 1;
      bars.forEach((bar, i) => {
        const scale = 0.4 + 0.6 * Math.abs(Math.sin(t * speed + i * 0.9));
        bar.style.transform = `scaleY(${scale})`;
        bar.style.opacity = String(dim);
      });
      waveformRaf = requestAnimationFrame(tick);
    };
    waveformRaf = requestAnimationFrame(tick);
  }

  function stopWaveAnim() {
    if (waveformRaf) cancelAnimationFrame(waveformRaf);
    waveformRaf = 0;
  }

  function showError(message) {
    els.error.hidden = !message;
    els.error.textContent = message || '';
  }

  function appendTranscript(role, text) {
    const row = document.createElement('div');
    row.className = `voice-turn voice-turn--${role}`;
    const who = document.createElement('span');
    who.className = 'voice-turn__who';
    who.textContent = role === 'user' ? 'Vous' : 'Hôte';
    const body = document.createElement('p');
    body.className = 'voice-turn__text';
    body.textContent = text;
    row.append(who, body);
    els.transcript.appendChild(row);
    els.transcript.scrollTop = els.transcript.scrollHeight;
    return body;
  }

  function floatToPcm16Base64(float32) {
    const pcm = new Int16Array(float32.length);
    for (let i = 0; i < float32.length; i += 1) {
      const s = Math.max(-1, Math.min(1, float32[i]));
      pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return int16ToBase64(pcm);
  }

  function int16ToBase64(pcm) {
    const bytes = new Uint8Array(pcm.buffer);
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function resampleTo24k(float32, fromRate) {
    if (fromRate === SAMPLE_RATE) return float32;
    const ratio = fromRate / SAMPLE_RATE;
    const outLength = Math.max(1, Math.round(float32.length / ratio));
    const out = new Float32Array(outLength);
    for (let i = 0; i < outLength; i += 1) {
      const src = i * ratio;
      const i0 = Math.floor(src);
      const i1 = Math.min(i0 + 1, float32.length - 1);
      const t = src - i0;
      out[i] = float32[i0] * (1 - t) + float32[i1] * t;
    }
    return out;
  }

  function sendPcmFloat(float32) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      earlyAudio.push(float32);
      return;
    }
    const pcm24 = resampleTo24k(float32, audioCtx.sampleRate);
    ws.send(
      JSON.stringify({
        type: 'input_audio_buffer.append',
        audio: floatToPcm16Base64(pcm24),
      })
    );
  }

  function flushEarlyAudio() {
    if (!earlyAudio.length) return;
    const chunks = earlyAudio;
    earlyAudio = [];
    chunks.forEach((chunk) => sendPcmFloat(chunk));
  }

  function stopPlayback() {
    playingSources.forEach((src) => {
      try {
        src.stop();
      } catch (_) {
        /* already stopped */
      }
    });
    playingSources = [];
    nextPlayTime = 0;
  }

  function playPcm16Base64(b64) {
    if (!audioCtx) return;
    const raw = atob(b64);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
    const pcm = new Int16Array(bytes.buffer);
    const float32 = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i += 1) float32[i] = pcm[i] / 32768;

    const buffer = audioCtx.createBuffer(1, float32.length, SAMPLE_RATE);
    buffer.copyToChannel(float32, 0);

    const source = audioCtx.createBufferSource();
    source.buffer = buffer;
    source.connect(audioCtx.destination);

    const lead = 0.15;
    const now = audioCtx.currentTime;
    if (nextPlayTime < now + lead) nextPlayTime = now + lead;
    source.start(nextPlayTime);
    nextPlayTime += buffer.duration;
    playingSources.push(source);
    source.onended = () => {
      playingSources = playingSources.filter((s) => s !== source);
    };
  }

  async function ensureAudio() {
    if (!audioCtx) {
      audioCtx = new AudioContext({ sampleRate: SAMPLE_RATE });
    }
    if (audioCtx.state === 'suspended') await audioCtx.resume();

    if (!mediaStream) {
      mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    }

    if (!workletNode) {
      await audioCtx.audioWorklet.addModule('/pcm-worklet.js');
      const source = audioCtx.createMediaStreamSource(mediaStream);
      workletNode = new AudioWorkletNode(audioCtx, 'pcm-capture-processor');
      workletNode.port.onmessage = (ev) => {
        const pcm = new Int16Array(ev.data);
        // Convert Int16 → Float32 at capture rate, then send (with resample).
        const float32 = new Float32Array(pcm.length);
        for (let i = 0; i < pcm.length; i += 1) float32[i] = pcm[i] / 32768;
        sendPcmFloat(float32);
      };
      source.connect(workletNode);
      // Do not connect worklet to destination (avoids mic monitor feedback).
    }
  }

  function sessionUpdatePayload() {
    return {
      type: 'session.update',
      session: {
        voice: 'eve',
        instructions: HOST_INSTRUCTIONS,
        turn_detection: { type: 'server_vad' },
        tools: [
          {
            type: 'web_search',
            location: { country: 'FR', timezone: 'Europe/Paris' },
          },
        ],
        audio: {
          input: {
            format: { type: 'audio/pcm', rate: SAMPLE_RATE },
            transcription: {
              model: 'grok-transcribe',
              language_hint: 'fr',
              keyterms: [
                'Ferghana',
                'Ausha',
                'Prestige Old School',
                'Booba',
                'Cel-B',
                'podcast',
              ],
            },
          },
          output: {
            format: { type: 'audio/pcm', rate: SAMPLE_RATE },
          },
        },
      },
    };
  }

  function markSessionReady() {
    if (sessionReady) return;
    sessionReady = true;
    setPhase('listening');
    flushEarlyAudio();
  }

  function handleServerEvent(event) {
    switch (event.type) {
      case 'session.created':
        if (ws && ws.readyState === WebSocket.OPEN && !updateSent) {
          updateSent = true;
          ws.send(JSON.stringify(sessionUpdatePayload()));
        }
        break;
      case 'session.updated': {
        sessionUpdates += 1;
        const session = event.session || {};
        const hint = session.audio?.input?.transcription?.language_hint;
        const instructions = session.instructions || '';
        const ours =
          hint === 'fr' || String(instructions).includes('Ferghana');
        // The first session.updated can be the token defaults, before our prompt.
        if (updateSent && (ours || sessionUpdates >= 2)) markSessionReady();
        break;
      }
      case 'input_audio_buffer.speech_started':
        stopPlayback();
        setPhase('listening');
        userTurnEl = null;
        break;
      case 'input_audio_buffer.committed':
        if (!userTurnEl) userTurnEl = appendTranscript('user', '…');
        setPhase('thinking');
        break;
      case 'conversation.item.input_audio_transcription.updated': {
        const text = event.transcript || event.text || '';
        if (!userTurnEl) userTurnEl = appendTranscript('user', text);
        else userTurnEl.textContent = text;
        break;
      }
      case 'response.created':
        assistantTurnEl = appendTranscript('assistant', '');
        setPhase('thinking');
        break;
      case 'response.output_audio_transcript.delta':
        if (!assistantTurnEl) assistantTurnEl = appendTranscript('assistant', '');
        assistantTurnEl.textContent += event.delta || '';
        els.transcript.scrollTop = els.transcript.scrollHeight;
        break;
      case 'response.output_audio.delta':
      case 'response.audio.delta':
        setPhase('speaking');
        if (event.delta) playPcm16Base64(event.delta);
        break;
      case 'response.done':
        setPhase('listening');
        assistantTurnEl = null;
        break;
      case 'error':
        showError(event.error?.message || 'Erreur de session vocale');
        break;
      default:
        break;
    }
  }

  async function fetchEphemeralToken() {
    const res = await fetch('/api/realtime/session', { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg =
        data.message ||
        data.error ||
        `Impossible d’obtenir un jeton (${res.status})`;
      throw new Error(msg);
    }
    if (!data.value) throw new Error('Jeton éphémère manquant dans la réponse');
    return data.value;
  }

  async function startSession() {
    showError('');
    setPhase('connecting');
    earlyAudio = [];
    wsOpen = false;
    sessionReady = false;
    updateSent = false;
    sessionUpdates = 0;

    try {
      const health = await fetch('/api/health').then((res) => res.json());
      if (!health.voiceConfigured) {
        showError(
          'L’hôte vocal n’est pas disponible : la clé xAI n’est pas configurée sur le serveur.'
        );
        setPhase('idle');
        return;
      }
    } catch (_) {
      /* le jeton ci-dessous rapportera l’erreur réseau */
    }

    const audioReady = ensureAudio().catch((err) => {
      throw new Error(
        err.name === 'NotAllowedError'
          ? 'Autorisez le micro pour parler à l’hôte.'
          : err.message || 'Micro indisponible'
      );
    });

    const tokenPromise = fetchEphemeralToken();

    try {
      const [token] = await Promise.all([tokenPromise, audioReady]);
      ws = new WebSocket(REALTIME_URL, [`xai-client-secret.${token}`]);
      ws.binaryType = 'arraybuffer';

      ws.addEventListener('open', () => {
        wsOpen = true;
        if (!updateSent) {
          updateSent = true;
          ws.send(JSON.stringify(sessionUpdatePayload()));
        }
      });

      ws.addEventListener('message', (ev) => {
        if (typeof ev.data !== 'string') return;
        let event;
        try {
          event = JSON.parse(ev.data);
        } catch (_) {
          return;
        }
        handleServerEvent(event);
      });

      ws.addEventListener('close', () => {
        wsOpen = false;
        if (phase !== 'idle') stopSession(false);
      });

      ws.addEventListener('error', () => {
        showError('Connexion WebSocket interrompue');
      });
    } catch (err) {
      showError(err.message || 'Échec du démarrage vocal');
      stopSession(false);
    }
  }

  function stopSession(clearError = true) {
    if (ws) {
      try {
        ws.close();
      } catch (_) {
        /* ignore */
      }
      ws = null;
    }
    wsOpen = false;
    sessionReady = false;
    updateSent = false;
    sessionUpdates = 0;
    earlyAudio = [];
    stopPlayback();
    if (workletNode) {
      try {
        workletNode.disconnect();
      } catch (_) {
        /* ignore */
      }
      workletNode = null;
    }
    if (mediaStream) {
      mediaStream.getTracks().forEach((t) => t.stop());
      mediaStream = null;
    }
    if (audioCtx) {
      audioCtx.close().catch(() => {});
      audioCtx = null;
    }
    setPhase('idle');
    if (clearError) showError('');
  }

  function sendTextPrompt(text) {
    if (!ws || ws.readyState !== WebSocket.OPEN || !text.trim()) return;
    ws.send(
      JSON.stringify({
        type: 'conversation.item.create',
        item: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: text.trim() }],
        },
      })
    );
    appendTranscript('user', text.trim());
    ws.send(JSON.stringify({ type: 'response.create' }));
    els.input.value = '';
    setPhase('thinking');
  }

  function waitForListening(timeoutMs = 2500) {
    return new Promise((resolve) => {
      if (phase === 'listening' || phase === 'speaking') {
        resolve();
        return;
      }
      const started = Date.now();
      const poll = setInterval(() => {
        if (
          phase === 'listening' ||
          phase === 'speaking' ||
          Date.now() - started > timeoutMs
        ) {
          clearInterval(poll);
          resolve();
        }
      }, 40);
    });
  }

  els.form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = els.input.value.trim();

    if (phase === 'idle') {
      await startSession();
      if (text) {
        await waitForListening();
        if (ws && ws.readyState === WebSocket.OPEN) sendTextPrompt(text);
      }
      return;
    }

    if (text) {
      sendTextPrompt(text);
      return;
    }

    stopSession();
  });

  setPhase('idle');

  fetch('/api/health')
    .then((res) => res.json())
    .then((data) => {
      if (!data.voiceConfigured) {
        showError(
          'L’hôte vocal n’est pas disponible : la clé xAI n’est pas configurée sur le serveur.'
        );
      }
    })
    .catch(() => {});
})();
