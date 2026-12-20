import hashlib
import json
import os
import socket
import sqlite3
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from threading import Lock, Thread
from time import sleep

from flask import Flask, abort, g, request, send_file
from flask_sock import Sock
from fsrs import Card, Rating, Scheduler
from simple_websocket import ConnectionClosed
from werkzeug.exceptions import HTTPException
from werkzeug.serving import ThreadedWSGIServer

from acoustics import decode, has_speech, speech_frames
from activity import activity_stats, practice_counts, protected_days, streak_state, study_day
from batch_tts import AmbiguousAudioBatch, BATCH_SIZE, synthesize_batch
from gemini import CARD_BATCH_SIZE, LIMITS, GeminiError, GeminiGenerator, GeminiUnavailable, word_entries
from key_pool import QuotaExceeded, on_quota_use_next
from live_tutor import TONES, analyze_chat, run_tutor, send
from pronunciation_feedback import PronunciationServiceError, pronunciation_assessment
from services import LANGUAGES, LEVELS, LocalGenerator, LocalTutor, normalize

ROOT = Path(__file__).parent
FIELDS = tuple(key for key in LIMITS if key not in ('term', 'translation'))
SCHEDULER = Scheduler(enable_fuzzing=False)


def now():
    return datetime.now(timezone.utc)


