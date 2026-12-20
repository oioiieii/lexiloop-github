# Lexiloop

Учебный веб-проект для изучения слов с помощью карточек. В приложении есть интервальные повторения, озвучка и голосовая практика. Сервер написан на Python и Flask.

## Запуск

Понадобится Python 3.12. В PowerShell из папки проекта выполни:

```powershell
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe app.py
```

Открой [Lexiloop](http://127.0.0.1:5000/). Добавлять карточки и повторять слова можно сразу. Для озвучки и голосового чата добавь свой ключ Gemini в «Настройки» → «Ключи API».
