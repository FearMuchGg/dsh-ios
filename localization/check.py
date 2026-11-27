"""Проверка полноты и качества переводов интерфейса.

Запуск: python localization/check.py
Скрипт сверяет каждый файл перевода с исходным снимком строк и печатает
таблицу: сколько ключей, сколько иероглифов осталось, где потеряны
подстановки, какие строки остались равны английскому оригиналу.
"""

import json
import os
import re

SRC = os.path.join(os.path.dirname(__file__), "src")
RU = os.path.join(os.path.dirname(__file__), "ru")
PLACEHOLDER = re.compile(r"\{([A-Za-z0-9_.]+)\}")


def has_cjk(text):
    return any("\u3400" <= c <= "\u9fff" or "\uf900" <= c <= "\ufaff" for c in text)


def placeholders(text):
    return set(PLACEHOLDER.findall(text))


def load(path):
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


def main():
    rows = []
    problems = []
    for name in sorted(os.listdir(SRC)):
        if not name.endswith(".json"):
            continue
        source = load(os.path.join(SRC, name))
        target_path = os.path.join(RU, name)
        if not os.path.exists(target_path):
            problems.append("%s: перевода нет" % name)
            continue
        translated = load(target_path)

        missing = set(source) - set(translated)
        extra = set(translated) - set(source)
        if missing:
            problems.append("%s: пропущено %d ключей" % (name, len(missing)))
        if extra:
            problems.append("%s: лишних ключей %d" % (name, len(extra)))

        cjk = 0
        lost = 0
        english = 0
        empty = 0
        for key, entry in source.items():
            value = translated.get(key)
            if not isinstance(value, str) or not value.strip():
                empty += 1
                continue
            if has_cjk(value):
                cjk += 1
                problems.append("%s:%s: иероглифы в переводе" % (name, key))
            if placeholders(entry["zh"]) != placeholders(value):
                lost += 1
                problems.append("%s:%s: расходятся подстановки" % (name, key))
            if entry.get("en") and value.strip() == entry["en"].strip():
                english += 1

        rows.append((name, len(source), len(translated), cjk, lost, english, empty))

    print("%-38s %4s %4s %4s %4s %5s %5s" % ("пакет", "src", "ru", "cjk", "ph", "=en", "пусто"))
    for name, src_count, ru_count, cjk, lost, english, empty in rows:
        print("%-38s %4d %4d %4d %4d %5d %5d" % (name, src_count, ru_count, cjk, lost, english, empty))

    total = sum(row[1] for row in rows)
    print("\nвсего строк: %d" % total)
    if problems:
        print("проблемы (%d):" % len(problems))
        for problem in problems[:40]:
            print("  -", problem)
        raise SystemExit(1)
    print("проблем нет")


if __name__ == "__main__":
    main()
