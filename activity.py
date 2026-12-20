from collections import Counter
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from fsrs import State

STUDY_ZONE = ZoneInfo('Europe/Moscow')
DAY = timedelta(days=1)


def study_day(timestamp):
    return timestamp.astimezone(STUDY_ZONE).date()


def practice_counts(connection):
    timestamps = connection.execute(
        'SELECT rated_at FROM reviews UNION ALL SELECT created_at FROM exercises')
    return Counter(study_day(datetime.fromisoformat(row[0])) for row in timestamps)


def streak_state(today, active, protected):
    covered = active | protected
    yesterday = today - DAY
    credits = max(0, 1 + len(active) // 7 - len(protected))
    cursor = today if today in covered else yesterday
    current = 0
    while cursor in covered:
        current += 1
        cursor -= DAY
    recoverable = yesterday if credits and yesterday not in covered and yesterday - DAY in active else None
    return {'days': current, 'credits': credits,
            'recoverable': recoverable.isoformat() if recoverable else None}


def protected_days(connection):
    return {date.fromisoformat(row[0]) for row in connection.execute('SELECT day FROM streak_protection')}


def activity_stats(connection, today):
    practice = practice_counts(connection)
    active = {day for day in practice if day <= today}
    protected = {day for day in protected_days(connection) if day <= today}
    visits = {row[0] for row in connection.execute(
        'SELECT day FROM visits WHERE day BETWEEN ? AND ?', ((today - 13 * DAY).isoformat(), today.isoformat()))}
    recent = []
    for offset in range(13, -1, -1):
        day = today - offset * DAY
        recent.append({'date': day.isoformat(), 'actions': practice[day],
                       'visited': day.isoformat() in visits, 'protected': day in protected})
    stages = {'new': 0, 'learning': 0, 'review': 0, 'relearning': 0}
    groups = connection.execute("""
        SELECT json_extract(memory, '$.state'), json_extract(memory, '$.last_review') IS NULL, COUNT(*)
        FROM cards GROUP BY 1, 2
    """)
    keys = {State.Learning: 'learning', State.Review: 'review', State.Relearning: 'relearning'}
    for stage, is_new, count in groups:
        if stage in keys:
            stages['new' if is_new and stage == State.Learning else keys[stage]] += count
    return {'activity': recent, 'streak': streak_state(today, active, protected), 'stages': stages}
