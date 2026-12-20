let liveSession;

function stopLiveTutor() {
  liveSession?.dispose();
}

function chatMessages(transcript) {
  return transcript.map(turn => `<p data-speaker="${turn.speaker === 'learner' ? 'learner' : 'tutor'}"><strong>${
    turn.speaker === 'learner' ? tr('Вы') : tr('Репетитор')}</strong>${escapeHTML(turn.text)}</p>`).join('');
}

async function showChatArchive(root, selected) {
  root.classList.remove('is-reading');
  root.innerHTML = `<p class="chat-waiting" data-loading-chats>${tr("Загрузка истории…")}</p>`;
  const loading = root.querySelector('[data-loading-chats]');
  const {chats} = await api('/tutor/chats');
  if (!loading.isConnected) return;
  root.innerHTML = chats.length ? `<ul class="chat-history-list">${chats.map(chat => `<li>
    <button type="button" class="chat-history-item" data-open-chat="${chat.id}">
      <span><strong>${escapeHTML(chat.title || tr('Голосовой диалог'))}</strong><small>${when(chat.date)}</small></span>${icon('arrow-right')}
    </button></li>`).join('')}</ul>` : `<p class="chat-waiting">${tr("Сохранённые диалоги появятся здесь.")}</p>`;
  root.querySelectorAll('[data-open-chat]').forEach(button => action(button, async () => {
    const report = await api(`/tutor/chats/${button.dataset.openChat}`);
    if (button.isConnected) {
      showSavedChat(root, report);
      root.querySelector('[data-chat-back]').focus();
    }
  }));
  if (selected) root.querySelector(`[data-open-chat="${selected}"]`)?.focus();
}

function showSavedChat(root, report, {pane = 'messages', onBack, pending = false} = {}) {
  root.classList.add('is-reading');
  root.innerHTML = `<div class="chat-reader-header">
    <button type="button" class="icon-button chat-back" data-chat-back aria-label="${tr("Назад к диалогам")}" title="${tr("Назад к диалогам")}">${icon('arrow-right')}</button>
    <h3>${escapeHTML(report.topic || tr('Голосовой диалог'))}</h3></div>
    <div class="chat-reader-tabs row">
      <button type="button" data-chat-pane="messages" aria-pressed="${pane === 'messages'}">${tr("Переписка")}</button>
      <button type="button" data-chat-pane="report" aria-pressed="${pane === 'report'}">${tr("Отчёт")}</button></div>
    <div class="chat-reader-columns" data-pane="${pane}">
      <div class="chat-transcript saved-transcript" tabindex="0" aria-label="${tr("Переписка")}">${chatMessages(report.transcript)}</div>
      <section class="saved-chat-report" tabindex="0" aria-label="${tr("Отчёт и действия")}"></section>
    </div>`;
  action(root.querySelector('[data-chat-back]'), () => {
    onBack?.();
    return showChatArchive(root, report.id);
  });
  const tabs = [...root.querySelectorAll('[data-chat-pane]')];
  tabs.forEach(tab => action(tab, () => {
    root.querySelector('.chat-reader-columns').dataset.pane = tab.dataset.chatPane;
    tabs.forEach(button => button.setAttribute('aria-pressed', String(button === tab)));
  }));
  renderChatReport(root, report, pending);
  root.scrollTop = 0;
}

function renderChatReport(root, report, pending = false) {
  const panel = root.querySelector('.saved-chat-report');
  if (pending) {
    panel.innerHTML = `<div class="report-heading">${icon('book-open')} <h2>${tr("Отчёт по диалогу")}</h2></div>
      <p class="chat-waiting" role="status">${tr('Готовим отчёт…')}</p>`;
    return;
  }
  panel.innerHTML = `<div class="saved-chat-actions row">
    <button type="button" class="with-icon" data-continue-chat ${state.ai_available ? '' : 'disabled'}>${icon('mic')} ${tr("Продолжить диалог")}</button>
    <button type="button" class="with-icon" data-retry-chat ${state.ai_available ? '' : 'disabled'}>${icon('rotate-ccw')} ${tr("Повторить анализ")}</button></div>
    ${liveReport(report, false)}`;
  bindConversationDecks(panel);
  action(panel.querySelector('[data-continue-chat]'), () => startLiveTutor(0, root, {chat: report.id}, report.transcript));
  action(panel.querySelector('[data-retry-chat]'), async (_, button) => {
    button.textContent = tr('Анализируем…');
    try {
      const updated = await api(`/tutor/chats/${report.id}/analyze`, 'POST');
      if (button.isConnected) renderChatReport(root, updated);
    } finally { button.textContent = tr('Повторить анализ'); }
  });
}

