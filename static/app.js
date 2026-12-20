const screen = document.querySelector('#screen');
const status = document.querySelector('#status');
const languageNames = {en: 'Английский', ru: 'Русский', es: 'Испанский', fr: 'Французский', de: 'Немецкий'};
const fieldNames = {term: 'Слово или фраза', translation: 'Перевод', ipa: 'Транскрипция',
  pos: 'Часть речи', examples: 'Примеры', explanation: 'Значение и контекст', grammar: 'Грамматика',
  collocations: 'Частые сочетания', forms: 'Формы слова', usage_note: 'Нюанс употребления',
  distinctions: 'С чем легко спутать', patterns: 'Шаблоны фраз', pronunciation_note: 'На что обратить внимание в произношении'};
const ratingNames = ['Снова', 'Трудно', 'Хорошо', 'Легко'];
let names, fields, ratings;
let state, page = 'review', deckId, editing, previewId, recorder, attemptURL, referencePlayer, attemptPlayer;
let dismissSpeech;
let viewVersion = 0;
let reviewSession;
let libraryDialog, libraryQuery = '';

const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, char =>
  ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[char]);
const option = (value, label, selected) =>
  `<option value="${escapeHTML(value)}" ${value === selected ? 'selected' : ''}>${escapeHTML(label)}</option>`;
const when = date => new Intl.DateTimeFormat(uiLanguage, {dateStyle: 'short', timeStyle: 'short'}).format(new Date(date));
const icon = name => `<svg class="icon" aria-hidden="true"><use href="/static/icons.svg#${name}"/></svg>`;
const pageHeading = (title, description, actions = '') => `<div class="page-heading">
  <div><h1>${title}</h1><p>${description}</p></div>${actions}</div>`;

async function api(url, method = 'GET', data) {
  const form = data instanceof FormData;
  const headers = data && !form ? {'Content-Type': 'application/json'} : {};
  if (state && url !== '/state') headers['X-Lexiloop-Profile'] = profileKey();
  const response = await fetch('/api' + url, {
    method, headers,
    body: form ? data : data ? JSON.stringify(data) : undefined,
  });
  if (!response.ok) throw new Error(serverMessage((await response.json()).error) || tr('Ошибка запроса'));
  return response.json();
}

function message(text = '') {
  status.textContent = text;
  status.hidden = !text;
}

function confirmAction(title, text, label) {
  const dialog = document.createElement('dialog');
  dialog.className = 'studio-dialog confirm-dialog';
  dialog.setAttribute('aria-labelledby', 'confirm-title');
  dialog.innerHTML = `<div class="dialog-heading"><h2 id="confirm-title">${escapeHTML(title)}</h2></div>
    <p>${escapeHTML(text)}</p><form method="dialog" class="confirm-actions">
      <button value="cancel" autofocus>${tr("Отмена")}</button><button class="danger-button" value="confirm">${escapeHTML(label)}</button></form>`;
  document.body.append(dialog);
  return new Promise(resolve => {
    dialog.addEventListener('close', () => {
      resolve(dialog.returnValue === 'confirm');
      dialog.remove();
    }, {once: true});
    dialog.showModal();
  });
}

function action(element, callback) {
  const node = typeof element === 'string' ? screen.querySelector(element) : element;
  if (!node) return;
  const event = node.tagName === 'FORM' ? 'submit' : node.tagName === 'SELECT' || node.type === 'file' ? 'change' : 'click';
  node.addEventListener(event, async e => {
    e.preventDefault();
    const warning = node.closest('dialog, .speech-panel')?.querySelector('[data-dialog-error]');
    const buttons = node.tagName === 'FORM' ? [...node.querySelectorAll('button')] : node.tagName === 'BUTTON' ? [node] : [];
    buttons.forEach(button => button.disabled = true);
    try {
      message();
      if (warning) warning.hidden = true;
      await callback(e, node);
    } catch (error) {
      if (warning?.isConnected) {
        warning.textContent = error.message;
        warning.hidden = false;
        if (node.closest('dialog')) warning.scrollIntoView({block: 'nearest'});
      } else {
        message(error.message);
      }
    } finally {
      buttons.forEach(button => button.disabled = false);
    }
  });
}

const formData = form => Object.fromEntries(new FormData(form));
const currentDeck = () => state.decks.find(deck => deck.id === deckId);
const cardsInDeck = () => state.cards.filter(card => card.deck_id === deckId);

function deckPicker(includeAll = false) {
  return `<label>${tr("Колода")}<select id="decks">${includeAll ? option('', tr('Все колоды'), deckId ?? '') : ''}
    ${state.decks.map(deck => option(deck.id, `${deck.name} · ${deck.target.toUpperCase()} → ${deck.translation.toUpperCase()}`, deckId)).join('')}
  </select></label>`;
}

function bindDeck() {
  action('#decks', (_, select) => {
    deckId = Number(select.value) || undefined;
    editing = previewId = undefined;
    reviewSession = undefined;
    return render();
  });
}

async function refresh() {
  const previous = state?.profile;
  state = await api('/state');
  if (previous && !samePair(previous, state.profile)) {
    deckId = editing = previewId = libraryDialog = reviewSession = undefined;
    libraryQuery = '';
  }
  return render();
}

const profileKey = () => `${state.profile.target}:${state.profile.translation}`;
const samePair = (a, b) => a.target === b.target && a.translation === b.translation;

