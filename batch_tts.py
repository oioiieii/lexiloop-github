import base64
import binascii
import io
import json
import wave
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

import numpy as np
from scipy.io import wavfile

from gemini import GeminiError
from key_pool import QuotaExceeded

MODEL = 'gemini-3.8-flash-tts'
BATCH_SIZE = 8
LANGUAGES = {'en': 'English', 'ru': 'Russian', 'es': 'Spanish', 'fr': 'French', 'de': 'German'}


class AmbiguousAudioBatch(GeminiError):
    pass


def synthesize_batch(key, language, terms):
    script = ' <long pause> '.join(' '.join(term.split()).replace('<', ' ').replace('>', ' ') for term in terms)
    payload = {
        'contents': [{'parts': [{'text': script, 'speech_metadata': {'style': (
            f'Clear standard {LANGUAGES[language]} pronunciation for vocabulary flashcards. '
            'Read each phrase once. Keep each marked pause at least one full second. No extra words.'
        )}}]}],
        'generationConfig': {
            'responseModalities': ['AUDIO'],
            'responseFormat': {'audio': {'mimeType': 'AUDIO_WAV', 'sampleRate': 24000}},
            'speechConfig': {'voiceConfig': {'voice': 'Kore'}},
        },
    }
    request = Request(
        f'https://generativelanguage.googleapis.com/v1beta/models/{MODEL}:generateContent',
        data=json.dumps(payload).encode(),
        headers={'Content-Type': 'application/json', 'x-goog-api-key': key},
    )
    try:
        with urlopen(request, timeout=90) as response:
            data = json.load(response)
    except HTTPError as error:
        if error.code == 429:
            raise QuotaExceeded from None
        detail = {
            403: 'Проверьте доступ ключа к синтезу речи.',
            404: 'Синтез речи недоступен для этого проекта.',
        }.get(error.code, 'Повторите позже.')
        raise GeminiError(f'Ошибка синтеза речи (HTTP {error.code}). {detail}') from None
    except (URLError, TimeoutError, ValueError):
        raise GeminiError('Не удалось получить озвучку.') from None
    try:
        candidate = data['candidates'][0]
        if candidate.get('finishReason') != 'STOP':
            raise ValueError
        parts = [part['inlineData'] for part in candidate['content']['parts'] if 'inlineData' in part]
        if len(parts) != 1:
            raise ValueError
        wav = base64.b64decode(parts[0]['data'], validate=True)
        with wave.open(io.BytesIO(wav)) as source:
            rate = source.getframerate()
            if rate != 24000 or source.getnchannels() != 1 or source.getsampwidth() != 2:
                raise ValueError
            frames = source.getnframes()
            samples = np.frombuffer(source.readframes(frames), dtype='<i2')
            if len(samples) != frames:
                raise ValueError
    except (KeyError, IndexError, TypeError, ValueError, EOFError, binascii.Error, wave.Error):
        raise GeminiError('Сервис озвучки вернул аудио в другом формате.') from None
    return split_wav(rate, samples, len(terms))


def split_wav(rate, samples, count):
    frame = rate // 100
    windows = samples[:len(samples) // frame * frame].reshape(-1, frame).astype(float)
    rms = np.sqrt(np.mean(windows ** 2, axis=1))
    active = np.flatnonzero(rms > max(18, rms.max(initial=0) * .012))
    gaps = np.diff(active)
    breaks = np.flatnonzero((gaps >= 38) & (count > 1))
    if not len(active) or len(breaks) != count - 1:
        raise AmbiguousAudioBatch('Не удалось разделить озвучку на отдельные карточки.')
    clips = []
    for group in np.split(active, breaks + 1):
        start = max(0, (group[0] - 8) * frame)
        end = min(len(samples), (group[-1] + 9) * frame)
        if not .15 * rate <= end - start <= 10 * rate:
            raise GeminiError('Один из фрагментов слишком короткий или длинный. Попробуйте меньший пакет.')
        output = io.BytesIO()
        wavfile.write(output, rate, samples[start:end])
        clips.append(output.getvalue())
    return clips