function liveReport(report, showTranscript = true) {
  const statuses = {correct: tr('Употреблено верно'), attempted: tr('Есть попытка'), absent: tr('Не употреблено'), uncertain: tr('Не удалось подтвердить')};
  const list = (items, format) => items.map(item => `<li>${format(item)}</li>`).join('');
  return `<div class="conversation-report"><div class="report-heading">${icon('book-open')} <h2>${tr("Отчёт по диалогу")}</h2></div>
    ${report.warning ? `<p>${escapeHTML(serverMessage(report.warning))}</p>` : `
      ${report.vocabulary.length ? `<h3>${tr("Целевые слова")}</h3><ul>${list(report.vocabulary, entry =>
        `<strong>${escapeHTML(entry.term)}</strong> · ${escapeHTML(statuses[entry.status])}${entry.evidence ? ` · «${escapeHTML(entry.evidence)}»` : ''}`)}</ul>` : ''}
      <h3>${tr("Ошибки по расшифровке")}</h3>${report.errors.length ? `<ul>${list(report.errors, entry =>
        `«${escapeHTML(entry.quote)}» → «${escapeHTML(entry.correction)}» · ${escapeHTML(entry.explanation)}`)}</ul>` : `<p>${tr("Подтверждённых ошибок нет.")}</p>`}
      <h3>${tr("Что потренировать")}</h3><ul>${list(report.recommendations, escapeHTML)}</ul>`}
    ${report.cards?.length ? `<h3>${tr("Карточки из разговора")}</h3><ul>${list(report.cards, card =>
      `<strong>${escapeHTML(card.term)}</strong> · ${escapeHTML(card.translation)}<br><small>«${escapeHTML(card.examples)}»</small>`)}</ul>
      <form data-conversation-deck="${report.id}"><label>${tr("Название колоды")}<input name="name" required maxlength="80"
        value="${tr("Слова из разговора")}"></label><div><button class="primary">${report.created_deck ? tr('Открыть колоду') : tr('Создать колоду')}</button></div></form>` : ''}
    ${showTranscript ? `<details class="report-transcript"><summary>${tr("Расшифровка")}</summary>
      <div class="chat-transcript">${chatMessages(report.transcript)}</div></details>` : ''}</div>`;
}

function bindConversationDecks(root) {
  root.querySelectorAll('[data-conversation-deck]').forEach(form => action(form, async () => {
    const result = await api(`/exercises/${form.dataset.conversationDeck}/deck`, 'POST', formData(form));
    deckId = result.id;
    state = await api('/state');
    await navigate('library');
    message(tr('Колода из разговора открыта.'));
  }));
}

