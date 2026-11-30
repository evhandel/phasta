"""Публичный контакт поддержки, который показывают «Сообщить о проблеме» и настройки.

Единственное место настройки для приложения. Задан публичный e-mail поддержки;
страница поддержки пока не выбрана. Если оба поля пусты (или значение не прошло
проверку), интерфейс показывает нейтральный текст без адреса, а отчёт пишет
«not configured». Сюда — только публичные значения (адрес для пользователей
или страница поддержки по HTTPS), никаких токенов и приватных адресов.
Облачный сервис хранит свой адрес отдельно (`SUPPORT_EMAIL`, `/v1/policy`).
"""
import re
from urllib.parse import urlsplit

SUPPORT_EMAIL = 'evhandel@gmail.com'
SUPPORT_URL = ''


def support_contact(email=None, url=None):
    """{'email': str, 'url': str}; некорректное значение считается ненастроенным."""
    email = SUPPORT_EMAIL if email is None else email
    url = SUPPORT_URL if url is None else url
    if not (isinstance(email, str) and re.fullmatch(r'[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+', email)):
        email = ''
    parts = urlsplit(url) if isinstance(url, str) else None
    if not (parts and parts.scheme == 'https' and parts.hostname and not parts.username
            and not parts.password and not parts.query):
        url = ''
    return {'email': email, 'url': url}