async function render() {
  stopLiveTutor();
  stopCardMedia();
  const version = ++viewVersion;
  setUiLanguage(state.profile.translation);
  names = Object.fromEntries(Object.entries(languageNames).map(([code, name]) => [code, tr(name)]));
  fields = Object.fromEntries(Object.entries(fieldNames).map(([key, name]) => [key, tr(name)]));
  ratings = ratingNames.map(tr);
  document.querySelector('#pair').textContent =
    `${names[state.profile.target]} → ${names[state.profile.translation]} · ${state.profile.level}`;
  document.querySelectorAll('nav button').forEach(button => {
    if (button.dataset.page === page) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  if (page !== 'review' && !currentDeck()) deckId = state.decks[0]?.id;
  if (page === 'stats') {
    const stats = await api('/stats');
    if (version === viewVersion) renderStats(stats);
    return;
  }
  ({review: renderReview, library: renderLibrary, profile: renderProfile,
    tutor: renderTutor})[page]();
  bindDeck();
  if (page === 'profile') await renderKeys(version);
}

function renderProfile() {
  const languages = selected => Object.entries(names).map(([key, value]) => {
    const nativeName = nativeLanguageNames[key];
    return option(key, value === nativeName ? value : `${value} (${nativeName})`, selected);
  }).join('');
  screen.innerHTML = `<div class="studio-page">
    ${pageHeading(tr('Настройки'), tr('Языковой профиль и подключение ИИ.'))}
    <div class="settings-grid">
      <section class="surface profile-surface"><div class="surface-heading">
        <span class="feature-icon">${icon('languages')}</span><div><h2>${tr("Языковой профиль")}</h2>
        <p>${tr("У каждой пары языков свои колоды, диалоги и уровень. Язык перевода определяет язык интерфейса.")}</p></div></div>
        <form id="profile">
          <div class="field-pair">
            <label>${tr("Изучаемый язык")}<select name="target">${languages(state.profile.target)}</select></label>
            <label>${tr("Язык перевода")}<select name="translation">${languages(state.profile.translation)}</select></label>
          </div>
          <fieldset class="levels"><legend>${tr("Уровень CEFR")}</legend><div>
            ${['A1','A2','B1','B2','C1','C2'].map(level =>
              `<label><input type="radio" name="level" value="${level}" ${level === state.profile.level ? 'checked' : ''}><span>${level}</span></label>`).join('')}
          </div></fieldset>
          <div><button class="primary with-icon">${icon('circle-check')} ${tr("Сохранить настройки")}</button></div>
        </form></section>
      <section class="surface keys-surface"><div class="surface-heading">
        <span class="feature-icon feature-blue">${icon('settings-2')}</span><div><h2>${tr("Ключи API")}</h2>
        <p>${tr("Генерация карточек, озвучка и голосовая практика.")}</p></div></div>
        <div id="ai-key-settings"><p class="muted">${tr("Загружаем настройки…")}</p></div></section>
    </div></div>`;
  const form = screen.querySelector('#profile');
  const {target, translation, level} = form.elements;
  const draftLevels = new Map(state.profiles.map(profile => [`${profile.target}:${profile.translation}`, profile.level]));
  let draftPair = `${target.value}:${translation.value}`;
  function updateLanguagePair() {
    draftLevels.set(draftPair, level.value);
    draftPair = `${target.value}:${translation.value}`;
    level.value = draftLevels.get(draftPair) || 'A2';
    translation.setCustomValidity(target.value === translation.value ? tr('Выберите два разных языка.') : '');
  }
  target.addEventListener('change', updateLanguagePair);
  translation.addEventListener('change', updateLanguagePair);
  action(form, async () => {
    await api('/profile', 'PUT', formData(form));
    await refresh();
    message(tr('Настройки сохранены.'));
  });
}

async function renderKeys(version) {
  const settings = await api('/settings/keys');
  if (version !== viewVersion) return;
  const root = screen.querySelector('#ai-key-settings');
  root.innerHTML = `<p class="settings-connection" data-connected="${Boolean(state.ai_available)}">${state.ai_available
    ? tr('ИИ подключён') : tr('ИИ не подключён')}</p><div class="key-list">
    ${settings.keys.map((key, index) => `<div class="key-row">
      <span class="key-order" title="${tr("Приоритет")} ${index + 1}">${index + 1}</span><div>
      <strong>${escapeHTML(key.imported ? tr('Импортированный ключ') : key.label)}</strong><small>${escapeHTML(key.hint)}</small></div>
      <button class="icon-button" data-remove-key="${key.id}" aria-label="${tr("Удалить ключ")} ${escapeHTML(key.imported ? tr('Импортированный ключ') : key.label)}" title="${tr("Удалить ключ")}">${icon('trash-2')}</button></div>`).join('')}
    ${settings.environment ? `<p class="muted">${tr("В конце списка используется ключ из переменной среды.")}</p>` : ''}
    ${!settings.keys.length && !settings.environment ? `<p class="muted">${tr("Сохранённых ключей пока нет.")}</p>` : ''}
    </div>
    <p class="key-help">${tr("При исчерпании квоты используется следующий ключ. Ключи одного проекта делят квоту.")}</p>
    <details class="key-add" ${settings.keys.length || settings.environment ? '' : 'open'}>
      <summary>${tr("Добавить ключ")}</summary>
      <form id="add-key"><label>${tr("Название")}<input name="label" required maxlength="80" placeholder="${tr("Например, учебный проект")}"></label>
        <label>${tr("Ключ API")}<input name="key" type="password" required maxlength="512" autocomplete="off"></label>
        <div><button class="primary">${tr("Сохранить ключ")}</button></div></form>
    </details>`;
  action('#add-key', async (_, form) => {
    await api('/settings/keys', 'POST', formData(form));
    form.reset();
    await refresh();
    message(tr('Ключ сохранён.'));
  });
  root.querySelectorAll('[data-remove-key]').forEach(button => action(button, async () => {
    if (!await confirmAction(tr('Удалить ключ?'), tr('Lexiloop больше не будет использовать этот ключ.'), tr('Удалить ключ'))) return;
    await api(`/settings/keys/${button.dataset.removeKey}`, 'DELETE');
    await refresh();
  }));
}

function renderLibrary() {
  const deck = currentDeck();
  const items = cardsInDeck();
  const card = items.find(item => item.id === editing);
  const preview = items.find(item => item.id === previewId);
  const counts = new Map();
  for (const item of state.cards) counts.set(item.deck_id, (counts.get(item.deck_id) || 0) + 1);
  const newDeck = `<button class="primary with-icon" data-library-dialog="deck">${icon('plus')} ${tr("Новая колода")}</button>`;
  screen.innerHTML = `<div class="studio-page library-page">
    ${pageHeading(tr('Колоды'), tr('Собирайте лексику по темам и открывайте карточки для практики.'), deck ? newDeck : '')}
    ${deck ? `<div class="library-workspace">
    <section class="surface deck-list" aria-label="${tr("Мои колоды")}"><div class="deck-list-title"><h2>${tr("Мои колоды")}</h2><span>${state.decks.length}</span></div>
      ${state.decks.map(item => `<button class="deck-option" data-deck-id="${item.id}" aria-pressed="${item.id === deckId}">
        <span class="deck-icon">${icon('layers')}</span><span class="deck-option-text">
        <strong>${escapeHTML(item.name)}</strong><small>${item.target.toUpperCase()} → ${item.translation.toUpperCase()}</small></span>
        <span class="deck-count" aria-label="${tr("Карточек:")} ${counts.get(item.id) || 0}">${counts.get(item.id) || 0}</span></button>`).join('')}
    </section>
    <div class="library-main"><section class="deck-banner">
      <div><p class="deck-language">${icon('languages')} ${names[deck.target]} → ${names[deck.translation]}</p>
        <h2>${escapeHTML(deck.name)}</h2><p>${tr("Карточек ·")} ${items.length}</p></div>
      <button class="icon-button deck-settings" data-library-dialog="manage" aria-label="${tr("Настройки колоды")}" title="${tr("Настройки колоды")}">${icon('settings-2')}</button>
    </section>
    <section class="surface deck-words">
      <div class="words-header"><h2>${tr("Карточки")}</h2><div class="row">
        <button class="with-icon" data-library-dialog="card">${icon('plus')} ${tr("Вручную")}</button>
        <button class="primary with-icon" data-library-dialog="generate">${icon('sparkles')} ${tr("Сгенерировать")}</button>
      </div></div>
      ${items.length ? `<label class="word-search"><span class="sr-only">${tr("Поиск по словам или переводу")}</span>
        <input id="word-search" type="search" value="${escapeHTML(libraryQuery)}" placeholder="${tr("Поиск по словам или переводу")}"></label>` : ''}
      ${preview ? `<div id="card-preview" tabindex="-1"><button id="close-preview">${tr("Закрыть карточку")}</button>
        ${cardNavigation(items.indexOf(preview), items.length)}${studyCardMarkup(preview, deck)}</div>` : ''}
      <div class="vocab-grid">${items.map(item => `<article class="vocab-tile" data-search-word="${escapeHTML(item.term + ' ' + item.translation)}">
        <button class="vocab-open" data-preview="${item.id}" aria-expanded="${item.id === previewId}">
          <strong>${escapeHTML(item.term)}</strong><span>${escapeHTML(item.translation)}</span></button>
        <div class="vocab-actions"><button type="button" class="icon-button" data-edit="${item.id}" title="${tr("Изменить")}" aria-label="${tr("Изменить карточку")}">${icon('pencil')}</button>
        <button type="button" class="icon-button" data-delete="${item.id}" title="${tr("Удалить")}" aria-label="${tr("Удалить карточку")}">${icon('trash-2')}</button></div>
      </article>`).join('')}</div>
      <p class="inline-empty" id="empty-words" ${items.length ? 'hidden' : ''}>${items.length
        ? tr('По этому запросу ничего не нашлось.') : tr('Добавьте первое слово вручную или сгенерируйте карточки.')}</p>
    </section></div></div>` : `<div class="workspace-empty">${icon('layers')}<h2>${tr("Создайте первую колоду")}</h2>
      <p>${tr("Начните с темы, которую хотите практиковать.")}</p>${newDeck}</div>`}
    ${libraryDialogMarkup(libraryDialog, deck, card)}</div>`;

  screen.querySelectorAll('[data-library-dialog]').forEach(button => action(button, () => {
    editing = undefined;
    libraryDialog = button.dataset.libraryDialog;
    return render();
  }));
  screen.querySelectorAll('[data-deck-id]').forEach(button => action(button, () => {
    deckId = Number(button.dataset.deckId);
    editing = previewId = libraryDialog = undefined;
    libraryQuery = '';
    return render();
  }));
  const dialog = screen.querySelector('#library-dialog');
  if (dialog) {
    dialog.showModal();
    dialog.onclose = () => {
      if (dialog.isConnected) editing = libraryDialog = undefined;
    };
    dialog.oncancel = event => {
      if (dialog.dataset.busy === 'true') event.preventDefault();
    };
    action('#close-library-dialog', () => dialog.close());
  }
  const search = screen.querySelector('#word-search');
  if (search) {
    const tiles = [...screen.querySelectorAll('[data-search-word]')];
    const filter = () => {
      libraryQuery = search.value;
      const query = libraryQuery.trim().toLocaleLowerCase();
      tiles.forEach(tile => { tile.hidden = !tile.dataset.searchWord.toLocaleLowerCase().includes(query); });
      screen.querySelector('#empty-words').hidden = tiles.some(tile => !tile.hidden);
    };
    search.addEventListener('input', filter);
    filter();
  }
  action('#new-deck', async (_, form) => {
    const result = await api('/decks', 'POST', formData(form));
    deckId = result.id;
    editing = previewId = libraryDialog = undefined;
    libraryQuery = '';
    await refresh();
  });
  if (!deck) return;
  if (preview) {
    const container = screen.querySelector('#card-preview');
    const root = container.querySelector('.study-card');
    const items = cardsInDeck();
    bindStudyCard(root, preview);
    bindCardNavigation(container, root, items.indexOf(preview), items, async position => {
      previewId = items[position].id;
      await render();
      screen.querySelector('#card-preview')?.focus({preventScroll: true});
    });
  }
  action('#close-preview', () => { previewId = undefined; render(); });
  screen.querySelectorAll('[data-preview]').forEach(button => action(button, () => {
    previewId = Number(button.dataset.preview);
    render();
    screen.querySelector('#card-preview')?.scrollIntoView({block: 'nearest'});
  }));
  action('#rename', async (_, form) => {
    await api(`/decks/${deck.id}`, 'PUT', formData(form));
    libraryDialog = undefined;
    await refresh();
  });
  action('#remove-deck', async () => {
    if (!await confirmAction(tr('Удалить колоду?'), `«${deck.name}${tr("» и её карточки будут удалены.")}`, tr('Удалить колоду'))) return;
    await api(`/decks/${deck.id}`, 'DELETE');
    editing = previewId = libraryDialog = undefined;
    libraryQuery = '';
    await refresh();
  });
  action('#card', async (_, form) => {
    await api(card ? `/cards/${card.id}` : `/decks/${deck.id}/cards`, card ? 'PUT' : 'POST', formData(form));
    editing = libraryDialog = undefined;
    await refresh();
  });
  action('#generation-mode', (_, select) => {
    screen.querySelector('#text-upload').hidden = select.value !== 'text';
    const source = screen.querySelector('#source');
    const input = source.querySelector('textarea');
    source.hidden = select.value === 'level';
    input.disabled = source.hidden;
    input.required = !source.hidden;
    const count = screen.querySelector('#generation-count');
    count.hidden = select.value === 'words';
    count.querySelector('input').disabled = count.hidden;
    const prompts = {words: tr('Например: boarding pass, luggage'), text: tr('Вставьте текст для разбора'), topic: tr('Например: поездка на поезде')};
    input.placeholder = prompts[select.value] || '';
  });
  action('#text-file', async (_, input) => {
    const file = input.files[0];
    if (!file) return;
    if (file.size > 120000) throw new Error(tr('Файл слишком большой.'));
    const text = await file.text();
    if (text.length > 30000) throw new Error(tr('Допустимо до 30 000 символов.'));
    screen.querySelector('[name=content]').value = text;
  });
  action('#generate', async (_, form) => {
    const data = formData(form);
    if (data.mode !== 'words') data.count = Number(data.count);
    const modal = form.closest('dialog');
    const close = modal.querySelector('#close-library-dialog');
    const progress = form.querySelector('[data-generation-status]');
    modal.dataset.busy = 'true';
    close.disabled = true;
    progress.hidden = false;
    try {
      const result = await api(`/decks/${deck.id}/generate`, 'POST', data);
      libraryDialog = undefined;
      await refresh();
      const saved = result.added ? `${tr("Добавлено карточек:")} ${result.added}.` : tr('Новых карточек по этому запросу нет.');
      message(result.warning ? `${saved} ${serverMessage(result.warning)}` : saved);
    } finally {
      modal.dataset.busy = 'false';
      close.disabled = false;
      progress.hidden = true;
    }
  });
  screen.querySelectorAll('[data-edit]').forEach(button => action(button, () => {
    editing = Number(button.dataset.edit);
    libraryDialog = 'card';
    return render();
  }));
  screen.querySelectorAll('[data-delete]').forEach(button => action(button, async () => {
    if (!await confirmAction(tr('Удалить карточку?'), tr('Она исчезнет из колоды и очереди повторения.'), tr('Удалить карточку'))) return;
    await api(`/cards/${button.dataset.delete}`, 'DELETE');
    if (editing === Number(button.dataset.delete)) editing = undefined;
    if (previewId === Number(button.dataset.delete)) previewId = undefined;
    await refresh();
  }));
}

function libraryDialogMarkup(kind, deck, card) {
  if (!kind || (!deck && kind !== 'deck')) return '';
  const titles = {deck: tr('Новая колода'), manage: tr('Настройки колоды'), card: card ? tr('Редактировать карточку') : tr('Новая карточка'),
    generate: tr('Сгенерировать карточки')};
  const forms = {
    deck: `<form id="new-deck"><label>${tr("Название")}<input name="name" required maxlength="80" placeholder="${tr("Например, язык для поездок")}"></label>
      <p class="muted">${names[state.profile.target]} → ${names[state.profile.translation]}</p>
      <div><button class="primary">${tr("Создать колоду")}</button></div></form>`,
    manage: `<form id="rename"><label>${tr("Название")}<input name="name" value="${escapeHTML(deck?.name)}" required maxlength="80"></label>
      <div class="row"><button class="primary">${tr("Сохранить название")}</button><button type="button" class="danger-button" id="remove-deck">${tr("Удалить колоду")}</button></div></form>`,
    card: `<form id="card"><div class="field-pair">${Object.entries(fields).slice(0, 4).map(([key, label], index) =>
      `<label>${label}<input name="${key}" value="${escapeHTML(card?.[key])}" ${index < 2 ? 'required' : ''} maxlength="${[200,500,2000,2000][index]}"></label>`).join('')}</div>
      <details class="dialog-details" ${card ? 'open' : ''}><summary>${tr("Примеры и заметки")}</summary><div>
        ${Object.entries(fields).slice(4).map(([key, label]) => `<label>${label}<textarea name="${key}" maxlength="2000">${escapeHTML(card?.[key])}</textarea></label>`).join('')}
      </div></details><div><button class="primary">${tr("Сохранить карточку")}</button></div></form>`,
    generate: `<form id="generate"><p class="muted">${state.ai_available
      ? tr('Большие списки обрабатываются частями. Введённый текст отправляется в облачный сервис.')
      : tr('Локальный словарь поддерживает темы «поездки», «еда» и «работа».')}</p>
      <label>${tr("Режим")}<select name="mode" id="generation-mode"><option value="words">${tr("Список слов")}</option>
        <option value="text">${tr("По тексту")}</option><option value="topic">${tr("По теме")}</option><option value="level">${tr("По уровню")}</option></select></label>
      <label id="source">${tr("Исходный материал")}<textarea name="content" maxlength="30000" placeholder="${tr("Например: boarding pass, luggage")}" required></textarea></label>
      <label id="text-upload" hidden>${tr("Текстовый файл")}<input type="file" id="text-file" accept=".txt,text/plain"></label>
      <label id="generation-count" hidden>${tr("Сколько карточек подобрать")}<input name="count" type="number" value="24" min="1" step="1" required disabled></label>
      <div class="row"><button class="primary with-icon">${icon('sparkles')} ${tr("Добавить в колоду")}</button>
        <p class="generation-progress" data-generation-status role="status" hidden>${tr("Генерация по пакетам…")}</p></div></form>`,
  };
  return `<dialog class="studio-dialog" id="library-dialog" aria-labelledby="dialog-title">
    <div class="dialog-heading"><h2 id="dialog-title">${titles[kind]}</h2>
      <button type="button" class="icon-button" id="close-library-dialog" aria-label="${tr("Закрыть")}">${icon('x')}</button></div>
    <p class="dialog-error" role="alert" data-dialog-error hidden></p>${forms[kind]}</dialog>`;
}

function studyDetailsMarkup(card) {
  const details = ['explanation', 'collocations', 'patterns', 'forms', 'grammar', 'usage_note', 'distinctions', 'pronunciation_note'].filter(key => card[key]).map(key =>
    `<section class="study-note"><h3>${fields[key]}</h3><p>${escapeHTML(card[key])}</p></section>`).join('');
  return `${card.pos || card.ipa ? `<p class="study-part">${card.pos ? escapeHTML(card.pos) : ''}${card.pos && card.ipa ? ' · ' : ''}
      ${card.ipa ? `<span aria-label="${tr("Транскрипция")} ${escapeHTML(card.ipa)}">${escapeHTML(card.ipa)}</span>` : ''}</p>` : ''}
    ${card.examples ? `<section class="study-example"><h3>${tr("В контексте")}</h3><p>${escapeHTML(card.examples)}</p></section>` : ''}
    ${details ? `<div class="study-notes">${details}</div>` : ''}
    ${card.pos || card.ipa || card.examples || details ? '' : `<p class="muted">${tr("У этой карточки пока нет заметок.")}</p>`}`;
}

function studyFront(card, deck, incoming = false) {
  return `<div class="study-face study-front${incoming ? ' study-incoming' : ''}" ${incoming ? 'aria-hidden="true" inert' : ''}>
    <div class="study-meta"><span>${icon('languages')} ${names[deck.target]}</span><span>${escapeHTML(deck.name)}</span></div>
    <div class="study-word"><h2 lang="${deck.target}">${escapeHTML(card.term)}</h2></div>
  </div>`;
}

function studyCardMarkup(card, deck, review = false, rated = null) {
  const extraAvailable = ['examples', 'explanation', 'collocations', 'forms', 'usage_note', 'distinctions', 'patterns',
    'pronunciation_note'].some(key => !card[key]);
  return `<article class="study-card">
    <div class="study-stage"><div class="study-top"><div class="study-turn">
      ${studyFront(card, deck)}
      <div class="study-face study-back" inert>
        <div class="study-meta"><span>${icon('book-open')} ${names[deck.translation]}</span><span lang="${deck.target}">${escapeHTML(card.term)}</span></div>
        <div class="study-word study-answer"><h2 lang="${deck.translation}">${escapeHTML(card.translation)}</h2></div>
      </div>
    </div></div></div>
    <div class="study-dock"><div class="study-tools">
      <button type="button" class="study-audio" data-play>${icon('volume-2')} <span>${tr("Произношение")}</span></button>
      <button type="button" class="study-mic" data-open-speech aria-controls="speech-panel" aria-expanded="false">${icon('mic')} ${tr("Проверить речь")}</button>
      <button type="button" class="study-flip" data-flip aria-pressed="false" aria-controls="word-details${review ? ' review-ratings' : ''}">${icon('rotate-ccw')} <span>${review ? tr('Проверить ответ') : tr('Показать перевод')}</span></button>
      <audio data-reference hidden></audio>
      <p class="study-audio-status" data-audio-status aria-live="polite" hidden></p>
    </div>
    <section class="speech-panel" id="speech-panel" aria-labelledby="speech-title" hidden>
      <div class="speech-heading"><div><h2 id="speech-title">${tr("Проверка речи")}</h2><p>${escapeHTML(card.term)}</p></div>
        <div class="speech-actions">
          <button type="button" class="primary with-icon" data-record aria-pressed="false">${icon('mic')} <span>${tr("Записать")}</span></button>
          <button type="button" class="icon-button" data-close-speech aria-label="${tr("Закрыть проверку речи")}">${icon('x')}</button>
        </div></div>
      <div class="speech-tracks">
        <div class="speech-track">
          <div class="track-meta"><strong>${tr("Эталон")}</strong><span data-reference-duration></span></div>
          <button type="button" class="icon-button" data-replay-reference aria-label="${tr("Прослушать эталон")}" title="${tr("Прослушать эталон")}" disabled>${icon('volume-2')}</button>
          <div class="track-wave"><canvas data-wave="reference" width="900" height="62" aria-label="${tr("Звуковая волна эталона")}"></canvas></div>
          <p class="speech-audio-state" data-reference-status role="status"></p>
        </div>
        <div class="speech-track" data-attempt-track>
          <div class="track-meta"><strong>${tr("Ваша запись")}</strong><span data-attempt-duration></span></div>
          <button type="button" class="icon-button" data-replay-attempt aria-label="${tr("Прослушать свою запись")}" title="${tr("Прослушать свою запись")}" disabled>${icon('volume-2')}</button>
          <div class="track-wave"><canvas data-wave="attempt" width="900" height="62" aria-label="${tr("Звуковая волна вашей записи")}"></canvas></div>
        </div>
      </div>
      <p class="dialog-error" role="alert" data-dialog-error hidden></p>
      <audio data-attempt-player hidden></audio>
      <section class="study-feedback speech-coach" aria-labelledby="assessment-title">
        <h3 id="assessment-title">${icon('sparkles')} ${tr("Оценка произношения")}</h3>
        <div class="speech-result" role="status">
          <p data-verdict hidden></p>
          <p data-assessment>${tr("Запишите слово, чтобы получить подсказку.")}</p>
          <ul data-issues hidden></ul>
          <p data-tip hidden><strong>${tr('Как потренироваться')}</strong> <span></span></p>
        </div>
        <p data-assessment-error role="status" hidden></p>
        <button type="button" class="with-icon" data-retry-assessment hidden>${icon('rotate-ccw')} <span>${tr("Повторить оценку")}</span></button>
      </section>
    </section></div>
    ${review ? `<div class="study-rating" id="review-ratings" data-ratings hidden><p>${rated
      ? `${icon('circle-check')} ${tr("Оценено ·")} ${ratings[rated - 1]}` : tr('Как вспомнили слово?')}</p>
      <div>${ratings.map((label, index) => `<button type="button" ${rated ? `data-past-rating="${index + 1}"` : `data-rating="${index + 1}"`} disabled
        ${rated === index + 1 ? 'class="saved-rating"' : ''}>${label}</button>`).join('')}</div></div>` : ''}
    <section class="study-details" id="word-details" aria-label="${tr("Сведения о слове")}" hidden><h3>${tr("О слове")}</h3>
      <div class="study-details-content" data-word-details>${studyDetailsMarkup(card)}</div>
      ${extraAvailable && state.ai_available ? `<div class="study-enrich"><button type="button" data-enrich>${icon('sparkles')} ${tr("Дополнить карточку")}</button>
        <span data-enrich-status aria-live="polite"></span></div>` : ''}
    </section>
  </article>`;
}

function bindStudyCard(root, card, review = false) {
  const flip = root.querySelector('[data-flip]');
  const ratingPanel = root.querySelector('[data-ratings]');
  const details = root.querySelector('#word-details');
  const ratingButtons = [...root.querySelectorAll('[data-rating]')];
  const front = root.querySelector('.study-front');
  const back = root.querySelector('.study-back');
  action(flip, () => {
    if (root.matches('.is-rating, .is-leaving')) return;
    const flipped = root.classList.toggle('is-flipped');
    front.inert = flipped;
    back.inert = !flipped;
    flip.setAttribute('aria-pressed', String(flipped));
    flip.querySelector('span').textContent = flipped ? tr('К слову') : review ? tr('Проверить ответ') : tr('Показать перевод');
    details.hidden = !flipped;
    if (ratingPanel) {
      ratingPanel.hidden = !flipped;
      ratingButtons.forEach(button => { button.disabled = !flipped; });
    }
  });
  action(root.querySelector('[data-enrich]'), async (_, button) => {
    const feedback = root.querySelector('[data-enrich-status]');
    feedback.textContent = tr('Подбираем дополнительный контекст…');
    try {
      const result = await api(`/cards/${card.id}/enrich`, 'POST');
      Object.assign(card, result.fields);
      if (!root.isConnected) return;
      if (!result.added) {
        feedback.textContent = tr('Новых сведений для этого значения пока нет.');
        return;
      }
      root.querySelector('[data-word-details]').innerHTML = studyDetailsMarkup(card);
      feedback.textContent = tr('Карточка дополнена.');
      button.hidden = true;
    } catch (error) {
      feedback.textContent = error.message;
    }
  });
  bindPronunciation(root, card);
  ratingButtons.forEach(button => action(button, async () => {
    if (root.matches('.is-rating, .is-leaving')) return;
    const session = reviewSession;
    root.classList.add('is-rating');
    ratingButtons.forEach(element => element.disabled = true);
    try {
      const result = await api(`/cards/${card.id}/review`, 'POST', {rating: Number(button.dataset.rating), due: card.due});
      card.due = result.due;
      session.ratings.set(card.id, Number(button.dataset.rating));
      if (root.isConnected && session === reviewSession) {
        const {cards, index} = session;
        const after = cards.findIndex((id, position) => position > index && !session.ratings.has(id));
        const before = cards.findIndex(id => !session.ratings.has(id));
        const next = after >= 0 ? after : before >= 0 ? before : index;
        if (next !== index) {
          await animateCardChange(root, state.cards.find(item => item.id === cards[next]), Math.sign(next - index));
        }
        if (!root.isConnected || session !== reviewSession) return;
        session.index = next;
        await render();
        (screen.querySelector('[data-flip]') || screen.querySelector('.review-view'))?.focus({preventScroll: true});
      }
    } catch (error) {
      root.classList.remove('is-rating', 'is-leaving');
      ratingButtons.forEach(element => element.disabled = false);
      throw error;
    }
  }));
}

function previewCard(stage, nextCard) {
  const previous = stage.querySelector('.study-incoming');
  if (previous?.dataset.cardId === String(nextCard?.id)) return previous;
  previous?.remove();
  if (!nextCard) return;
  const deck = state.decks.find(item => item.id === nextCard.deck_id);
  stage.insertAdjacentHTML('beforeend', studyFront(nextCard, deck, true));
  const incoming = stage.querySelector('.study-incoming');
  incoming.dataset.cardId = nextCard.id;
  return incoming;
}

async function animateCardChange(root, nextCard, direction) {
  if (!nextCard) return;
  const stage = root.querySelector('.study-stage');
  const top = stage.querySelector('.study-top');
  const dragPosition = getComputedStyle(top).transform;
  const incoming = previewCard(stage, nextCard);
  const previewPosition = getComputedStyle(incoming).transform;
  root.classList.add('is-leaving');
  const gentle = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const duration = gentle ? 340 : 500;
  const bounds = stage.getBoundingClientRect();
  const clearance = bounds.height * .11 + 24;
  const exitX = direction > 0 ? -bounds.right - clearance : innerWidth - bounds.left + clearance;
  const leaving = top.animate([
    {transform: dragPosition},
    {transform: `translateX(${exitX}px) rotate(${gentle ? 0 : -direction * 6}deg)`},
  ], {duration, easing: 'cubic-bezier(.24,.58,.34,1)', fill: 'both'});
  const arriving = incoming.animate([
    {transform: previewPosition},
    {transform: 'none'},
  ], {duration, easing: 'cubic-bezier(.19,.7,.26,1)', fill: 'both'});
  await Promise.allSettled([leaving.finished, arriving.finished]);
}

function bindCardNavigation(container, card, index, items, select) {
  const stage = card.querySelector('.study-stage');
  const top = stage.querySelector('.study-top');
  const length = items.length;
  const change = async direction => {
    const next = index + direction;
    if (next < 0 || next >= length || card.matches('.is-rating, .is-leaving') || stage.classList.contains('is-returning')) return;
    await animateCardChange(card, items[next], direction);
    if (card.isConnected) await select(next);
  };
  action(container.querySelector('[data-prev]'), () => change(-1));
  action(container.querySelector('[data-next]'), () => change(1));
  container.onkeydown = event => {
    if (!['ArrowLeft', 'ArrowRight'].includes(event.key) || event.altKey || event.ctrlKey ||
        event.metaKey || event.target.closest('input, textarea, select, audio, [contenteditable], .speech-panel')) return;
    event.preventDefault();
    void change(event.key === 'ArrowLeft' ? -1 : 1);
  };
  let drag;
  stage.onpointerdown = event => {
    if (!event.isPrimary || event.button !== 0 || event.target.closest('button, a') ||
        stage.classList.contains('is-returning')) return;
    drag = {id: event.pointerId, x: event.clientX, y: event.clientY, active: false};
  };
  stage.onpointermove = event => {
    if (drag?.id !== event.pointerId) return;
    const distance = event.clientX - drag.x;
    if (!drag.active && Math.abs(distance) > 10 && Math.abs(distance) > Math.abs(event.clientY - drag.y) * 1.3) {
      drag.active = true;
      if (event.pointerType === 'mouse') stage.setPointerCapture(event.pointerId);
      stage.classList.add('is-dragging');
    }
    if (drag.active) {
      const direction = distance < 0 ? 1 : -1;
      const incoming = previewCard(stage, items[index + direction]);
      stage.style.setProperty('--drag-x', `${incoming ? distance : distance * .25}px`);
      if (incoming) {
        stage.style.setProperty('--stack-progress', Math.min(1, Math.abs(distance) / stage.clientWidth));
      }
    }
  };
  const endDrag = async event => {
    if (drag?.id !== event.pointerId) return;
    const distance = event.clientX - drag.x;
    const active = drag.active;
    drag = undefined;
    if (!active) return;
    const direction = distance < 0 ? 1 : -1;
    const crossed = Math.abs(distance) >= Math.min(100, stage.clientWidth * .23);
    if (event.type === 'pointerup' && crossed && items[index + direction]) {
      void change(direction);
      return;
    }
    const incoming = stage.querySelector('.study-incoming');
    const position = getComputedStyle(top).transform;
    const incomingPosition = incoming && getComputedStyle(incoming).transform;
    stage.classList.remove('is-dragging');
    stage.classList.add('is-returning');
    stage.style.removeProperty('--drag-x');
    stage.style.removeProperty('--stack-progress');
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const timing = {duration: 240, easing: 'cubic-bezier(.2,.8,.25,1)'};
      const animations = [top.animate([{transform: position}, {transform: 'none'}], timing)];
      if (incoming) animations.push(incoming.animate([{transform: incomingPosition}, {transform: getComputedStyle(incoming).transform}], timing));
      await Promise.allSettled(animations.map(animation => animation.finished));
    }
    incoming?.remove();
    stage.classList.remove('is-returning');
  };
  stage.onpointerup = stage.onpointercancel = endDrag;
  stage.onlostpointercapture = event => {
    if (event.target === stage) endDrag(event);
  };
}

function cardNavigation(index, length) {
  return `<div class="card-navigation">
    <button type="button" data-prev ${index ? '' : 'disabled'} aria-label="${tr("Предыдущая карточка")}"><span>${icon('arrow-right')}</span></button>
    <span aria-live="polite">${index + 1} / ${length}</span>
    <button type="button" data-next ${index + 1 < length ? '' : 'disabled'} aria-label="${tr("Следующая карточка")}">${icon('arrow-right')}</button>
  </div>`;
}

function renderReview() {
  const cards = deckId ? cardsInDeck() : state.cards;
  const due = cards.filter(card => new Date(card.due) <= new Date()).sort((a, b) => a.due.localeCompare(b.due));
  if (!reviewSession) reviewSession = {cards: due.map(card => card.id), index: 0, ratings: new Map()};
  const {cards: ids, index, ratings: scored} = reviewSession;
  const card = cards.find(item => item.id === ids[index]);
  const remaining = ids.filter(id => !scored.has(id)).length;
  const next = cards.map(item => item.due).sort()[0];
  screen.innerHTML = `<section class="review-view" tabindex="-1">
    <div class="review-heading"><div><h1>${tr("Повторение")}</h1>
    ${card ? `<p>${icon('layers')} ${remaining ? `${tr("Без оценки ·")} ${remaining}` : tr('Все карточки оценены')}</p>` : ''}</div>${deckPicker(true)}</div>
    ${card ? cardNavigation(index, ids.length) + studyCardMarkup(card, state.decks.find(deck => deck.id === card.deck_id), true, scored.get(card.id)) +
      (remaining ? '' : `<button type="button" class="review-new-queue" id="review-refresh">${tr("Проверить очередь")}</button>`)
      : `<div class="review-empty">${icon(cards.length ? 'circle-check' : 'layers')}
      <h2>${cards.length ? tr('Пока всё повторено') : tr('Здесь появятся карточки')}</h2>
      <p>${next ? `${tr("Следующее повторение ·")} ${when(next)}` : tr('Создайте колоду и добавьте первые слова.')}</p>
      <div class="row"><button id="go-library" class="primary">${tr("Открыть колоды")} ${icon('arrow-right')}</button>
      ${next ? `<button id="review-refresh">${tr("Проверить очередь")}</button>` : ''}</div></div>`}</section>`;
  action('#go-library', () => navigate('library'));
  action('#review-refresh', () => { reviewSession = undefined; return refresh(); });
  if (card) {
    const root = screen.querySelector('.study-card');
    bindStudyCard(root, card, true);
    bindCardNavigation(screen.querySelector('.review-view'), root, index,
      ids.map(id => cards.find(item => item.id === id)), async position => {
      reviewSession.index = position;
      await render();
      screen.querySelector('.review-view')?.focus({preventScroll: true});
    });
  }
}

function renderStats(stats) {
  const found = ratings.map((_, index) => stats.reviews.filter(row => row.rating === index + 1).length);
  const metrics = [
    ['layers', tr('Карточки на повторении'), stats.learned, tr('На этапе повторения FSRS')],
    ['repeat-2', tr('Всего оценок'), stats.total, tr('За всё время')],
    ['circle-check', tr('Вспомнили'), stats.total ? Math.round(stats.recalled / stats.total * 100) + '%' : '—', tr('Оценка «Трудно» и выше')],
  ];
  const stages = [
    ['new', tr('Новые')], ['learning', tr('В изучении')], ['review', tr('На повторении')], ['relearning', tr('Переучиваем')],
  ];
  const deckTotal = stages.reduce((sum, [key]) => sum + stats.stages[key], 0);
  const largest = Math.max(1, ...stats.activity.map(day => day.actions));
  const chartDate = value => new Intl.DateTimeFormat(uiLanguage, {day: 'numeric', month: 'short', timeZone: 'Europe/Moscow'})
    .format(new Date(value + 'T12:00:00Z'));
  const protection = stats.streak;
  screen.innerHTML = `<div class="studio-page stats-page">
    ${pageHeading(tr('Статистика'), tr('Общая активность по всем языковым профилям.'),
      `<button id="stats-review" class="with-icon">${icon('arrow-right')} ${tr("К повторению")}</button>`)}
    <div class="metric-grid">${metrics.map(([glyph, label, value, note], index) =>
      `<section class="surface metric metric-${index}"><div>${icon(glyph)} <h2>${label}</h2></div>
        <strong>${value}</strong><p>${note}</p></section>`).join('')}</div>
    <div class="activity-grid">
      <section class="surface trend-surface"><div class="surface-heading">
        <span class="feature-icon">${icon('calendar-days')}</span><div><h2>${tr("Активность за две недели")}</h2>
        <p>${chartDate(stats.activity[0].date)} — ${chartDate(stats.activity.at(-1).date)}</p></div></div>
        <ol class="study-calendar">${stats.activity.map(day => {
          const caption = `${chartDate(day.date)} ${tr("· занятий:")} ${day.actions}${day.visited ? tr(' · визит') : ''}${day.protected ? tr(' · серия защищена') : ''}`;
          return `<li aria-label="${caption}" title="${caption}">
            <div class="day-column" aria-hidden="true"><div class="day-bar" style="--day-height:${day.actions * 100 / largest}%"></div></div>
            <span class="day-date" aria-hidden="true">${Number(day.date.slice(-2))}</span>
            <span class="day-marker" aria-hidden="true">${day.protected ? icon('shield') : day.visited ? '<i></i>' : ''}</span></li>`;
        }).join('')}</ol>
        <div class="calendar-legend"><span><i></i>${tr("Визит")}</span><span><b></b>${tr("Повторения и упражнения")}</span><span>${icon('shield')}${tr("Защита серии")}</span></div>
      </section>
      <section class="surface streak-surface"><div class="surface-heading">
        <span class="feature-icon fire-icon">${icon('flame')}</span><div><h2>${tr("Серия занятий")}</h2><p>${tr("Дни подряд")}</p></div></div>
        <div class="streak-number">${protection.days}</div>
        <p class="streak-credit">${icon('shield')} ${tr("Доступно защит ·")} <strong>${protection.credits}</strong></p>
        ${protection.recoverable ? `<button class="with-icon" id="protect-streak">${icon('shield')} ${tr("Защитить")} ${chartDate(protection.recoverable)}</button>` : ''}
        <p class="streak-help">${tr("Защита покрывает один пропущенный день. Новая выдаётся за каждые семь дней практики.")}</p>
      </section>
    </div>
    <section class="surface progress-surface"><div class="surface-heading"><span class="feature-icon">${icon('layers')}</span>
      <div><h2>${tr("Знание слов")}</h2><p>${tr("Карточки по стадиям запоминания FSRS ·")} ${deckTotal}</p></div></div>
      ${deckTotal ? `<div class="stage-strip" aria-hidden="true">${stages.map(([key]) =>
        `<span data-stage="${key}" style="width:${stats.stages[key] * 100 / deckTotal}%"></span>`).join('')}</div>` : ''}
      <ul class="stage-list">${stages.map(([key, label]) => `<li data-stage="${key}"><span>${label}</span><strong>${stats.stages[key]}</strong></li>`).join('')}</ul>
    </section>
    <div class="stats-grid">
      <section class="surface"><div class="surface-heading"><span class="feature-icon">${icon('chart-no-axes-column')}</span>
        <div><h2>${tr("Распределение оценок")}</h2><p>${tr("Последние оценки ·")} ${stats.reviews.length}</p></div></div>
        ${stats.reviews.length ? `<ul class="rating-bars">${ratings.map((label, index) =>
          `<li data-grade="${index + 1}"><span>${label}</span><div class="bar-track" aria-hidden="true">
            <div style="width:${found[index] * 100 / stats.reviews.length}%"></div></div><strong>${found[index]}</strong></li>`).join('')}</ul>`
          : `<p class="inline-empty">${tr("Распределение появится после первых повторений.")}</p>`}
      </section>
      <section class="surface"><div class="surface-heading"><span class="feature-icon feature-blue">${icon('audio-lines')}</span>
        <div><h2>${tr("Голосовая практика")}</h2><p>${tr("Упражнения и диалоги")}</p></div></div>
        <div class="activity-list">${stats.exercises.map(entry => {
          const date = `<time datetime="${escapeHTML(entry.created_at)}">${when(entry.created_at)}</time>`;
          if (entry.kind === 'live_dialog') return `<div class="activity-row">
            <span class="activity-icon">${icon('message-circle')}</span><div><strong>${tr("Голосовой диалог")}</strong>
              <small>${names[entry.result.target] || ''}</small></div>${date}</div>`;
          const speech = entry.kind === 'pronunciation';
          return `<div class="activity-row"><span class="activity-icon">${icon(speech ? 'mic' : 'message-circle')}</span><div>
            <strong>${speech ? escapeHTML(entry.result.term) : tr('Текстовый диалог')}</strong>
            <small>${speech ? tr('Тренировка произношения') : `${tr("Совпадений ·")} ${entry.result.used.length} ${tr("из")} ${entry.result.used.length + entry.result.missed.length}`}</small></div>${date}</div>`;
        }).join('') || `<p class="inline-empty">${tr("Здесь появятся результаты упражнений.")}</p>`}</div>
      </section>
    </div>
    <section class="surface review-log"><div class="surface-heading"><span class="feature-icon">${icon('repeat-2')}</span>
      <div><h2>${tr("История повторений")}</h2><p>${tr("Последние оценки карточек")}</p></div></div>
      ${stats.reviews.length ? `<table><thead><tr><th scope="col">${tr("Карточка")}</th><th scope="col">${tr("Оценка")}</th><th scope="col">${tr("Время")}</th></tr></thead>
      <tbody>${stats.reviews.map(row => `<tr><th scope="row">${escapeHTML(row.term)}</th>
        <td><span class="grade" data-grade="${row.rating}">${ratings[row.rating - 1]}</span></td>
        <td><time datetime="${escapeHTML(row.rated_at)}">${when(row.rated_at)}</time></td></tr>`).join('')}</tbody></table>`
      : `<p class="inline-empty">${tr("Пока нет оценок.")}</p>`}
    </section></div>`;
  action('#stats-review', () => navigate('review'));
  action('#protect-streak', async () => {
    await api('/stats/streak/protect', 'POST', {day: protection.recoverable});
    await render();
    message(tr('Серия за пропущенный день защищена.'));
  });
  bindConversationDecks(screen);
}

function renderTutor() {
  if (state.ai_available) {
    screen.innerHTML = `<div class="studio-page tutor-page">
      ${pageHeading(tr('Репетитор'), tr('Практикуйте речь в реальном времени и разбирайте диалоги.'))}
      <div class="live-workspace">
        <section class="tutor-room live-controls" id="live-controls" data-phase="idle">
          <div class="tutor-stage">
            <p class="voice-engine">Live Chat · <span id="tutor-language">${names[state.profile.target]}</span> · ${state.profile.level}</p>
            <div class="voice-orb" aria-hidden="true">${icon('mic')}</div>
            <p class="live-status" id="live-status" role="status">${tr("Готов к беседе")}</p>
            <div class="live-button-slot">
              <button class="primary with-icon" id="start-live">${icon('mic')} ${tr("Начать диалог")}</button>
              <button class="with-icon" id="finish-live" hidden disabled>${icon('square')} ${tr("Завершить диалог")}</button>
            </div>
            <button type="button" id="pause-live" class="with-icon" aria-pressed="false" hidden>${icon('mic')} <span>${tr("Пауза микрофона")}</span></button>
          </div>
          <form id="live-options" class="live-options">
            <label>${tr("Слова для практики")}<select id="live-deck" name="deck"><option value="">${tr("Свободная беседа")}</option>
              ${state.decks.map(deck => option(deck.id, deck.name)).join('')}</select></label>
            <details class="live-preferences"><summary>${tr("Тема и тон")}</summary><div>
              <label>${tr("Тема")} <small>${tr("необязательно")}</small><input name="topic" maxlength="180" placeholder="${tr("Например, регистрация на рейс")}"></label>
              <label>${tr("Тон")}<select name="tone"><option value="">${tr("По умолчанию")}</option><option value="friendly">${tr("Дружеский")}</option>
                <option value="calm">${tr("Спокойный")}</option><option value="professional">${tr("Деловой")}</option>
                <option value="challenging">${tr("Требовательный")}</option></select></label>
            </div></details>
          </form>
        </section>
        <section class="surface live-chat"><div class="surface-heading">
          <span class="feature-icon feature-blue">${icon('message-circle')}</span><div><h2>${tr("Диалоги")}</h2></div></div>
          <div id="live-session" class="live-chat-view" tabindex="0" aria-label="${tr("Реплики диалога")}">
            <div class="live-empty">${icon('audio-lines')}<p>${tr("Начните беседу, чтобы увидеть расшифровку.")}</p></div></div>
        </section>
      </div>
    </div>`;
    const options = screen.querySelector('#live-options');
    options.onsubmit = event => event.preventDefault();
    action('#live-deck', (_, select) => {
      const selected = state.decks.find(deck => deck.id === Number(select.value));
      screen.querySelector('#tutor-language').textContent = names[selected?.target || state.profile.target];
    });
    action('#start-live', async () => {
      stopLiveTutor();
      const data = formData(options);
      await startLiveTutor(Number(data.deck), screen.querySelector('#live-session'), {topic: data.topic, tone: data.tone});
    });
    void showChatArchive(screen.querySelector('#live-session')).catch(error => message(error.message));
    return;
  }
  screen.innerHTML = `<div class="studio-page tutor-page">
    ${pageHeading(tr('Репетитор'), tr('Текстовая практика слов из колоды.'))}
    <div class="tutor-workspace"><section class="tutor-room" data-phase="idle">
      <div class="tutor-stage"><div class="voice-orb">${icon('message-circle')}</div>
        <h2>${tr("Текстовая практика")}</h2>
        <p>${tr("Ответьте на вопросы со словами из вашей колоды.")}</p>
        <button class="primary with-icon" id="start-tutor"
          ${cardsInDeck().length ? '' : 'disabled'}>${icon('arrow-right')} ${tr("Начать диалог")}</button>
      </div>
      <div class="tutor-session" id="conversation"></div>
      <div class="tutor-session"><h2>${tr("Диалоги")}</h2><div id="offline-chat" class="live-chat-view"></div></div>
    </section>
    <section class="surface tutor-setup"><div class="surface-heading"><span class="feature-icon">${icon('settings-2')}</span>
      <div><h2>${tr("Перед диалогом")}</h2><p>${tr("Язык и слова для практики")}</p></div></div>
      ${currentDeck() ? deckPicker() : `<p class="inline-empty">${tr("Сначала создайте колоду.")}</p>`}
      <dl class="tutor-facts"><div><dt>${tr("Язык беседы")}</dt><dd>${names[currentDeck()?.target || state.profile.target]}</dd></div>
        <div><dt>${tr("Уровень")}</dt><dd>${state.profile.level}</dd></div></dl>
    </section></div></div>`;
  void showChatArchive(screen.querySelector('#offline-chat')).catch(error => message(error.message));
  action('#start-tutor', async () => {
    const version = viewVersion;
    const deck = deckId;
    const session = await api(`/decks/${deck}/tutor`);
    if (version !== viewVersion) return;
    let answers = [];
    const conversation = screen.querySelector('#conversation');
    conversation.closest('.tutor-room').dataset.phase = 'active';
    function turn() {
      const prompt = session.prompts[answers.length];
      conversation.innerHTML = `<form id="reply"><h2>${escapeHTML(prompt)}</h2>
        <label>${tr("Ответ")}<textarea name="answer" required maxlength="2000"></textarea></label>
        <div class="row"><button type="button" id="dictate" hidden>${tr("Диктовать")}</button>
        <button class="primary">${answers.length + 1 === session.terms.length ? tr('Получить отчёт') : tr('Ответить')}</button></div></form>`;
      const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (Recognition) {
        const button = screen.querySelector('#dictate');
        button.hidden = false;
        action(button, () => {
          const recognition = new Recognition();
          recognition.lang = session.language;
          const input = conversation.querySelector('textarea');
          recognition.onresult = event => { input.value = event.results[0][0].transcript; };
          recognition.onerror = () => message(tr('Распознавание браузера недоступно. Введите ответ вручную.'));
          recognition.start();
        });
      }
      action('#reply', async (_, form) => {
        const next = [...answers, formData(form).answer.trim()];
        if (!next.at(-1)) throw new Error(tr('Введите ответ.'));
        if (next.length < session.terms.length) { answers = next; turn(); return; }
        const result = await api(`/decks/${deck}/tutor`, 'POST', {terms: session.terms, answers: next});
        conversation.closest('.tutor-room').dataset.phase = 'report';
        conversation.innerHTML = `<h2>${tr("Отчёт")}</h2>
          <p>${tr("Совпадения ·")} ${escapeHTML(result.used.join(', ') || tr('нет'))}</p>
          <p>${tr("Без совпадения ·")} ${escapeHTML(result.missed.join(', ') || tr('нет'))}</p>
          <p>${escapeHTML(serverMessage(result.feedback))}</p>`;
      });
    }
    turn();
  });
}

function setAttempt(blob) {
  if (attemptURL) URL.revokeObjectURL(attemptURL);
  attemptURL = blob ? URL.createObjectURL(blob) : undefined;
}

function encodeWav(samples, rate) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  for (const [offset, label] of [[0,'RIFF'],[8,'WAVE'],[12,'fmt '],[36,'data']]) {
    [...label].forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)));
  }
  for (const [offset, value] of [[4,buffer.byteLength-8],[16,16],[24,rate],[28,rate*2],[40,samples.length*2]]) {
    view.setUint32(offset, value, true);
  }
  for (const [offset, value] of [[20,1],[22,1],[32,2],[34,16]]) view.setUint16(offset, value, true);
  samples.forEach((value, index) => view.setInt16(44 + 2 * index, Math.max(-1, Math.min(1, value)) * 32767, true));
  return new Blob([buffer], {type:'audio/wav'});
}