async function startLiveTutor(deck, root, preferences, history = []) {
  if (!navigator.mediaDevices?.getUserMedia || !window.AudioContext) {
    throw new Error(tr('В этом браузере нет доступа к микрофону. Откройте Lexiloop в Chrome или Edge.'));
  }
  const selectedProfile = profileKey();
  const room = screen.querySelector('#live-controls');
  const fields = screen.querySelector('#live-options').elements;
  const start = room.querySelector('#start-live');
  const finish = room.querySelector('#finish-live');
  const pause = room.querySelector('#pause-live');
  const statusLine = room.querySelector('#live-status');
  root.classList.remove('is-reading');
  root.innerHTML = `<div id="live-text" role="log" aria-live="polite">${chatMessages(history)}<p class="chat-waiting">${tr("Ждём первую реплику…")}</p></div>`;
  root.scrollTop = root.scrollHeight;
  const captions = root.querySelector('#live-text');
  const context = new AudioContext();
  const sources = new Set();
  let socket, stream, microphone, capture, muted, ready = false, finished = false, disposed = false, lastSpeaker;
  let scheduled = 0, paused = false;
  let timer, savedReport;

  function phase(next, status) {
    room.dataset.phase = next;
    const inSession = !['idle', 'report'].includes(next);
    start.hidden = inSession;
    finish.hidden = !inSession;
    finish.disabled = next !== 'active';
    pause.hidden = next !== 'active';
    for (const field of fields) field.disabled = inSession;
    statusLine.textContent = status;
  }
  phase('connecting', tr('Подключаемся к голосовому чату…'));

  function stopMic() {
    stream?.getTracks().forEach(track => track.stop());
    microphone?.disconnect();
    capture?.disconnect();
    muted?.disconnect();
  }

  function stopPlayback() {
    for (const source of sources) source.stop();
    sources.clear();
    scheduled = 0;
    room.dataset.speaking = 'false';
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
    stopMic();
    stopPlayback();
    socket?.close();
    context.close().catch(() => {});
    if (liveSession?.dispose === dispose) liveSession = undefined;
  }

  function fail(text) {
    phase('idle', tr('Готов к беседе'));
    if (savedReport) {
      renderChatReport(root, savedReport);
      message(text);
      dispose();
      return;
    }
    const warning = document.createElement('p');
    warning.className = 'chat-waiting';
    warning.setAttribute('role', 'alert');
    warning.textContent = text;
    captions.append(warning);
    root.scrollTop = root.scrollHeight;
    dispose();
  }

  function play(raw) {
    const pcm = new Int16Array(raw);
    if (!pcm.length) return;
    const buffer = context.createBuffer(1, pcm.length, 24000);
    const samples = buffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i] / 32768;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    source.onended = () => {
      sources.delete(source);
      if (!sources.size) room.dataset.speaking = 'false';
    };
    sources.add(source);
    room.dataset.speaking = 'true';
    scheduled = Math.max(scheduled, context.currentTime + 0.035);
    source.start(scheduled);
    scheduled += buffer.duration;
  }

  function openConversation(report, pending = false) {
    showSavedChat(root, report, {pane: 'report', pending, onBack: () => {
      if (disposed) return;
      phase('idle', tr('Готов к беседе'));
      dispose();
    }});
    root.querySelector('[data-chat-back]').focus({preventScroll: true});
    root.scrollIntoView({block: 'nearest'});
  }

  liveSession = {dispose};
  try {
    await context.resume();
    stream = await navigator.mediaDevices.getUserMedia({audio: {
      channelCount: 1, echoCancellation: true, noiseSuppression: true,
    }});
    if (disposed || !root.isConnected) { stopMic(); dispose(); return; }
    await context.audioWorklet.addModule('/static/microphone.js');
    if (disposed || !root.isConnected) { dispose(); return; }
    microphone = context.createMediaStreamSource(stream);
    capture = new AudioWorkletNode(context, 'microphone-capture');
    muted = context.createGain();
    muted.gain.value = 0;
    microphone.connect(capture).connect(muted).connect(context.destination);
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const route = deck ? `/api/decks/${deck}/tutor/live` : '/api/tutor/live';
    socket = new WebSocket(`${protocol}//${location.host}${route}?${new URLSearchParams({setup: 1, profile: selectedProfile})}`);
    socket.binaryType = 'arraybuffer';
    socket.onopen = () => socket.send(JSON.stringify(preferences));
    timer = setTimeout(() => fail(tr('Не удалось подключиться к голосовому чату вовремя.')), 25000);
    capture.port.onmessage = event => {
      if (!ready || paused || finished || socket.readyState !== WebSocket.OPEN) return;
      if (socket.bufferedAmount > 64000) { fail(tr('Соединение слишком медленное для голосового диалога.')); return; }
      socket.send(event.data);
    };
    pause.setAttribute('aria-pressed', 'false');
    pause.querySelector('span').textContent = tr('Пауза микрофона');
    pause.onclick = () => {
      if (!ready || finished || socket.readyState !== WebSocket.OPEN) return;
      paused = !paused;
      for (const track of stream.getAudioTracks()) track.enabled = !paused;
      capture.port.postMessage('reset');
      socket.send(paused ? 'pause' : 'resume');
      pause.setAttribute('aria-pressed', String(paused));
      pause.querySelector('span').textContent = paused ? tr('Включить микрофон') : tr('Пауза микрофона');
      statusLine.textContent = paused ? tr('Микрофон на паузе') : tr('Микрофон включён');
    };
    finish.onclick = () => {
      finished = true;
      finish.disabled = true;
      stopMic();
      stopPlayback();
      phase('analyzing', tr('Завершаем разговор…'));
      socket.send('finish');
      timer = setTimeout(() => fail(tr('Не удалось дождаться отчёта.')), 50000);
    };
    socket.onmessage = ({data}) => {
      if (disposed) return;
      if (data instanceof ArrayBuffer) { if (!finished) play(data); return; }
      const event = JSON.parse(data);
      if (event.type === 'ready') {
        clearTimeout(timer);
        ready = true;
        phase('active', tr('Микрофон включён'));
        if (event.terms.length) captions.querySelector('.chat-waiting').textContent =
          `${tr("Слова для практики ·")} ${event.terms.join(', ')}`;
      } else if (event.type === 'interrupt') {
        stopPlayback();
      } else if (event.type === 'caption') {
        const follow = root.scrollHeight - root.scrollTop - root.clientHeight < 28;
        const waiting = captions.querySelector('.chat-waiting');
        if (waiting?.textContent === tr('Ждём первую реплику…')) waiting.remove();
        if (lastSpeaker !== event.speaker) {
          const line = document.createElement('p');
          line.dataset.speaker = event.speaker;
          const label = document.createElement('strong');
          label.textContent = event.speaker === 'learner' ? tr('Вы') : tr('Репетитор');
          line.append(label);
          captions.append(line);
          lastSpeaker = event.speaker;
        }
        captions.lastChild.append(document.createTextNode(event.text));
        if (follow) root.scrollTop = root.scrollHeight;
      } else if (event.type === 'analyzing') {
        finished = true;
        phase('analyzing', tr('Готовим отчёт…'));
        stopMic();
        stopPlayback();
        clearTimeout(timer);
        timer = setTimeout(() => fail(tr('Не удалось дождаться отчёта.')), 50000);
        if (event.report) {
          savedReport = event.report;
          openConversation(savedReport, true);
        }
      } else if (event.type === 'notice') {
        message(serverMessage(event.text));
      } else if (event.type === 'report') {
        phase('report', tr('Отчёт готов'));
        if (savedReport) renderChatReport(root, event.report);
        else openConversation(event.report);
        dispose();
      } else if (event.type === 'error') {
        fail(serverMessage(event.text));
      }
    };
    socket.onclose = () => { if (!disposed) fail(tr('Голосовая сессия закрылась до получения отчёта.')); };
  } catch (error) {
    fail(error.name === 'NotAllowedError' ? tr('Разрешите доступ к микрофону для Lexiloop.') : error.message);
  }
}
