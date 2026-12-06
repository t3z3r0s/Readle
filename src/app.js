(() => {
  const $ = id => document.getElementById(id);
  const socket = io();
  let stream = null;
  let pc = null;
  let partnerId = null;
  let isInitiator = false;
  let recognition = null;
  let pendingCandidates = [];
  let remoteStream = null;
  let myStutters = 0;
  let opponentStutters = null;
  let turnTimer = null;
  let countdownTimer = null;
  let turnActive = false;
  let currentRound = 1;
  let currentPassageWords = [];
  let wordElements = [];
  let previewElements = [];
  let readCursor = 0;
  let isMyTurn = false;
  let previousSpokenWord = '';
  let turnstileToken = '';
  let turnstileWidgetId = null;
  let matchmakingStarted = false;

  const recognitionSupported = 'SpeechRecognition' in window || 'webkitSpeechRecognition' in window;
  const selectedDifficulty = () => document.querySelector('input[name="difficulty"]:checked')?.value || 'medium';
  const updateScore = () => { $('my-score').textContent = myStutters; };
  const updateOpponentScore = () => { $('opponent-score').textContent = opponentStutters === null ? '—' : opponentStutters; };
  const setVideo = (video, placeholder, show) => {
    $(video).classList.toggle('hidden', !show);
    $(placeholder).classList.toggle('hidden', show);
  };
  const formatTime = value => {
    const wholeSeconds = Math.max(0, Math.ceil(value));
    return `${String(Math.floor(wholeSeconds / 60)).padStart(2, '0')}:${String(wholeSeconds % 60).padStart(2, '0')}`;
  };
  const showBanner = ({ kicker = '', count = '', title = '', message = '', button = false } = {}) => {
    $('banner-kicker').textContent = kicker;
    $('banner-count').textContent = count;
    $('banner-title').textContent = title;
    $('banner-message').textContent = message;
    $('banner-button').classList.toggle('hidden', !button);
    $('game-banner').classList.remove('hidden');
  };
  const hideBanner = () => {
    $('game-banner').classList.add('hidden');
    clearInterval(countdownTimer);
    countdownTimer = null;
  };

  function renderPassage(text) {
    const passage = $('passage');
    passage.replaceChildren();
    currentPassageWords = text.match(/\S+/g) || [];
    wordElements = [];
    previewElements = [];
    readCursor = 0;
    for (const part of text.split(/(\s+)/)) {
      if (!part) continue;
      if (/^\s+$/.test(part)) {
        passage.append(document.createTextNode(part));
      } else {
        const word = document.createElement('span');
        word.className = 'passage-word';
        word.textContent = part;
        word.dataset.wordIndex = String(wordElements.length);
        wordElements.push(word);
        passage.append(word);
      }
    }
    passage.classList.remove('passage-hidden');
  }

  function markRecognizedWords(words, preview = false) {
    let cursor = readCursor;
    for (const spoken of words) {
      const cleanSpoken = spoken.toLowerCase().replace(/^[^a-z0-9']+|[^a-z0-9']+$/g, '');
      if (!cleanSpoken) continue;
      const searchEnd = Math.min(currentPassageWords.length, cursor + 4);
      for (let index = cursor; index < searchEnd; index++) {
        const cleanTarget = currentPassageWords[index].toLowerCase().replace(/^[^a-z0-9']+|[^a-z0-9']+$/g, '');
        if (cleanSpoken === cleanTarget) {
          if (!wordElements[index].classList.contains('recognized')) {
            const className = preview ? 'recognized-preview' : 'recognized';
            wordElements[index].classList.add(className);
            if (preview) previewElements.push(wordElements[index]);
          }
          cursor = index + 1;
          if (!preview) readCursor = cursor;
          break;
        }
      }
    }
    return !preview && wordElements.length > 0 && wordElements.every(word => word.classList.contains('recognized'));
  }

  function setOpponentAudioAllowed(allowed) {
    const video = $('remote-video');
    video.muted = !allowed;
    $('remote-audio-button').disabled = !allowed;
    $('remote-audio-button').textContent = allowed ? 'MUTE AUDIO' : 'OPPONENT MUTED';
    $('remote-audio-button').setAttribute('aria-label', allowed ? 'Mute opponent audio' : 'Opponent audio is muted during your turn');
  }

  async function enableMedia() {
    if (!navigator.mediaDevices?.getUserMedia) {
      $('permission-state').textContent = 'Use HTTPS or localhost for camera access.';
      return false;
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
      $('local-video').srcObject = stream;
      setVideo('local-video', 'local-placeholder', true);
      $('cam-label').textContent = 'CAMERA ON';
      $('mic-indicator').style.display = 'block';
      $('permission-state').textContent = 'Media access granted.';
      $('media-button').textContent = '✓ CAMERA READY';
      return true;
    } catch (error) {
      $('permission-state').textContent = error.name === 'NotAllowedError' ? 'Camera/mic permission was denied.' : 'Could not access camera or mic.';
      return false;
    }
  }

  function setupPeer() {
    pendingCandidates = [];
    remoteStream = new MediaStream();
    pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
    stream.getTracks().forEach(track => pc.addTrack(track, stream));
    pc.ontrack = event => {
      const video = $('remote-video');
      if (event.streams?.[0]) video.srcObject = event.streams[0];
      else {
        remoteStream.addTrack(event.track);
        video.srcObject = remoteStream;
      }
      setVideo('remote-video', 'remote-placeholder', true);
      $('remote-audio-button').classList.remove('hidden');
      $('remote-cam-label').textContent = 'LIVE VIDEO';
      $('remote-state').textContent = 'VIDEO RECEIVED';
      setOpponentAudioAllowed(!isMyTurn);
      video.play().catch(() => { $('remote-state').textContent = 'TAP VIDEO TO PLAY'; });
    };
    pc.onicecandidate = event => {
      if (event.candidate && partnerId) socket.emit('signal', { to: partnerId, data: { candidate: event.candidate } });
    };
    pc.onconnectionstatechange = () => {
      if (pc?.connectionState === 'connected') $('remote-state').textContent = 'CONNECTED';
    };
    pc.oniceconnectionstatechange = () => {
      if (!pc) return;
      if (pc.iceConnectionState === 'failed') $('remote-state').textContent = 'NETWORK BLOCKED — TRY TURN';
      else if (pc.iceConnectionState === 'disconnected') $('remote-state').textContent = 'RECONNECTING VIDEO…';
    };
  }

  async function handleSignal(data) {
    if (!pc) setupPeer();
    try {
      if (data.description) {
        await pc.setRemoteDescription(data.description);
        for (const candidate of pendingCandidates) await pc.addIceCandidate(candidate);
        pendingCandidates = [];
        if (data.description.type === 'offer') {
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          socket.emit('signal', { to: partnerId, data: { description: pc.localDescription } });
        }
      } else if (data.candidate) {
        if (pc.remoteDescription) await pc.addIceCandidate(data.candidate);
        else pendingCandidates.push(data.candidate);
      }
    } catch (error) {
      console.warn('Signaling issue', error);
    }
  }

  async function beginMatch() {
    if (!stream && !(await enableMedia())) return;
    if (!turnstileToken) {
      $('permission-state').textContent = 'Complete the Cloudflare check before finding a duel.';
      return;
    }

    $('start-button').disabled = true;
    $('start-button').textContent = 'FINDING PARTNER…';
    document.querySelectorAll('input[name="difficulty"]').forEach(input => { input.disabled = true; });
    $('local-state').textContent = 'SEARCHING FOR A PARTNER';
    $('remote-message').textContent = 'Searching globally…';
    matchmakingStarted = true;
    const token = turnstileToken;
    turnstileToken = '';

    socket.timeout(15000).emit('find-partner', { difficulty: selectedDifficulty(), token }, (error, result) => {
      if (error || !result?.success) {
        matchmakingStarted = false;
        $('start-button').disabled = true;
        $('start-button').textContent = 'FIND A DUEL';
        $('local-state').textContent = 'READY WHEN YOU ARE';
        document.querySelectorAll('input[name="difficulty"]').forEach(input => { input.disabled = false; });
        $('permission-state').textContent = error ? 'Could not verify with Cloudflare. Please retry.' : result.message;
        if (window.turnstile && turnstileWidgetId !== null) window.turnstile.reset(turnstileWidgetId);
        return;
      }
      if (window.turnstile && turnstileWidgetId !== null) window.turnstile.reset(turnstileWidgetId);
      $('permission-state').textContent = 'Cloudflare check complete.';
    });
  }

  function stopRecognition() {
    if (!recognition) return;
    recognition.onend = null;
    try { recognition.stop(); } catch {}
    recognition = null;
  }

  function finishLocalTurn() {
    if (!turnActive) return;
    turnActive = false;
    clearInterval(turnTimer);
    stopRecognition();
    $('read-status').classList.add('hidden');
    $('local-video-timer').classList.add('hidden');
    isMyTurn = false;
    setOpponentAudioAllowed(true);
    $('local-state').textContent = 'TURN COMPLETE';
    socket.emit('turn-finished', { stutters: myStutters });
  }

  function startRecognition() {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    recognition = new SpeechRecognition();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = 'en-US';
    previousSpokenWord = '';

    recognition.onresult = event => {
      let completedPassage = false;
      previewElements.forEach(word => word.classList.remove('recognized-preview'));
      previewElements = [];
      for (let index = event.resultIndex; index < event.results.length; index++) {
        const transcript = event.results[index][0].transcript.toLowerCase().replace(/[.,!?]/g, ' ').trim();
        const words = transcript.split(/\s+/).filter(Boolean);
        if (!event.results[index].isFinal) {
          markRecognizedWords(words, true);
          continue;
        }
        let stutterCount = 0;
        for (let wordIndex = 1; wordIndex < words.length; wordIndex++) {
          if (words[wordIndex] === words[wordIndex - 1]) stutterCount++;
        }
        stutterCount += (transcript.match(/\b(um+|uh+|er+|ah+)\b/g) || []).length;
        if (previousSpokenWord && words.length && words[0] === previousSpokenWord) stutterCount++;
        previousSpokenWord = words.at(-1) || previousSpokenWord;
        myStutters += stutterCount;
        completedPassage = markRecognizedWords(words) || completedPassage;
      }
      updateScore();
      socket.emit('turn-progress', { stutters: myStutters });
      if (completedPassage) finishLocalTurn();
    };
    recognition.onerror = event => {
      if (event.error === 'not-allowed') $('permission-state').textContent = 'Allow microphone speech recognition in the browser.';
    };
    recognition.onend = () => {
      if (turnActive && recognition) {
        try { recognition.start(); } catch {}
      }
    };
    try { recognition.start(); } catch {}
  }

  function resetPassage() {
    turnActive = false;
    clearInterval(turnTimer);
    stopRecognition();
    $('passage').replaceChildren(document.createTextNode('The passage appears only during your turn.'));
    $('passage').classList.add('passage-hidden');
    $('passage-title').textContent = 'The passage appears when your turn begins.';
    $('read-status').classList.add('hidden');
    $('local-video-timer').classList.add('hidden');
    $('remote-video-timer').classList.add('hidden');
  }

  function resetArena() {
    if (pc) { pc.close(); pc = null; }
    partnerId = null;
    resetPassage();
    hideBanner();
    $('remote-video').srcObject = null;
    isMyTurn = false;
    $('remote-video').muted = true;
    $('remote-audio-button').textContent = 'UNMUTE AUDIO';
    $('remote-audio-button').classList.add('hidden');
    setVideo('remote-video', 'remote-placeholder', false);
    $('remote-cam-label').textContent = 'NO SIGNAL';
    $('remote-message').textContent = 'Your opponent will appear here';
    $('opponent-name').textContent = 'WAITING FOR MATCH';
    myStutters = 0;
    opponentStutters = null;
    updateScore();
    updateOpponentScore();
    $('local-time').textContent = '00:00';
    $('remote-time').textContent = '00:00';
    $('local-video-timer').textContent = '00:00';
    $('remote-video-timer').textContent = '00:00';
    $('local-video-timer').classList.add('hidden');
    $('remote-video-timer').classList.add('hidden');
    setOpponentAudioAllowed(false);
    $('round-label').textContent = 'ROUND 01';
    $('next-button').classList.add('hidden');
    $('start-button').classList.remove('hidden');
    matchmakingStarted = false;
    $('start-button').disabled = !turnstileToken;
    $('start-button').innerHTML = 'FIND A DUEL <span>↗</span>';
    $('local-state').textContent = 'READY WHEN YOU ARE';
    $('remote-state').textContent = 'OPEN TO THE WORLD';
    document.querySelectorAll('input[name="difficulty"]').forEach(input => { input.disabled = false; });
  }

  $('media-button').addEventListener('click', enableMedia);
  $('start-button').disabled = true;

  async function loadTurnstile() {
    try {
      const response = await fetch('/api/turnstile-config', { cache: 'no-store' });
      const { siteKey } = await response.json();
      if (!response.ok || !siteKey) {
        $('permission-state').textContent = 'Cloudflare Turnstile keys are not configured on the server.';
        return;
      }
      const script = document.createElement('script');
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      script.async = true;
      script.defer = true;
      script.onload = () => {
        if (!window.turnstile) {
          $('permission-state').textContent = 'Could not load Cloudflare Turnstile.';
          return;
        }
        turnstileWidgetId = window.turnstile.render('#turnstile-widget', {
          sitekey: siteKey,
          action: 'find_duel',
          appearance: 'always',
          theme: 'dark',
          callback: token => {
            turnstileToken = token;
            if (!matchmakingStarted) $('start-button').disabled = false;
            $('permission-state').textContent = 'Cloudflare check complete.';
          },
          'expired-callback': () => {
            turnstileToken = '';
            if (!matchmakingStarted) $('start-button').disabled = true;
            $('permission-state').textContent = 'Cloudflare check expired. Please complete it again.';
          },
          'error-callback': () => {
            turnstileToken = '';
            if (!matchmakingStarted) $('start-button').disabled = true;
            $('permission-state').textContent = 'Cloudflare check could not load. Please retry.';
          }
        });
      };
      script.onerror = () => { $('permission-state').textContent = 'Could not load Cloudflare Turnstile.'; };
      document.head.append(script);
    } catch {
      $('permission-state').textContent = 'Could not load Cloudflare Turnstile settings.';
    }
  }
  loadTurnstile();

  $('remote-audio-button').addEventListener('click', async () => {
    if ($('remote-audio-button').disabled) return;
    const video = $('remote-video');
    video.muted = !video.muted;
    $('remote-audio-button').textContent = video.muted ? 'UNMUTE AUDIO' : 'MUTE AUDIO';
    $('remote-audio-button').setAttribute('aria-label', video.muted ? 'Enable opponent audio' : 'Mute opponent audio');
    try { await video.play(); } catch { $('remote-state').textContent = 'TAP VIDEO TO PLAY'; }
  });
  $('remote-video').addEventListener('click', () => $('remote-video').play().catch(() => {}));
  $('start-button').addEventListener('click', beginMatch);
  $('next-button').addEventListener('click', () => { resetArena(); beginMatch(); });
  $('banner-button').addEventListener('click', () => { resetArena(); beginMatch(); });
  $('how-button').addEventListener('click', () => $('how-dialog').showModal());
  $('close-how').addEventListener('click', () => $('how-dialog').close());
  $('got-it').addEventListener('click', () => $('how-dialog').close());

  socket.on('waiting', () => { $('remote-state').textContent = 'IN THE GLOBAL QUEUE'; });
  socket.on('matched', async ({ peerId, initiator, difficulty, starterId }) => {
    partnerId = peerId;
    isInitiator = initiator;
    currentRound = 1;
    $('opponent-name').textContent = 'RANDOM PLAYER';
    $('remote-message').textContent = 'Connecting video…';
    $('remote-state').textContent = 'CONNECTING';
    $('round-label').textContent = 'ROUND 01';
    document.querySelector(`input[name="difficulty"][value="${difficulty}"]`).checked = true;
    $('passage-title').textContent = 'Waiting for your turn…';
    resetPassage();
    setupPeer();
    if (initiator) {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      socket.emit('signal', { to: partnerId, data: { description: pc.localDescription } });
    }
    $('local-state').textContent = starterId === socket.id ? 'YOU START FIRST' : 'OPPONENT STARTS';
    socket.emit('duel-ready');
  });

  socket.on('signal', ({ from, data }) => { partnerId = from; handleSignal(data); });

  socket.on('turn-countdown', ({ round, playerId }) => {
    currentRound = round;
    $('round-label').textContent = `ROUND ${String(round).padStart(2, '0')}`;
    resetPassage();
    hideBanner();
    const mine = playerId === socket.id;
    isMyTurn = mine;
    setOpponentAudioAllowed(!mine);
    $('local-state').textContent = mine ? 'YOUR TURN STARTING' : 'OPPONENT STARTING';
    $('remote-state').textContent = mine ? 'WAITING FOR YOUR TURN' : 'OPPONENT GETTING READY';
  });

  socket.on('turn-reading', ({ round, seconds: turnSeconds, passage }) => {
    currentRound = round;
    hideBanner();
    myStutters = 0;
    updateScore();
    opponentStutters = null;
    updateOpponentScore();
    $('passage-title').textContent = `ROUND ${String(round).padStart(2, '0')} · READ BEFORE TIME RUNS OUT`;
    renderPassage(passage);
    turnActive = true;
    isMyTurn = true;
    const deadline = Date.now() + turnSeconds * 1000;
    $('local-state').textContent = 'YOUR TURN — READ ALOUD';
    $('read-status-text').textContent = recognitionSupported ? 'READ EVERY WORD ALOUD' : 'SPEECH RECOGNITION UNAVAILABLE';
    $('read-status').classList.remove('hidden');
    $('local-time').textContent = formatTime(turnSeconds);
    $('local-video-timer').textContent = formatTime(turnSeconds);
    $('local-video-timer').classList.remove('hidden');
    $('remote-video-timer').classList.add('hidden');
    setOpponentAudioAllowed(false);
    turnTimer = setInterval(() => {
      const remaining = Math.max(0, (deadline - Date.now()) / 1000);
      $('local-time').textContent = formatTime(remaining);
      $('local-video-timer').textContent = formatTime(remaining);
      if (remaining <= 0) finishLocalTurn();
    }, 100);
    if (recognitionSupported) startRecognition();
  });

  socket.on('opponent-reading', ({ seconds: turnSeconds }) => {
    resetPassage();
    hideBanner();
    isMyTurn = false;
    $('remote-state').textContent = 'OPPONENT READING';
    $('remote-time').textContent = formatTime(turnSeconds);
    $('remote-video-timer').textContent = formatTime(turnSeconds);
    $('remote-video-timer').classList.remove('hidden');
    $('local-video-timer').classList.add('hidden');
    isMyTurn = false;
    setOpponentAudioAllowed(true);
    const deadline = Date.now() + turnSeconds * 1000;
    const timer = setInterval(() => {
      const remaining = Math.max(0, (deadline - Date.now()) / 1000);
      $('remote-time').textContent = formatTime(remaining);
      $('remote-video-timer').textContent = formatTime(remaining);
      if (remaining <= 0) clearInterval(timer);
    }, 100);
  });

  socket.on('turn-ended', ({ playerId, stutters }) => {
    if (playerId === socket.id) {
      turnActive = false;
      isMyTurn = false;
      clearInterval(turnTimer);
      stopRecognition();
      myStutters = stutters;
      updateScore();
      $('local-state').textContent = 'TURN COMPLETE';
      $('read-status').classList.add('hidden');
      $('local-video-timer').classList.add('hidden');
      setOpponentAudioAllowed(true);
    } else {
      opponentStutters = stutters;
      updateOpponentScore();
      $('remote-state').textContent = 'TURN COMPLETE';
      $('remote-video-timer').classList.add('hidden');
    }
  });

  socket.on('clean-round', ({ round, seconds: nextSeconds }) => {
    currentRound = round;
    $('round-label').textContent = `ROUND ${String(round).padStart(2, '0')}`;
    myStutters = 0;
    opponentStutters = 0;
    updateScore();
    updateOpponentScore();
    $('local-time').textContent = formatTime(nextSeconds);
    $('remote-time').textContent = formatTime(nextSeconds);
    $('local-video-timer').classList.add('hidden');
    $('remote-video-timer').classList.add('hidden');
    $('local-state').textContent = 'CLEAN ROUND — RAMPING UP';
    $('remote-state').textContent = 'CLEAN ROUND — RAMPING UP';
    showBanner({ kicker: 'CLEAN ROUND', title: `ROUND ${String(round).padStart(2, '0')}`, message: `Both players were clean. Next turn: ${nextSeconds} seconds.` });
  });

  socket.on('duel-over', ({ scores, loserId, totalSeconds }) => {
    resetPassage();
    const loserName = loserId === socket.id ? 'YOU' : 'YOUR OPPONENT';
    const loserScore = scores.find(entry => entry.playerId === loserId)?.stutters || 0;
    $('local-state').textContent = loserId === socket.id ? 'DUEL OVER' : 'YOU WIN';
    $('remote-state').textContent = loserId === socket.id ? 'YOU WIN' : 'DUEL OVER';
    if (loserId === socket.id) myStutters = loserScore;
    else opponentStutters = loserScore;
    updateScore();
    updateOpponentScore();
    showBanner({ kicker: 'DUEL OVER', title: `${loserName} LOST THIS ROUND`, message: 'The clean streak ends here. Start another duel when you are ready.', button: true });

    if (isInitiator) {
      const mine = scores.find(entry => entry.playerId === socket.id)?.stutters || 0;
      const theirs = scores.find(entry => entry.playerId !== socket.id)?.stutters || 0;
      fetch('/api/results', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ durationSeconds: totalSeconds, winner: loserId === socket.id ? 'opponent' : 'you', myStutters: mine, opponentStutters: theirs })
      }).catch(() => {});
    }
  });

  socket.on('partner-left', () => {
    clearInterval(turnTimer);
    turnActive = false;
    stopRecognition();
    resetPassage();
    $('remote-state').textContent = 'PARTNER DISCONNECTED';
    $('remote-message').textContent = 'Your partner left the duel';
    showBanner({ kicker: 'MATCH ENDED', title: 'Your opponent disconnected', message: 'Find another opponent to play again.', button: true });
  });
})();