function plot(canvas, samples, duration, color) {
  const ctx = canvas.getContext('2d');
  const {width, height} = canvas;
  ctx.clearRect(0, 0, width, height);
  ctx.lineWidth = 1;
  ctx.strokeStyle = '#3a3b40';
  ctx.beginPath();
  for (let second = 1; second < duration; second++) {
    const x = second / duration * width;
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
  }
  ctx.moveTo(0, height / 2);
  ctx.lineTo(width, height / 2);
  ctx.stroke();
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.beginPath();
  const peak = Math.max(.001, ...samples);
  samples.forEach((value, index) => {
    const x = index / samples.length * width;
    const amplitude = Math.abs(value) / peak * height * .42;
    ctx.moveTo(x, height / 2 - amplitude);
    ctx.lineTo(x, height / 2 + amplitude);
  });
  ctx.stroke();
}

function waveformFromAudio(audio) {
  const channel = audio.getChannelData(0);
  const samples = Array.from({length: 256}, (_, index) => {
    const start = Math.floor(index * channel.length / 256);
    const end = Math.floor((index + 1) * channel.length / 256);
    let peak = 0;
    for (let i = start; i < end; i++) peak = Math.max(peak, Math.abs(channel[i]));
    return peak;
  });
  return {duration: audio.duration, samples};
}

