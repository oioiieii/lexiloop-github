import re
import unicodedata


def normalize(text):
    return ' '.join(unicodedata.normalize('NFKC', text).casefold().split())


# topic, CEFR difficulty, English, Russian, Spanish, French, German
VOCABULARY = [
    ('travel', 'A1', 'ticket', 'билет', 'billete', 'billet', 'Fahrkarte'),
    ('travel', 'A1', 'station', 'станция', 'estación', 'gare', 'Bahnhof'),
    ('travel', 'A2', 'departure', 'отправление', 'salida', 'départ', 'Abfahrt'),
    ('travel', 'B1', 'delay', 'задержка', 'retraso', 'retard', 'Verspätung'),
    ('food', 'A1', 'water', 'вода', 'agua', 'eau', 'Wasser'),
    ('food', 'A1', 'bread', 'хлеб', 'pan', 'pain', 'Brot'),
    ('food', 'A2', 'menu', 'меню', 'menú', 'menu', 'Speisekarte'),
    ('food', 'B1', 'ingredient', 'ингредиент', 'ingrediente', 'ingrédient', 'Zutat'),
    ('work', 'A2', 'meeting', 'встреча', 'reunión', 'réunion', 'Besprechung'),
    ('work', 'B2', 'deadline', 'крайний срок', 'fecha límite', 'échéance', 'Frist'),
    ('work', 'C1', 'accountability', 'подотчётность', 'rendición de cuentas', 'responsabilité', 'Rechenschaftspflicht'),
    ('work', 'C2', 'intransigence', 'непримиримость', 'intransigencia', 'intransigeance', 'Unnachgiebigkeit'),
]
LANGUAGES = ('en', 'ru', 'es', 'fr', 'de')
LEVELS = ('A1', 'A2', 'B1', 'B2', 'C1', 'C2')
TOPICS = {
    'поездки': 'travel', 'viajes': 'travel', 'voyages': 'travel', 'reisen': 'travel',
    'еда': 'food', 'comida': 'food', 'alimentation': 'food', 'essen': 'food',
    'работа': 'work', 'trabajo': 'work', 'travail': 'work', 'arbeit': 'work',
}
NOUN = {'en': 'noun', 'ru': 'существительное', 'es': 'sustantivo', 'fr': 'nom', 'de': 'Substantiv'}


class LocalGenerator:
    def generate(self, mode, content, target, translation, level, known):
        source = LANGUAGES.index(target) + 2
        destination = LANGUAGES.index(translation) + 2
        catalog = {normalize(row[source]): row for row in VOCABULARY}
        query = normalize(content)
        if mode == 'words':
            keys = [normalize(word) for word in re.split(r'[,;\n]+', content) if word.strip()]
        elif mode == 'text':
            keys = [key for key in catalog if re.search(r'(?<!\w)' + re.escape(key) + r'(?!\w)', query)]
            keys.sort(key=lambda key: LEVELS.index(catalog[key][1]), reverse=True)
        elif mode == 'topic':
            topic = TOPICS.get(query, query)
            keys = [key for key, row in catalog.items() if row[0] == topic]
        else:
            keys = [key for key, row in catalog.items() if row[1] == level]
        return [
            {'term': catalog[key][source], 'translation': catalog[key][destination], 'pos': NOUN[translation]}
            for key in dict.fromkeys(keys) if key in catalog and key not in known
        ]


class LocalTutor:
    def start(self, target, level, terms):
        prompts = {
            'en': ('Say a sentence using', 'Describe a situation using'),
            'ru': ('Составьте предложение со словом', 'Опишите ситуацию со словом'),
            'es': ('Di una frase con', 'Describe una situación con'),
            'fr': ('Fais une phrase avec', 'Décris une situation avec'),
            'de': ('Bilde einen Satz mit', 'Beschreibe eine Situation mit'),
        }
        prompt = prompts[target][level not in LEVELS[:2]]
        return [f'{prompt} «{term}».' for term in terms]

    def report(self, terms, answers):
        paired = zip(terms, answers)
        used, missed = [], []
        for term, answer in paired:
            found = re.search(r'(?<!\w)' + re.escape(normalize(term)) + r'(?!\w)', normalize(answer))
            (used if found else missed).append(term)
        return {
            'used': used, 'missed': missed,
            'feedback': 'Повторите слова без точного совпадения.' if missed else 'Попробуйте употребить слова в другой ситуации.',
        }


