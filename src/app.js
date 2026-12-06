(() => {
  const $ = id => document.getElementById(id);
  const socket = io();
  const passages = [
    '“The best way out is always through. On a bright morning, Mira found a small brass key beneath the old oak tree. She wondered what it might open, and set off down the winding path.”',
    '“Somewhere, something incredible is waiting to be known. Theo took a deep breath, looked at the crowded room, and began telling the story he had kept to himself for years.”',
    '“A good story should make you feel something. At sunset, the little train rattled across the bridge, carrying a box of letters to a town that had almost forgotten how to dream.”'
  ];
  let stream, pc, partnerId, recognition, pendingCandidates = [], remoteStream, myStutters = 0, opponentStutters = null, startedAt = 0, elapsedTimer, seconds = 0, readDone = false, roundActive = false, passageIndex = 0;
  const recognitionSupported = 'SpeechRecognition' in window || 'webkitSpeechRecognition' in window;
  const updateScore = () => $('my-score').textContent = myStutters;
  function setVideo(video, placeholder, show) { $(video).classList.toggle('hidden', !show); $(placeholder).classList.toggle('hidden', show); }
  async function enableMedia() {
    if (!navigator.mediaDevices?.getUserMedia) { $('permission-state').textContent = 'Use HTTPS or localhost for camera access.'; return false; }
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
      $('local-video').srcObject = stream; setVideo('local-video', 'local-placeholder', true);
      $('cam-label').textContent = 'CAMERA ON'; $('mic-indicator').style.display = 'block';
      $('permission-state').textContent = 'Media access granted.'; $('media-button').textContent = '✓ CAMERA READY';
      return true;
    } catch (error) {
      $('permission-state').textContent = error.name === 'NotAllowedError' ? 'Camera/mic permission was denied.' : 'Could not access camera or mic.';
      return false;
    }
  }
  function setupPeer() {
    pendingCandidates = []; remoteStream = new MediaStream();
    pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
    stream.getTracks().forEach(track => pc.addTrack(track, stream));
    pc.ontrack = e => {
      const video = $('remote-video');
      if (e.streams && e.streams[0]) video.srcObject = e.streams[0];
      else { remoteStream.addTrack(e.track); video.srcObject = remoteStream; }
      setVideo('remote-video', 'remote-placeholder', true);
      $('remote-audio-button').classList.remove('hidden');
      $('remote-cam-label').textContent = 'LIVE VIDEO'; $('remote-state').textContent = 'VIDEO RECEIVED';
      video.play().catch(() => { $('remote-state').textContent = 'TAP VIDEO TO PLAY'; });
    };
    pc.onicecandidate = e => { if (e.candidate && partnerId) socket.emit('signal', { to: partnerId, data: { candidate: e.candidate } }); };
    pc.onconnectionstatechange = () => { if (pc.connectionState === 'connected') $('remote-state').textContent = 'CONNECTED'; };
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
        if (data.description.type === 'offer') { const answer = await pc.createAnswer(); await pc.setLocalDescription(answer); socket.emit('signal', { to: partnerId, data: { description: pc.localDescription } }); }
      } else if (data.candidate) {
        if (pc.remoteDescription) await pc.addIceCandidate(data.candidate);
        else pendingCandidates.push(data.candidate);
      }
    } catch (e) { console.warn('Signaling issue', e); }
  }
  async function beginMatch() {
    if (!stream && !(await enableMedia())) return;
    $('start-button').disabled = true; $('start-button').textContent = 'FINDING PARTNER…';
    $('local-state').textContent = 'SEARCHING FOR A PARTNER'; $('remote-message').textContent = 'Searching globally…';
    socket.emit('find-partner');
  }
  function startRound() {
    roundActive = true; readDone = false; myStutters = 0; opponentStutters = null; seconds = 0; updateScore();
    $('opponent-score').textContent = '0'; $('local-state').textContent = 'YOUR TURN — READ ALOUD'; $('remote-state').textContent = 'YOUR OPPONENT IS READY';
    $('start-button').classList.add('hidden'); $('next-button').classList.remove('hidden'); $('read-status').classList.remove('hidden');
    startedAt = Date.now(); elapsedTimer = setInterval(() => { seconds = Math.floor((Date.now() - startedAt)/1000); $('local-time').textContent = formatTime(seconds); }, 1000);
    if (recognitionSupported) startRecognition();
    else $('read-status').firstChild.textContent = ' SPEECH RECOGNITION UNAVAILABLE — READ ALOUD';
  }
  function startRecognition() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    recognition = new SR(); recognition.continuous = true; recognition.interimResults = true; recognition.lang = 'en-US';
    let previousFinal = '';
    recognition.onresult = event => {
      for (let i = event.resultIndex; i < event.results.length; i++) if (event.results[i].isFinal) {
        const text = event.results[i][0].transcript.toLowerCase().replace(/[.,!?]/g,' ').trim();
        const words = text.split(/\s+/).filter(Boolean);
        let count = 0;
        for (let j=1;j<words.length;j++) if (words[j] === words[j-1]) count++;
        count += (text.match(/\b(um+|uh+|er+|ah+)\b/g) || []).length;
        if (previousFinal && words.length && words[0] === previousFinal) count++;
        previousFinal = words.at(-1) || previousFinal;
        myStutters += count; updateScore();
      }
    };
    recognition.onerror = e => { if (e.error === 'not-allowed') $('permission-state').textContent = 'Allow microphone speech recognition in the browser.'; };
    recognition.onend = () => { if (roundActive && !readDone) { try { recognition.start(); } catch {} } };
    try { recognition.start(); } catch {}
  }
  function formatTime(n) { return `${String(Math.floor(n/60)).padStart(2,'0')}:${String(n%60).padStart(2,'0')}`; }
  async function finishReading() {
    if (!roundActive || readDone) return;
    readDone = true; roundActive = false; clearInterval(elapsedTimer);
    if (recognition) { recognition.onend = null; try { recognition.stop(); } catch {} }
    $('local-state').textContent = 'READING COMPLETE'; $('read-status').classList.add('hidden');
    socket.emit('duel-result', { stutters: myStutters, durationSeconds: seconds });
    if (opponentStutters === null) $('remote-state').textContent = 'WAITING FOR OPPONENT';
    maybeShowResults();
  }
  function maybeShowResults() {
    if (!readDone || opponentStutters === null) return;
    $('opponent-score').textContent = opponentStutters; $('result-mine').textContent = myStutters; $('result-theirs').textContent = opponentStutters; $('result-time').textContent = formatTime(seconds);
    const title = myStutters < opponentStutters ? 'You read it cleaner.' : myStutters > opponentStutters ? 'Your opponent read it cleaner.' : 'It’s a tie.';
    $('result-title').textContent = title; $('result-subtitle').textContent = `${myStutters} estimated disfluencies for you, ${opponentStutters} for your opponent.`;
    $('results-dialog').showModal();
    fetch('/api/results', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ durationSeconds:seconds, winner:myStutters < opponentStutters ? 'you' : myStutters > opponentStutters ? 'opponent' : 'tie', myStutters, opponentStutters }) }).catch(()=>{});
  }
  $('media-button').addEventListener('click', enableMedia);
  $('remote-audio-button').addEventListener('click', async () => {
    const video = $('remote-video'); video.muted = !video.muted;
    $('remote-audio-button').textContent = video.muted ? 'UNMUTE AUDIO' : 'MUTE AUDIO';
    $('remote-audio-button').setAttribute('aria-label', video.muted ? 'Enable opponent audio' : 'Mute opponent audio');
    try { await video.play(); } catch { $('remote-state').textContent = 'TAP VIDEO TO PLAY'; }
  });
  $('remote-video').addEventListener('click', () => $('remote-video').play().catch(() => {}));
  $('start-button').addEventListener('click', beginMatch);
  $('finish-button').addEventListener('click', finishReading);
  $('next-button').addEventListener('click', () => { resetArena(); beginMatch(); });
  $('shuffle-button').addEventListener('click', () => { passageIndex = (passageIndex + 1 + Math.floor(Math.random()*(passages.length-1))) % passages.length; $('passage').textContent = passages[passageIndex]; });
  $('close-results').addEventListener('click', () => $('results-dialog').close());
  $('how-button').addEventListener('click', () => $('how-dialog').showModal());
  $('close-how').addEventListener('click', () => $('how-dialog').close()); $('got-it').addEventListener('click', () => $('how-dialog').close());
  function resetArena() {
    if (pc) { pc.close(); pc = null; } partnerId = null; roundActive = false; readDone = false; opponentStutters = null;
    $('remote-video').srcObject = null; $('remote-video').muted = true; $('remote-audio-button').textContent = 'UNMUTE AUDIO'; $('remote-audio-button').classList.add('hidden'); setVideo('remote-video','remote-placeholder',false); $('remote-cam-label').textContent = 'NO SIGNAL'; $('remote-message').textContent = 'Your opponent will appear here';
    $('opponent-name').textContent = 'WAITING FOR MATCH'; $('opponent-score').textContent = '—'; $('local-time').textContent = '00:00'; $('remote-time').textContent = '00:00';
    $('next-button').classList.add('hidden'); $('start-button').classList.remove('hidden'); $('start-button').disabled = false; $('start-button').innerHTML = 'FIND A DUEL <span>↗</span>'; $('local-state').textContent = 'READY WHEN YOU ARE';
  }
  socket.on('waiting', () => { $('remote-state').textContent = 'IN THE GLOBAL QUEUE'; });
  socket.on('matched', async ({ peerId, initiator }) => {
    partnerId = peerId; $('opponent-name').textContent = 'RANDOM PLAYER'; $('remote-message').textContent = 'Connecting video…'; $('remote-state').textContent = 'CONNECTING'; $('start-button').textContent = 'CONNECTING…';
    setupPeer();
    if (initiator) { const offer = await pc.createOffer(); await pc.setLocalDescription(offer); socket.emit('signal',{to:partnerId,data:{description:pc.localDescription}}); }
    startRound();
  });
  socket.on('signal', ({from,data}) => { partnerId = from; handleSignal(data); });
  socket.on('opponent-result', result => { opponentStutters = Number(result.stutters) || 0; $('opponent-score').textContent = opponentStutters; $('remote-state').textContent = 'READING COMPLETE'; maybeShowResults(); });
  socket.on('partner-left', () => { $('remote-state').textContent = 'PARTNER DISCONNECTED'; $('remote-message').textContent = 'Your partner left the duel'; if (roundActive) finishReading(); });
})();