async function decodeAudio(bytes) {
  const context = new AudioContext();
  try {
    return await context.decodeAudioData(bytes);
  } finally {
    await context.close();
  }
}

async function readReferenceWave(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(tr('Эталон не загрузился.'));
  return waveformFromAudio(await decodeAudio(await response.arrayBuffer()));
}

function stopCardMedia() {
  dismissSpeech?.();
  if (recorder?.state === 'recording') recorder.stop();
  referencePlayer?.pause();
  referencePlayer = undefined;
  attemptPlayer?.pause();
  attemptPlayer = undefined;
  setAttempt(null);
}

function bindPronunciation(root, card) {
  const url = `/cards/${card.id}/audio`;
  const cacheKey = JSON.stringify([card.id, card.deck_id, card.term]);
  const player = root.querySelector('[data-reference]');
  const recording = root.querySelector('[data-attempt-player]');
  const sheet = root.querySelector('#speech-panel');
  const toolbar = root.querySelector('.study-tools');
  const toggle = root.querySelector('[data-open-speech]');
  const close = root.querySelector('[data-close-speech]');
  const referenceWave = sheet.querySelector('[data-wave="reference"]');
  const attemptWave = sheet.querySelector('[data-wave="attempt"]');
  const referenceStatus = sheet.querySelector('[data-reference-status]');
  const referenceDuration = sheet.querySelector('[data-reference-duration]');
  const replayReference = sheet.querySelector('[data-replay-reference]');
  const replayAttempt = sheet.querySelector('[data-replay-attempt]');
  const attemptDuration = sheet.querySelector('[data-attempt-duration]');
  const mic = sheet.querySelector('[data-record]');
  const micLabel = mic.querySelector('span');
  const retry = sheet.querySelector('[data-retry-assessment]');
  const assessment = sheet.querySelector('[data-assessment]');
  const verdict = sheet.querySelector('[data-verdict]');
  const issues = sheet.querySelector('[data-issues]');
  const tip = sheet.querySelector('[data-tip]');
  const tipText = tip.querySelector('span');
  const assessmentError = sheet.querySelector('[data-assessment-error]');
  const retryLabel = retry.querySelector('span');
  const verdictLabels = {
    correct: tr('Произношение верное'), needs_work: tr('Что поправить'),
    wrong_word: tr('Прозвучало другое слово'), unclear: tr('Запись трудно оценить'),
  };
  const warning = sheet.querySelector('[data-dialog-error]');
  const button = root.querySelector('[data-play]');
  const label = button.querySelector('span');
  const audioStatus = root.querySelector('[data-audio-status]');
  let ready = false, watching = false, lastStatus;
  let referenceRequest, waveform, requestingAudio;
  let take, playingTake, analyzing, active, capturing = false, captureError = '';
  let opening = 0;
  const sheetActive = () => root.isConnected && !sheet.hidden;
  referencePlayer = player;
  attemptPlayer = recording;

  function scrollToSpeech() {
    requestAnimationFrame(() => {
      if (!sheetActive()) return;
      const bounds = sheet.getBoundingClientRect();
      const padding = 18;
      const delta = Math.min(bounds.top - padding, bounds.bottom - innerHeight + padding);
      if (delta > 1) window.scrollBy({
        top: delta, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
      });
    });
  }

  function updatePlayhead(audio, wave) {
    const fraction = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.currentTime / audio.duration : 0;
    wave.parentElement.style.setProperty('--playhead', `${Math.min(1, fraction) * 100}%`);
  }
  player.ontimeupdate = () => updatePlayhead(player, referenceWave);
  recording.ontimeupdate = () => updatePlayhead(recording, attemptWave);

  function drawTracks() {
    const reference = waveform?.samples || [];
    const duration = waveform?.duration || 0;
    const attempt = take?.samples || [];
    const recordedDuration = take?.duration || 0;
    plot(referenceWave, reference, duration, '#c9cbd0');
    plot(attemptWave, attempt, recordedDuration, '#a9c2ee');
    referenceDuration.textContent = duration ? `${duration.toFixed(2)} ${tr("с")}` : '';
    attemptDuration.textContent = recordedDuration ? `${recordedDuration.toFixed(2)} ${tr("с")}` : '';
    replayAttempt.disabled = !take || capturing;
    updatePlayhead(player, referenceWave);
    updatePlayhead(recording, attemptWave);
  }

  function hasAssessmentDetails(feedback) {
    return Boolean(feedback?.tip && (feedback.verdict === 'wrong_word' || feedback.observation));
  }

  function renderTake() {
    if (!sheetActive()) return;
    if (take && playingTake !== take) {
      setAttempt(take.blob);
      recording.src = attemptURL;
      playingTake = take;
    }
    const result = take?.result;
    const pending = Boolean(take && analyzing === take);
    const verdictLabel = result?.feedback && verdictLabels[result.feedback.verdict];
    const feedback = verdictLabel && !capturing && !pending && !captureError ? result.feedback : undefined;
    let statusText = tr('Запишите слово, чтобы получить подсказку.');
    if (capturing) statusText = active?.state === 'recording'
      ? tr('Произнесите слово и остановите запись.') : tr('Обрабатываем запись…');
    else if (captureError) statusText = captureError;
    else if (pending) statusText = tr('Анализируем произношение…');
    else if (result?.status === 'no_speech') statusText = tr('Речь не обнаружена. Произнесите слово ещё раз.');
    else if (feedback?.verdict === 'wrong_word') statusText = tr('Произнесите слово с карточки и запишите его ещё раз.');
    else if (feedback) statusText = feedback.observation || tr('Эта оценка сохранена без пояснения.');
    else if (take) statusText = take.error || tr('Запись сохранена. Можно запустить оценку.');
    assessment.textContent = statusText;
    assessment.hidden = !statusText;
    verdict.hidden = !feedback;
    verdict.textContent = feedback ? verdictLabel : '';
    verdict.dataset.verdict = feedback?.verdict || '';
    const notes = feedback?.issues || [];
    issues.hidden = !notes.length;
    issues.replaceChildren(...notes.map(note => {
      const item = document.createElement('li');
      item.textContent = note;
      return item;
    }));
    tipText.textContent = feedback?.tip || '';
    tip.hidden = !feedback?.tip;
    const previousAssessmentError = feedback ? take.error : '';
    assessmentError.textContent = previousAssessmentError || '';
    assessmentError.hidden = !previousAssessmentError;
    retryLabel.textContent = verdictLabel && !take.error ? tr('Оценить заново') : tr('Повторить оценку');
    retry.hidden = !take || capturing || pending || result?.status === 'no_speech';
    mic.classList.toggle('primary', !take || active?.state === 'recording');
    mic.setAttribute('aria-pressed', String(active?.state === 'recording'));
    micLabel.textContent = active?.state === 'recording' ? tr('Остановить') : take ? tr('Записать ещё') : tr('Записать');
    drawTracks();
  }

  function updateReference() {
    if (!sheetActive()) return;
    if (waveform) {
      referenceStatus.textContent = '';
    } else if (ready && !referenceRequest) {
      referenceStatus.textContent = tr('Загружаем звуковую волну…');
      referenceRequest = readReferenceWave(player.src);
      void referenceRequest.then(result => {
        waveform = result;
        updateReference();
      }, () => {
        referenceRequest = undefined;
        if (sheetActive()) referenceStatus.textContent = tr('Не удалось прочитать эталон.');
      });
    } else if (!ready) {
      referenceStatus.textContent = lastStatus?.status === 'error'
        ? serverMessage(lastStatus.message) || tr('Эталон недоступен.')
        : tr('Готовим эталон…');
    }
    renderTake();
  }

  function showAudioState(state) {
    lastStatus = state;
    ready = state.status === 'ready';
    replayReference.disabled = !ready;
    const queued = state.status === 'queued';
    const failed = state.status === 'error';
    label.textContent = ready ? tr('Прослушать') : queued ? tr('Озвучивается…') : failed ? tr('Повторить запрос') : tr('Озвучить');
    audioStatus.hidden = !queued && !failed;
    audioStatus.textContent = queued ? tr('Готовим озвучку. Можно продолжать повторение.') : serverMessage(state.message) || '';
    if (ready && !player.getAttribute('src')) player.src = '/api' + url;
    updateReference();
    if (state.status === 'missing' && sheetActive()) void requestAudio().catch(() => {});
  }

  async function watchAudio(current) {
    if (watching) return;
    watching = true;
    try {
      let result = current || await api(url + '/status');
      while (root.isConnected) {
        showAudioState(result);
        if (result.status !== 'queued') break;
        await new Promise(resolve => setTimeout(resolve, 1200));
        if (!root.isConnected) break;
        result = await api(url + '/status');
      }
    } catch (error) {
      if (root.isConnected) showAudioState({status: 'error', message: error.message});
    } finally {
      watching = false;
    }
  }

  function requestAudio() {
    requestingAudio ||= (async () => {
      try {
        const result = await api(url, 'POST');
        if (root.isConnected) {
          showAudioState(result);
          void watchAudio(result);
        }
      } catch (error) {
        if (root.isConnected) showAudioState({status: 'error', message: error.message});
        throw error;
      } finally {
        requestingAudio = undefined;
      }
    })();
    return requestingAudio;
  }
  void watchAudio();

  async function playReference() {
    if (!ready) {
      await requestAudio();
      return;
    }
    if (!player.paused) { player.pause(); return; }
    recording.pause();
    player.currentTime = 0;
    await player.play();
  }
  action(button, playReference);
  action(replayReference, playReference);
  action(replayAttempt, () => {
    if (!recording.paused) { recording.pause(); return; }
    player.pause();
    recording.currentTime = 0;
    return recording.play();
  });

  toggle.addEventListener('click', () => {
    if (sheetActive()) return;
    const turn = ++opening;
    sheet.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
    mic.focus({preventScroll: true});
    toolbar.hidden = true;
    dismissSpeech = closeSheet;
    updateReference();
    scrollToSpeech();
    if (lastStatus?.status === 'missing') void requestAudio().catch(() => {});
    void loadSpeechTake(cacheKey).then(saved => {
      if (!sheetActive() || turn !== opening || capturing || take) return;
      take = saved;
      if (saved?.result?.status === 'assessed' && !hasAssessmentDetails(saved.result.feedback) && !saved.error) {
        void analyze(saved);
      } else {
        renderTake();
      }
    });
  });
  close.addEventListener('click', () => closeSheet(true));

  function closeSheet(restoreFocus = false) {
    dismissSpeech = undefined;
    opening += 1;
    toolbar.hidden = false;
    toggle.setAttribute('aria-expanded', 'false');
    sheet.hidden = true;
    if (active?.state === 'recording') active.stop();
    player.pause();
    recording.pause();
    warning.hidden = true;
    if (restoreFocus && root.isConnected) toggle.focus({preventScroll: true});
  }

  function syncPlayback(audio, control, name) {
    const playing = !audio.paused && !audio.ended;
    const text = playing ? tr('Остановить звук') : name;
    control.innerHTML = icon(playing ? 'square' : 'volume-2');
    control.setAttribute('aria-label', text);
    control.title = text;
  }
  player.onplay = player.onpause = player.onended = () => {
    label.textContent = player.paused || player.ended ? tr('Прослушать') : tr('Остановить звук');
    syncPlayback(player, replayReference, tr('Прослушать эталон'));
  };
  recording.onplay = recording.onpause = recording.onended = () => {
    syncPlayback(recording, replayAttempt, tr('Прослушать свою запись'));
  };

  function isCurrent(recorded) {
    return take === recorded && speechTakes.get(cacheKey) === recorded;
  }

  async function analyze(recorded) {
    if (!recorded || analyzing === recorded) return;
    analyzing = recorded;
    const turn = opening;
    captureError = '';
    recorded.error = '';
    renderTake();
    try {
      const data = new FormData();
      data.append('attempt', recorded.blob, 'attempt.wav');
      const result = await api(`/cards/${card.id}/pronunciation/assessment`, 'POST', data);
      if (!isCurrent(recorded)) return;
      if (result.status !== 'no_speech' && (!verdictLabels[result.feedback?.verdict] || !hasAssessmentDetails(result.feedback))) {
        throw new Error(tr('Сервис вернул неполную оценку произношения. Повторите оценку.'));
      }
      recorded.result = result;
    } catch (error) {
      if (isCurrent(recorded)) recorded.error = error.message || tr('Не удалось получить оценку произношения.');
    } finally {
      if (analyzing === recorded) analyzing = undefined;
      if (isCurrent(recorded)) {
        rememberSpeechTake(cacheKey, recorded);
        renderTake();
        const box = sheet.getBoundingClientRect();
        if (opening === turn && box.top < innerHeight && box.bottom > 0) scrollToSpeech();
      }
    }
  }

  action(retry, () => analyze(take));
  mic.addEventListener('click', async () => {
    if (active?.state === 'recording') {
      active.stop();
      return;
    }
    warning.hidden = true;
    if (!navigator.mediaDevices || !window.MediaRecorder) {
      warning.textContent = tr('В этом браузере запись недоступна.');
      warning.hidden = false;
      return;
    }
    player.pause();
    recording.pause();
    const turn = opening;
    mic.disabled = true;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({audio: {echoCancellation: true}});
      if (turn !== opening || !sheetActive()) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      const media = new MediaRecorder(stream);
      const chunks = [];
      media.ondataavailable = event => chunks.push(event.data);
      media.onstop = async () => {
        clearTimeout(timer);
        stream.getTracks().forEach(track => track.stop());
        if (recorder === media) recorder = undefined;
        active = undefined;
        mic.disabled = true;
        renderTake();
        let latest;
        try {
          const decoded = await decodeAudio(await new Blob(chunks).arrayBuffer());
          if (decoded.duration < .15) throw new Error(tr('Запись слишком короткая. Попробуйте ещё раз.'));
          const updated = {...waveformFromAudio(decoded), blob: encodeWav(decoded.getChannelData(0), decoded.sampleRate)};
          latest = take = updated;
          rememberSpeechTake(cacheKey, updated);
        } catch (error) {
          captureError = error.message || tr('Не удалось прочитать запись.');
        } finally {
          capturing = false;
          mic.disabled = false;
          renderTake();
        }
        if (latest && turn === opening && sheetActive()) void analyze(latest);
      };
      media.start();
      recorder = active = media;
      capturing = true;
      captureError = '';
      const timer = setTimeout(() => { if (media.state === 'recording') media.stop(); }, 9500);
      renderTake();
    } catch (error) {
      stream?.getTracks().forEach(track => track.stop());
      if (turn === opening && sheetActive()) {
        warning.textContent = tr('Не удалось начать запись. Проверьте доступ к микрофону.');
        warning.hidden = false;
      }
    } finally {
      mic.disabled = false;
    }
  });
}



function navigate(destination) {
  if (destination === 'review') {
    deckId = undefined;
    reviewSession = undefined;
  }
  page = destination;
  editing = previewId = libraryDialog = undefined;
  libraryQuery = '';
  return render();
}
document.querySelectorAll('nav button').forEach(button => action(button, () => navigate(button.dataset.page)));
document.addEventListener('DOMContentLoaded', () => {
  void api('/stats/visit', 'POST').catch(() => {});
  refresh().catch(error => message(error.message));
});
