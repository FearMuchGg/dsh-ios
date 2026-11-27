#!/usr/bin/env node
/*
 * Выгрузка словарей интерфейса из клиентских пакетов dsh.
 *
 * Клиентские пакеты @deepseek-ai/dsh-client-* собираются в один файл
 * lib/client.js, где рядом лежат два словаря: const zh = {…} (источник
 * истины по набору ключей) и const en = {…}. Здесь они вычитываются и
 * складываются в localization/src/<пакет>.json как пары «zh + en».
 *
 * Зачем снимок в репозитории: приложение не должно требовать npm и сеть,
 * чтобы пересобрать слой перевода. Пакеты скачиваются один раз
 * (`npm pack` не устанавливает зависимости, см. ниже), а снимок коммитится.
 *
 *   node scripts/extract-i18n.mjs [--from build/npm-inspect/all]
 *
 * Как получить пакеты нужной версии (пример для 0.1.0-rc.8):
 *   mkdir -p build/npm-inspect/all
 *   npm pack @deepseek-ai/dsh-client-ui-conversation@0.1.0-rc.8 \
 *       --pack-destination build/npm-inspect/all
 *   tar -xzf build/npm-inspect/all/<tarball> -C build/npm-inspect/all/<имя>
 * Список пакетов — в rootfs/staging/package-lock.json (все с «dsh-client»).
 */

import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs';
import { join, basename } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const args = process.argv.slice(2);
const fromIndex = args.indexOf('--from');
const SOURCE = fromIndex === -1 ? join(ROOT, 'build/npm-inspect/all') : args[fromIndex + 1];
const TARGET = join(ROOT, 'localization/src');

if (!existsSync(SOURCE)) {
    console.error(`нет каталога ${SOURCE}. Скачайте пакеты через npm pack, см. шапку скрипта.`);
    process.exit(1);
}
mkdirSync(TARGET, { recursive: true });

/** Тело литерала объекта: от «const zh = {» до парной закрывающей «};». */
function objectBody(text, startIndex) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = startIndex; i < text.length; i += 1) {
        const ch = text[i];
        if (inString) {
            if (escaped) escaped = false;
            else if (ch === '\\') escaped = true;
            else if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') { inString = true; continue; }
        if (ch === '{') depth += 1;
        else if (ch === '}') {
            depth -= 1;
            if (depth === 0) return text.slice(startIndex + 1, i);
        }
    }
    return null;
}

/** Пары «ключ: строка» из тела литерала; не-строковые значения пропускаются. */
function entries(body) {
    const result = {};
    // Ключ может начинаться сразу после «{» в однострочном литерале, поэтому
    // перевод строки в шаблоне не обязателен; вложенные объекты отсеиваются
    // сами собой — у них значение не строка.
    const pattern = /(?:"([^"]+)"|([A-Za-z0-9_.\-]+))\s*:\s*"((?:[^"\\]|\\.)*)"/g;
    for (const match of body.matchAll(pattern)) {
        const key = match[1] ?? match[2];
        // В литерале могло быть экранирование — возвращаем реальный символ.
        result[key] = match[3].replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
    return result;
}

let packages = 0;
let strings = 0;

for (const entry of readdirSync(SOURCE)) {
    const packageDir = join(SOURCE, entry, 'package');
    const metaPath = join(packageDir, 'package.json');
    const clientPath = join(packageDir, 'lib/client.js');
    if (!existsSync(metaPath) || !existsSync(clientPath)) continue;

    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    const name = meta.name.replace('@deepseek-ai/', '').replace('dsh-', '');
    const text = readFileSync(clientPath, 'utf8');

    // Каждый литерал определяется своим именем: zh и en — основная пара,
    // zh$1/en$1 — общий словарь (common namespace), zh$2/en$2 — следующий.
    const found = { zh: {}, en: {} };
    const literalPattern = /const\s+(zh|en)(\$\d+)?\s*=\s*\{/g;
    for (const match of text.matchAll(literalPattern)) {
        const language = match[1];
        const suffix = match[2] ?? '';
        const start = match.index + match[0].length - 1;
        const body = objectBody(text, start);
        if (!body) continue;
        const parsed = entries(body);
        const bucket = language + suffix;
        found[bucket] = Object.assign(found[bucket] ?? {}, parsed);
    }

    // Сопоставляем zh$N с en$N по суффиксу и пишем один файл на пару.
    const suffixes = new Set();
    for (const key of Object.keys(found)) suffixes.add(key.replace(/^(zh|en)/, ''));
    for (const suffix of suffixes) {
        const zh = found['zh' + suffix];
        const en = found['en' + suffix];
        if (!zh || Object.keys(zh).length === 0) continue;
        const label = suffix ? `${name}-${suffix === '$1' ? 'common' : 'extra' + suffix.slice(1)}` : name;
        const data = {};
        for (const [key, value] of Object.entries(zh)) {
            data[key] = { zh: value, en: (en ?? {})[key] ?? '' };
        }
        writeFileSync(join(TARGET, `${label}.json`), JSON.stringify(data, null, 1) + '\n', 'utf8');
        packages += 1;
        strings += Object.keys(data).length;
        console.log(`${label}: ${Object.keys(data).length} строк`);
    }
}

console.log(`\nвсего файлов ${packages}, строк ${strings}`);
