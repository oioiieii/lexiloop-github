from urllib.error import HTTPError

from websockets.exceptions import ConnectionClosed, InvalidStatus


class QuotaExceeded(Exception):
    pass


def on_quota_use_next(keys, operation):
    for key in keys:
        try:
            return operation(key)
        except QuotaExceeded:
            continue
        except HTTPError as error:
            if error.code != 429:
                raise
        except InvalidStatus as error:
            if error.response.status_code != 429:
                raise
        except ConnectionClosed as error:
            close = error.rcvd
            if not close or not any(marker in close.reason.lower()
                                    for marker in ('quota', 'resource_exhausted', 'rate limit')):
                raise
    raise QuotaExceeded('Достигнут лимит запросов для всех настроенных ключей. Повторите позже.')