def create_app(instance=None):
    app = Flask(__name__, instance_path=str(Path(instance or ROOT / 'instance').resolve()))
    app.config['SOCK_SERVER_OPTIONS'] = {'max_message_size': 6400, 'ping_interval': 25}
    sock = Sock(app)
    app.config['MAX_CONTENT_LENGTH'] = 5 * 1024 * 1024
    directory = Path(app.instance_path)
    directory.mkdir(parents=True, exist_ok=True)
    audio = directory / 'audio-gemini'
    audio.mkdir(exist_ok=True)
    key_path = directory / 'gemini.key'

    def gemini_keys():
        keys = [row['secret'] for row in db().execute('SELECT secret FROM gemini_keys ORDER BY id')]
        environment = os.getenv('GEMINI_API_KEY', '').strip()
        if environment and environment not in keys:
            keys.append(environment)
        return keys

    tutor = LocalTutor()
    audio_lock = Lock()
    audio_jobs = {}
    audio_errors = {}
    active_audio = None
    audio_worker = None

    def db():
        if 'db' not in g:
            g.db = sqlite3.connect(directory / 'study.sqlite3')
            g.db.row_factory = sqlite3.Row
            g.db.execute('PRAGMA foreign_keys = ON')
        return g.db

    @app.teardown_appcontext
    def close(_error):
        connection = g.pop('db', None)
        if connection is not None:
            connection.close()

    with app.app_context():
        db().executescript((ROOT / 'schema.sql').read_text(encoding='utf-8'))
        if key_path.is_file():
            with db():
                imported = db().execute("INSERT OR IGNORE INTO app_settings VALUES('gemini_key_imported','1')")
                if imported.rowcount:
                    legacy = key_path.read_text(encoding='utf-8-sig').strip()
                    if legacy:
                        db().execute('INSERT OR IGNORE INTO gemini_keys(label,secret) VALUES(?,?)',
                                     ('Импортированный ключ', legacy))

    @app.errorhandler(ValueError)
    def invalid(error):
        return {'error': str(error)}, 400

    @app.errorhandler(GeminiError)
    def provider_error(error):
        return {'error': str(error)}, 502

    @app.errorhandler(PronunciationServiceError)
    def pronunciation_error(error):
        return {'error': str(error)}, error.status

    @app.errorhandler(QuotaExceeded)
    def quota_error(error):
        return {'error': str(error)}, 429

    @app.errorhandler(HTTPException)
    def http_error(error):
        return {'error': error.description}, error.code

    @app.errorhandler(sqlite3.IntegrityError)
    def duplicate(_error):
        return {'error': 'Такая карточка уже есть в колоде.'}, 409

    def body():
        data = request.get_json()
        if not isinstance(data, dict):
            raise ValueError('Ожидается объект JSON.')
        return data

    def field(data, key, limit, required=False):
        value = data.get(key, '')
        if not isinstance(value, str) or len(value) > limit or (required and not value.strip()):
            raise ValueError(f'Некорректное поле: {key}. Допустимо до {limit} символов.')
        return value.strip()

    def active_profile():
        if 'study_profile' not in g:
            profile = dict(db().execute('SELECT * FROM profile WHERE id=1').fetchone())
            expected = request.headers.get('X-Lexiloop-Profile') or request.args.get('profile')
            if expected and expected != f"{profile['target']}:{profile['translation']}":
                abort(409, 'Языковой профиль изменился. Обновите страницу.')
            g.study_profile = profile
        return g.study_profile

    def study_pair():
        profile = active_profile()
        return profile['target'], profile['translation']

    def item(table, identity):
        if table == 'decks':
            query = 'SELECT * FROM decks WHERE id=? AND target=? AND translation=?'
        else:
            query = '''SELECT cards.* FROM cards JOIN decks ON decks.id=cards.deck_id
                       WHERE cards.id=? AND decks.target=? AND decks.translation=?'''
        row = db().execute(query, (identity, *study_pair())).fetchone()
        if row is None:
            abort(404, 'Запись не найдена.')
        return dict(row)

    def card_data(row):
        data = dict(row)
        memory = json.loads(data.pop('memory'))
        details = dict.fromkeys(FIELDS, '') | json.loads(data.pop('details'))
        return {**data, **details, 'due': memory['due'],
                'stability': memory['stability'], 'difficulty': memory['difficulty']}

    @app.get('/')
    def index():
        return app.send_static_file('index.html')

    @app.get('/api/state')
    def state():
        return {
            'ai_available': bool(gemini_keys()),
            'profile': active_profile(),
            'profiles': [dict(row) for row in db().execute('SELECT * FROM language_profiles')],
            'decks': [dict(row) for row in db().execute(
                'SELECT * FROM decks WHERE target=? AND translation=? ORDER BY id', study_pair())],
            'cards': [card_data(row) for row in db().execute('''
                SELECT cards.* FROM cards JOIN decks ON decks.id=cards.deck_id
                WHERE decks.target=? AND decks.translation=? ORDER BY cards.id''', study_pair())],
            'now': now().isoformat(),
        }

    @app.put('/api/profile')
    def profile():
        data = body()
        target, translation = (field(data, key, 2, True) for key in ('target', 'translation'))
        level = field(data, 'level', 2, True) if 'level' in data else None
        if target not in LANGUAGES or translation not in LANGUAGES or target == translation or (
            level is not None and level not in LEVELS
        ):
            raise ValueError('Выберите два разных языка и уровень CEFR.')
        with db():
            db().execute('BEGIN IMMEDIATE')
            if level is None:
                saved = db().execute('SELECT level FROM language_profiles WHERE target=? AND translation=?',
                                     (target, translation)).fetchone()
                level = saved['level'] if saved else 'A2'
            db().execute('''INSERT INTO language_profiles(target,translation,level) VALUES(?,?,?)
                            ON CONFLICT(target,translation) DO UPDATE SET level=excluded.level''',
                         (target, translation, level))
            db().execute('UPDATE profile SET target=?, translation=?, level=? WHERE id=1', (target, translation, level))
        return {'ok': True}

    @app.route('/api/settings/keys', methods=['GET', 'POST'])
    def settings_keys():
        if request.method == 'GET':
            return {'keys': [
                {'id': row['id'], 'label': row['label'], 'hint': '••••' + row['secret'][-4:],
                 'imported': row['label'] in ('Импортированный ключ', 'Импорт из gemini.key')}
                for row in db().execute('SELECT * FROM gemini_keys ORDER BY id')
            ], 'environment': bool(os.getenv('GEMINI_API_KEY', '').strip())}
        data = body()
        label = field(data, 'label', 80, True)
        secret = field(data, 'key', 512, True)
        if len(secret) < 16 or any(not 33 <= ord(char) <= 126 for char in secret):
            raise ValueError('Введите ключ API целиком.')
        with db():
            added = db().execute('INSERT OR IGNORE INTO gemini_keys(label,secret) VALUES(?,?)', (label, secret))
        if not added.rowcount:
            abort(409, 'Такой ключ уже добавлен.')
        return {'ok': True}, 201

    @app.delete('/api/settings/keys/<int:identity>')
    def delete_key(identity):
        with db():
            db().execute('DELETE FROM gemini_keys WHERE id=?', (identity,))
        return {'ok': True}

    @app.post('/api/decks')
    def add_deck():
        name = field(body(), 'name', 80, True)
        profile = active_profile()
        with db():
            cursor = db().execute('INSERT INTO decks(name,target,translation) VALUES(?,?,?)',
                                  (name, profile['target'], profile['translation']))
        return {'id': cursor.lastrowid}, 201

    @app.route('/api/decks/<int:identity>', methods=['PUT', 'DELETE'])
    def edit_deck(identity):
        item('decks', identity)
        with db():
            if request.method == 'DELETE':
                db().execute('DELETE FROM decks WHERE id=?', (identity,))
            else:
                db().execute('UPDATE decks SET name=? WHERE id=?', (field(body(), 'name', 80, True), identity))
        return {'ok': True}

    def card_fields(data):
        term = field(data, 'term', 200, True)
        translation = field(data, 'translation', 500, True)
        details = {key: field(data, key, 2000) for key in FIELDS}
        return term, normalize(term), translation, json.dumps(details, ensure_ascii=False)

    @app.post('/api/decks/<int:identity>/cards')
    def add_card(identity):
        item('decks', identity)
        values = card_fields(body())
        with db():
            cursor = db().execute('INSERT INTO cards(deck_id,term,term_key,translation,details,memory) VALUES(?,?,?,?,?,?)',
                                  (identity, *values, Card().to_json()))
        if gemini_keys():
            enqueue_audio(identity, (cursor.lastrowid,))
        return {'id': cursor.lastrowid}, 201

    @app.route('/api/cards/<int:identity>', methods=['PUT', 'DELETE'])
    def edit_card(identity):
        card = item('cards', identity)
        with db():
            if request.method == 'DELETE':
                db().execute('DELETE FROM cards WHERE id=?', (identity,))
            else:
                values = card_fields(body())
                db().execute('UPDATE cards SET term=?,term_key=?,translation=?,details=? WHERE id=?', (*values, identity))
        if request.method == 'PUT' and values[0] != card['term'] and gemini_keys():
            enqueue_audio(card['deck_id'], (identity,))
        return {'ok': True}

    @app.post('/api/cards/<int:identity>/enrich')
    def enrich_card(identity):
        card = item('cards', identity)
        deck = item('decks', card['deck_id'])
        keys = gemini_keys()
        if not keys:
            abort(409, 'Для дополнения карточки добавьте ключ API в настройках.')
        original = json.loads(card['details'])
        context = {'translation': card['translation'], **original}
        suggestions = on_quota_use_next(keys, lambda key: GeminiGenerator(key).generate(
            'words', card['term'], deck['target'], deck['translation'],
            active_profile()['level'], set(), context))
        if not suggestions:
            return {'added': 0}
        candidate = suggestions[0]
        with db():
            db().execute('BEGIN IMMEDIATE')
            current = item('cards', identity)
            if current['term'] != card['term'] or current['translation'] != card['translation']:
                abort(409, 'Слово или перевод изменились. Запросите дополнение снова.')
            details = json.loads(current['details'])
            additions = {key: candidate[key] for key in FIELDS if not details.get(key) and candidate.get(key)}
            db().execute('UPDATE cards SET details=? WHERE id=?',
                         (json.dumps(details | additions, ensure_ascii=False), identity))
        return {'added': len(additions), 'fields': additions}

    @app.post('/api/decks/<int:identity>/generate')
    def generate(identity):
        deck = item('decks', identity)
        data = body()
        mode = field(data, 'mode', 10, True)
        if mode not in ('words', 'text', 'topic', 'level'):
            raise ValueError('Неизвестный режим генерации.')
        content = field(data, 'content', 30000, mode != 'level')
        count = data.get('count', 24) if mode != 'words' else None
        if count is not None:
            if type(count) is not int or count < 1:
                raise ValueError('Укажите целое количество карточек больше нуля.')
        elif mode != 'words':
            raise ValueError('Укажите количество карточек.')
        level = active_profile()['level']

        def known_terms():
            return {row[0] for row in db().execute(
                'SELECT term_key FROM cards JOIN decks ON decks.id=cards.deck_id WHERE decks.target=? AND decks.translation=?',
                (deck['target'], deck['translation']))}

        def persist(batch):
            with db():
                db().execute('BEGIN IMMEDIATE')
                item('decks', identity)
                known = known_terms()
                added = []
                for card in batch:
                    values = card_fields(card)
                    if values[1] in known:
                        continue
                    known.add(values[1])
                    cursor = db().execute(
                        'INSERT INTO cards(deck_id,term,term_key,translation,details,memory) VALUES(?,?,?,?,?,?)',
                        (identity, *values, Card().to_json()))
                    added.append(cursor.lastrowid)
                return added

        def request_batch(source, limit):
            known = known_terms()

            def generate_for_key(key):
                return GeminiGenerator(key).generate(
                    mode, source, deck['target'], deck['translation'], level, known, limit=limit)

            try:
                return on_quota_use_next(keys, generate_for_key)
            except GeminiUnavailable:
                sleep(1.5)
                return on_quota_use_next(keys, generate_for_key)

        keys = gemini_keys()
        if not keys:
            suggestions = LocalGenerator().generate(mode, content, deck['target'], deck['translation'], level, known_terms())
            return {'added': len(persist(suggestions[:count]))}

        new_ids, warning = [], ''
        try:
            if mode == 'words':
                known = known_terms()
                entries = [entry for entry in word_entries(content) if normalize(entry) not in known]
                if any(len(entry) > LIMITS['term'] for entry in entries):
                    raise ValueError(f'Отдельное слово или фраза может содержать до {LIMITS["term"]} символов.')
                for offset in range(0, len(entries), CARD_BATCH_SIZE):
                    source = '\n'.join(entries[offset:offset + CARD_BATCH_SIZE])
                    new_ids.extend(persist(request_batch(source, CARD_BATCH_SIZE)))
            else:
                while len(new_ids) < count:
                    limit = min(CARD_BATCH_SIZE, count - len(new_ids))
                    added = persist(request_batch(content, limit))
                    if not added:
                        break
                    new_ids.extend(added)
        except (QuotaExceeded, GeminiError) as error:
            if not new_ids:
                raise
            warning = str(error)
        finally:
            if new_ids:
                enqueue_audio(identity, new_ids)
        return {'added': len(new_ids), **({'warning': warning} if warning else {})}

    @app.post('/api/cards/<int:identity>/review')
    def review(identity):
        data = body()
        rating = data.get('rating')
        if type(rating) is not int or rating not in range(1, 5):
            raise ValueError('Оценка должна быть числом от 1 до 4.')
        with db():
            db().execute('BEGIN IMMEDIATE')
            card = item('cards', identity)
            memory = Card.from_json(card['memory'])
            timestamp = now()
            if data.get('due') != memory.due.isoformat() or memory.due > timestamp:
                abort(409, 'Карточка уже оценена или ещё не подошёл срок повторения.')
            memory, log = SCHEDULER.review_card(memory, Rating(rating), timestamp)
            db().execute('UPDATE cards SET memory=? WHERE id=?', (memory.to_json(), identity))
            db().execute('INSERT INTO reviews(card_id,term,rated_at,rating,log) VALUES(?,?,?,?,?)',
                         (identity, card['term'], timestamp.isoformat(), rating, log.to_json()))
        return {'due': memory.due.isoformat()}

    def save_exercise(kind, result):
        with db():
            cursor = db().execute('INSERT INTO exercises(kind,created_at,result) VALUES(?,?,?)',
                         (kind, now().isoformat(), json.dumps(result, ensure_ascii=False)))
        return cursor.lastrowid

    def cached_wav(term, language):
        key = hashlib.sha256(f'{language}|{term}'.encode()).hexdigest()
        return audio / f'{key}.wav'

    def reference_path(identity):
        card = item('cards', identity)
        language = item('decks', card['deck_id'])['target']
        return card, language, cached_wav(card['term'], language)

    def make_audio_batch(identity, requested):
        deck = db().execute('SELECT target FROM decks WHERE id=?', (identity,)).fetchone()
        if not deck:
            return ()
        keys = gemini_keys()
        if not keys:
            raise GeminiError('Добавьте ключ API в настройках.')
        language = deck['target']
        missing = {}
        for row in db().execute('SELECT id,term FROM cards WHERE deck_id=? ORDER BY id', (identity,)):
            path = cached_wav(row['term'], language)
            if not path.exists():
                missing[row['id']] = (row['term'], path)
        priority = [card_id for card_id in requested if card_id in missing]
        if not priority:
            return ()
        selected = list(dict.fromkeys([*priority, *missing]))[:BATCH_SIZE]
        batch = [missing[card_id] for card_id in selected]

        def synthesize(entries):
            return on_quota_use_next(keys, lambda key: synthesize_batch(key, language, [term for term, _ in entries]))

        # A long phrase can introduce an extra silence. Try a smaller batch once.
        try:
            clips = synthesize(batch)
        except AmbiguousAudioBatch:
            if len(batch) == 1:
                raise
            batch = batch[:max(1, len(batch) // 2)]
            clips = synthesize(batch)
        with tempfile.TemporaryDirectory(dir=audio) as temporary:
            for index, (clip, _) in enumerate(zip(clips, batch, strict=True)):
                decode(clip)
                (Path(temporary) / str(index)).write_bytes(clip)
            for index, (_, path) in enumerate(batch):
                (Path(temporary) / str(index)).replace(path)
        return tuple(card_id for card_id in priority if not missing[card_id][1].exists())

    def work_on_audio():
        nonlocal active_audio, audio_worker
        while True:
            sleep(.35)
            with audio_lock:
                if not audio_jobs:
                    audio_worker = None
                    return
                active_audio = identity = next(iter(audio_jobs))
                requested = audio_jobs.pop(identity)
            remaining, error = (), None
            try:
                with app.app_context():
                    remaining = make_audio_batch(identity, requested)
            except (GeminiError, QuotaExceeded, ValueError) as failure:
                error = str(failure)
            except Exception:
                app.logger.exception('Gemini audio job failed')
                error = 'Не удалось сохранить озвучку. Попробуйте позже.'
            finally:
                with audio_lock:
                    active_audio = None
                    if error:
                        audio_errors[identity] = error
                        audio_jobs.pop(identity, None)
                    elif remaining:
                        pending = audio_jobs.setdefault(identity, {})
                        pending.update(dict.fromkeys(remaining))

    def enqueue_audio(identity, cards, prioritize=False):
        nonlocal audio_worker
        with audio_lock:
            audio_errors.pop(identity, None)
            pending = audio_jobs.setdefault(identity, {})
            audio_jobs[identity] = dict.fromkeys([*cards, *pending] if prioritize else [*pending, *cards])
            if audio_worker is None:
                audio_worker = Thread(target=work_on_audio, daemon=True)
                audio_worker.start()

    @app.post('/api/decks/<int:identity>/audio/batch')
    def batch_audio(identity):
        item('decks', identity)
        if not gemini_keys():
            abort(409, 'Добавьте ключ API в настройках.')
        cards = [row[0] for row in db().execute('SELECT id FROM cards WHERE deck_id=? ORDER BY id', (identity,))]
        enqueue_audio(identity, cards)
        return {'status': 'queued'}, 202

    def upload(key):
        if key not in request.files:
            raise ValueError('Выберите WAV-файл или запишите звук.')
        return request.files[key].read()

    @app.route('/api/cards/<int:identity>/audio', methods=['GET', 'POST'])
    def reference(identity):
        card, _, path = reference_path(identity)
        if request.method == 'GET':
            if not path.exists():
                abort(404, 'У карточки пока нет WAV.')
            return send_file(path, mimetype='audio/wav', max_age=0)
        if path.exists():
            return {'status': 'ready'}
        if not gemini_keys():
            abort(409, 'Для озвучки добавьте ключ API в настройках.')
        enqueue_audio(card['deck_id'], (identity,), prioritize=True)
        return {'status': 'queued'}, 202

    @app.get('/api/cards/<int:identity>/audio/status')
    def audio_status(identity):
        card, _, path = reference_path(identity)
        if path.exists():
            return {'status': 'ready'}
        with audio_lock:
            if card['deck_id'] in audio_jobs or card['deck_id'] == active_audio:
                return {'status': 'queued'}
            error = audio_errors.get(card['deck_id'])
        return {'status': 'error', 'message': error} if error else {'status': 'missing'}

    @app.post('/api/cards/<int:identity>/pronunciation/assessment')
    @app.post('/api/cards/<int:identity>/compare/insights')
    def assess_pronunciation(identity):
        card = item('cards', identity)
        deck = item('decks', card['deck_id'])
        attempt = upload('attempt')
        if not has_speech(speech_frames(decode(attempt))):
            return {'status': 'no_speech'}
        keys = gemini_keys()
        if not keys:
            abort(409, 'Для оценки произношения добавьте ключ API в настройках.')
        result = pronunciation_assessment(keys, card['term'], deck['target'], deck['translation'], attempt)
        if result['status'] == 'assessed' and result['feedback']['verdict'] != 'unclear':
            fingerprint = hashlib.sha256(f'{identity}:'.encode() + attempt).hexdigest()
            with db():
                db().execute('''
                    INSERT INTO exercises(kind,created_at,result)
                    SELECT 'pronunciation', ?, ?
                    WHERE NOT EXISTS (
                        SELECT 1 FROM exercises
                        WHERE kind='pronunciation' AND json_extract(result,'$.fingerprint')=?
                    )
                ''', (now().isoformat(), json.dumps({'term': card['term'], 'fingerprint': fingerprint}, ensure_ascii=False),
                      fingerprint))
        return result

    def tutor_context(identity):
        deck = item('decks', identity)
        cards = [card_data(row) for row in db().execute('SELECT * FROM cards WHERE deck_id=?', (identity,))]
        terms = [card['term'] for card in sorted(cards, key=lambda card: -(card['difficulty'] or 0))[:3]]
        level = active_profile()['level']
        return deck, terms, level

    @app.get('/api/decks/<int:identity>/tutor')
    def tutor_start(identity):
        deck, terms, level = tutor_context(identity)
        return {'language': deck['target'], 'terms': terms, 'prompts': tutor.start(deck['target'], level, terms)}

    def chat_rows(where='', params=()):
        return db().execute('''SELECT id, created_at, result FROM exercises WHERE kind='live_dialog'
            AND json_extract(result,'$.target')=? AND json_extract(result,'$.translation')=?''' + where,
                            (*study_pair(), *params))

    def saved_chat(identity):
        row = chat_rows(' AND id=?', (identity,)).fetchone()
        if row is None:
            abort(404, 'Диалог не найден.')
        return {**json.loads(row['result']), 'id': identity, 'created_at': row['created_at']}

    def update_chat(identity, report, expected_transcript=None):
        with db():
            db().execute('BEGIN IMMEDIATE')
            current = saved_chat(identity)
            if expected_transcript is not None and current['transcript'] != expected_transcript:
                abort(409, 'Диалог изменился. Откройте его снова.')
            result = {**report, **{key: current[key] for key in ('created_deck',) if key in current}}
            db().execute('UPDATE exercises SET result=? WHERE id=?', (json.dumps(result, ensure_ascii=False), identity))

    @app.get('/api/tutor/chats')
    def tutor_chats():
        return {'chats': [{'id': row['id'], 'date': row['created_at'],
                           'title': (report.get('topic') or next((turn['text'] for turn in report['transcript']
                                                                if turn['speaker'] == 'learner'), ''))[:80]}
                          for row in chat_rows(' ORDER BY id DESC')
                          for report in [json.loads(row['result'])]]}

    @app.get('/api/tutor/chats/<int:identity>')
    def tutor_chat(identity):
        return saved_chat(identity)

    @app.post('/api/tutor/chats/<int:identity>/analyze')
    def retry_chat(identity):
        chat = saved_chat(identity)
        keys = gemini_keys()
        if not keys:
            abort(409, 'Добавьте ключ API в настройках.')
        if not any(turn['speaker'] == 'learner' for turn in chat['transcript']):
            abort(409, 'В расшифровке пока нет реплик ученика. Продолжите диалог.')
        report = analyze_chat(keys, chat)
        update_chat(identity, report, chat['transcript'])
        return saved_chat(identity)

    @sock.route('/api/decks/<int:identity>/tutor/live')
    @sock.route('/api/tutor/live', defaults={'identity': None})
    def tutor_live(socket, identity):
        if request.headers.get('Origin') not in {f'http://{request.host}', f'https://{request.host}'}:
            socket.close(reason=1008)
            return
        keys = gemini_keys()
        try:
            if identity is None:
                deck = active_profile()
                terms, level = [], deck['level']
            else:
                deck, terms, level = tutor_context(identity)
        except HTTPException as error:
            send(socket, {'type': 'error', 'text': error.description})
            return
        if not keys:
            send(socket, {'type': 'error', 'text': 'Для голосового диалога нужен ключ API.'})
            return
        preferences, chat_id, history = {}, None, []
        if request.args.get('setup') == '1':
            try:
                options = json.loads(socket.receive(timeout=8) or '{}')
                if not isinstance(options, dict):
                    raise ValueError('Некорректные настройки разговора.')
                topic = field(options, 'topic', 180)
                tone = field(options, 'tone', 20)
                if tone and tone not in TONES:
                    raise ValueError('Выберите тон из списка.')
                preferences = {'topic': topic, 'tone': tone}
                chat_id = options.get('chat')
                if chat_id is not None:
                    if type(chat_id) is not int or chat_id < 1:
                        raise ValueError('Некорректный диалог.')
                    chat = saved_chat(chat_id)
                    history = chat['transcript']
                    deck = chat
                    level = chat.get('level', level)
                    terms = chat.get('terms', [row['term'] for row in chat.get('vocabulary', [])])
                    preferences = {key: chat.get(key, '') for key in ('topic', 'tone')}
            except ConnectionClosed:
                return
            except (TypeError, ValueError):
                send(socket, {'type': 'error', 'text': 'Проверьте тему и тон разговора и попробуйте снова.'})
                return
            except HTTPException as error:
                send(socket, {'type': 'error', 'text': error.description})
                return

        def persist(report):
            nonlocal chat_id, history
            if chat_id is None:
                chat_id = save_exercise('live_dialog', report)
            else:
                update_chat(chat_id, report, history)
            history = report['transcript']
            return chat_id

        try:
            run_tutor(socket, keys, deck['target'], deck['translation'], level, terms,
                      persist, history=history, **preferences)
        except HTTPException as error:
            try:
                send(socket, {'type': 'error', 'text': error.description})
            except ConnectionClosed:
                pass

    @app.post('/api/exercises/<int:identity>/deck')
    def deck_from_dialog(identity):
        name = field(body(), 'name', 80, True)
        with db():
            db().execute('BEGIN IMMEDIATE')
            result = saved_chat(identity)
            if not result.get('cards'):
                abort(409, 'В этом отчёте нет предложенных карточек.')
            existing = result.get('created_deck')
            if existing and db().execute('SELECT 1 FROM decks WHERE id=?', (existing,)).fetchone():
                return {'id': existing}
            values = {row[1]: row for row in map(card_fields, result['cards'])}
            cursor = db().execute('INSERT INTO decks(name,target,translation) VALUES(?,?,?)',
                                  (name, result['target'], result['translation']))
            identity_deck = cursor.lastrowid
            card_ids = [
                db().execute('INSERT INTO cards(deck_id,term,term_key,translation,details,memory) VALUES(?,?,?,?,?,?)',
                             (identity_deck, *row, Card().to_json())).lastrowid for row in values.values()
            ]
            result['created_deck'] = identity_deck
            db().execute('UPDATE exercises SET result=? WHERE id=?',
                         (json.dumps(result, ensure_ascii=False), identity))
        if gemini_keys():
            enqueue_audio(identity_deck, card_ids)
        return {'id': identity_deck}, 201

    @app.post('/api/decks/<int:identity>/tutor')
    def tutor_finish(identity):
        deck = item('decks', identity)
        data = body()
        terms, answers = data.get('terms'), data.get('answers')
        if not isinstance(terms, list) or not isinstance(answers, list) or not 1 <= len(terms) == len(answers) <= 3:
            raise ValueError('Ответьте на вопросы репетитора.')
        available = {row[0] for row in db().execute('SELECT term FROM cards WHERE deck_id=?', (identity,))}
        terms = [field({'term': term}, 'term', 200, True) for term in terms]
        if len(set(terms)) != len(terms) or not set(terms) <= available:
            raise ValueError('Список целевых слов устарел.')
        answers = [field({'answer': answer}, 'answer', 2000, True) for answer in answers]
        result = tutor.report(terms, answers)
        save_exercise('dialog', {**result, 'target': deck['target'], 'translation': deck['translation']})
        return result

    @app.get('/api/stats')
    def stats():
        total, recalled = db().execute('SELECT COUNT(*), COALESCE(SUM(rating > 1),0) FROM reviews').fetchone()
        learned = db().execute("SELECT COUNT(*) FROM cards WHERE json_extract(memory,'$.state')=2").fetchone()[0]
        reviews = [dict(row) for row in db().execute(
            'SELECT term,rated_at,rating FROM reviews ORDER BY id DESC LIMIT 50')]
        exercises = [dict(row) for row in db().execute('SELECT * FROM exercises ORDER BY id DESC LIMIT 30')]
        for entry in exercises:
            result = json.loads(entry['result'])
            if entry['kind'] == 'live_dialog':
                result = {key: result.get(key) for key in ('target', 'translation')}
            else:
                result.pop('fingerprint', None)
            entry['result'] = result
        return {'total': total, 'recalled': recalled, 'learned': learned, 'reviews': reviews,
                'exercises': exercises, **activity_stats(db(), study_day(now()))}

    @app.post('/api/stats/visit')
    def register_visit():
        with db():
            db().execute('INSERT OR IGNORE INTO visits(day) VALUES(?)', (study_day(now()).isoformat(),))
        return {'ok': True}

    @app.post('/api/stats/streak/protect')
    def protect_streak():
        requested = field(body(), 'day', 10, True)
        today = study_day(now())
        with db():
            db().execute('BEGIN IMMEDIATE')
            protected = protected_days(db())
            if any(day.isoformat() == requested for day in protected):
                return {'day': requested}
            active = {day for day in practice_counts(db()) if day <= today}
            if streak_state(today, active, protected)['recoverable'] != requested:
                abort(409, 'Сейчас этот день нельзя защитить.')
            db().execute('INSERT INTO streak_protection(day) VALUES(?)', (requested,))
        return {'day': requested}, 201

    return app


class LocalServer(ThreadedWSGIServer):
    allow_reuse_address = not hasattr(socket, 'SO_EXCLUSIVEADDRUSE')

    def server_bind(self):
        if hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


if __name__ == '__main__':
    with LocalServer('127.0.0.1', 5000, create_app()) as server:
        server.log_startup()
        server.serve_forever()
