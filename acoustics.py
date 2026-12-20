import io
import math

import numpy as np
import webrtcvad
from scipy.io import wavfile
from scipy.signal import resample_poly

RATE = 16000
FRAME = RATE // 50


def decode(data):
    try:
        rate, samples = wavfile.read(io.BytesIO(data))
    except (ValueError, EOFError, OSError) as error:
        raise ValueError('Ожидается корректный WAV.') from error
    if not 8000 <= rate <= 96000 or not 0.15 <= len(samples) / rate <= 10:
        raise ValueError('Длительность WAV должна быть от 0,15 до 10 секунд.')
    if samples.ndim == 2 and samples.shape[1] > 2:
        raise ValueError('Поддерживается моно или стерео.')
    signal = samples.astype(float)
    if samples.dtype.kind in 'ui':
        midpoint = 2 ** (samples.dtype.itemsize * 8 - 1)
        if samples.dtype.kind == 'u':
            signal -= midpoint
        signal /= midpoint
    if signal.ndim == 2:
        signal = signal.mean(axis=1)
    if not np.isfinite(signal).all():
        raise ValueError('Запись содержит некорректные отсчёты.')
    common = math.gcd(rate, RATE)
    return resample_poly(signal, RATE // common, rate // common)


def speech_frames(signal):
    """Keep voiced frames with enough energy for speech detection."""
    frames = signal[:len(signal) // FRAME * FRAME].reshape(-1, FRAME)
    if not len(frames):
        return np.zeros(0, dtype=bool)
    energy = frames.std(axis=1)
    floor = max(.0025, min(.015, np.quantile(energy, .2) * 2.8))
    pcm = (np.clip(frames, -1, 1) * 32767).astype('<i2')
    vad = webrtcvad.Vad(2)
    voiced = np.array([vad.is_speech(frame.tobytes(), RATE) for frame in pcm])
    return voiced & (energy >= floor)


def has_speech(mask):
    # Require sustained activity, not just a click or an isolated VAD hit.
    return len(mask) >= 8 and bool(np.any(np.convolve(mask.astype(int), np.ones(8, int), mode='valid') >= 7))

