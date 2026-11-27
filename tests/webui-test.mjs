#!/usr/bin/env node
/*
 * Проверки слоя локализации и мобильной вёрстки (app/webui → app/dsh-webui.js).
 *
 * Тест намеренно не доверяет сборщику: он заново читает словари и проверяет
 * то, что увидит пользователь — отсутствие иероглифов, сохранность
 * подстановок, наличие мобильных правил и подключение ресурса к проекту.
 *
 *   node tests/webui-test.mjs
 */

import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC_DIR = join(ROOT, 'localization/src');
const OUT_DIR = join(ROOT, 'localization/ru');
const WEBUI_DIR = join(ROOT, 'app/webui');
const BUILT = join(ROOT, 'app/dsh-webui.js');

const CJK = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;
const PLACEHOLDER = /\{([A-Za-z0-9_.]+)\}/g;

let passed = 0;
const failures = [];

function check(name, fn) {
    try {
        fn();
        passed += 1;
        console.log(`  ok   ${name}`);
    } catch (error) {
        failures.push(`${name}: ${error.message}`);
        console.log(`  FAIL ${name}: ${error.message}`);
    }
}

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

function readJson(path) {
    return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
}

function namesOf(text) {
    return [...text.matchAll(PLACEHOLDER)].map((m) => m[1]);
}

console.log('== словари перевода');

check('переводы существуют для каждого исходного файла', () => {
    const sources = readdirSync(SRC_DIR).filter((f) => f.endsWith('.json'));
    assert(sources.length > 0, 'нет входных словарей в build/ru-src');
    for (const file of sources) {
        assert(existsSync(join(OUT_DIR, file)), `нет перевода для ${file}`);
    }
});

check('в переводах нет иероглифов', () => {
    for (const file of readdirSync(OUT_DIR).filter((f) => f.endsWith('.json'))) {
        if (file === 'GLOSSARY.md') continue;
        const data = readJson(join(OUT_DIR, file));
        for (const [key, value] of Object.entries(data)) {
            assert(typeof value === 'string' && value.trim().length > 0, `${file}:${key} пустой`);
            assert(!CJK.test(value), `${file}:${key} содержит иероглифы`);
        }
    }
});

check('переводы сохраняют подстановки исходника', () => {
    for (const file of readdirSync(SRC_DIR).filter((f) => f.endsWith('.json'))) {
        const source = readJson(join(SRC_DIR, file));
        const translated = readJson(join(OUT_DIR, file));
        for (const [key, entry] of Object.entries(source)) {
            const expected = new Set(namesOf(entry.zh));
            const actual = new Set(namesOf(translated[key] ?? ''));
            assert(expected.size === actual.size, `${file}:${key} потерял подстановки`);
            for (const name of expected) assert(actual.has(name), `${file}:${key} потерял {${name}}`);
        }
    }
});

check('ключи перевода совпадают с исходными', () => {
    for (const file of readdirSync(SRC_DIR).filter((f) => f.endsWith('.json'))) {
        const source = Object.keys(readJson(join(SRC_DIR, file)));
        const translated = Object.keys(readJson(join(OUT_DIR, file)));
        assert(source.length === translated.length, `${file}: число ключей ${translated.length} вместо ${source.length}`);
        for (const key of source) assert(translated.includes(key), `${file}: лишний/пропущенный ключ ${key}`);
    }
});

console.log('== статические строки интерфейса');

check('static-ru.json не содержит иероглифов и валиден', () => {
    const statics = readJson(join(WEBUI_DIR, 'static-ru.json'));
    assert(Object.keys(statics).length > 20, 'слишком мало статических строк');
    for (const [zh, ru] of Object.entries(statics)) {
        assert(!CJK.test(ru), `static: ${zh} → иероглифы в переводе`);
        const expected = namesOf(zh).length;
        const actual = namesOf(ru).length;
        assert(expected === actual, `static: ${zh} → потеряны подстановки`);
    }
});

console.log('== собранный слой');

check('app/dsh-webui.js собран и не содержит иероглифов в данных перевода', () => {
    // Сборку запускает вызывающий (node scripts/build-webui.mjs): тест не
    // порождает дочерних процессов, потому что в песочнице это запрещено и
    // на CI-раннере только добавляет шум.
    assert(existsSync(BUILT), 'app/dsh-webui.js не собран (запустите node scripts/build-webui.mjs)');
    const built = readFileSync(BUILT, 'utf8');
    assert(built.length > 10_000, 'собранный слой подозрительно мал');
    // Ключи пар содержат китайский исходник — это ожидаемо. Проверяем тело
    // данных: каждое значение пары должно быть кириллическим переводом.
    const dataMatch = built.match(/JSON\.parse\((".*")\)/s);
    assert(dataMatch, 'в собранном файле нет данных перевода');
    const payload = JSON.parse(JSON.parse(dataMatch[1]));
    assert(Object.keys(payload.pairs).length > 500, 'переведено меньше 500 строк');
    for (const [key, value] of Object.entries(payload.pairs)) {
        assert(!CJK.test(value), `пара ${key.split('\u0001')[1]} → иероглифы в переводе`);
    }
    for (const [zh, value] of Object.entries(payload.zh_only)) {
        assert(!CJK.test(value), `точная строка ${zh} → иероглифы`);
    }
});

check('собранный слой синтаксически корректен', () => {
    // Разбор без выполнения: new Function бросает SyntaxError на битом файле.
    const built = readFileSync(BUILT, 'utf8');
    new Function(built);
});

check('слой перехватывает загрузчик модулей до старта страницы', () => {
    const built = readFileSync(BUILT, 'utf8');
    assert(built.includes('__ModuleLoader__'), 'нет перехвата __ModuleLoader__');
    assert(built.includes('DOMContentLoaded'), 'нет ожидания DOMContentLoaded');
    assert(built.includes('MutationObserver'), 'нет наблюдателя за новыми узлами');
});

console.log('== мобильная вёрстка');

check('CSS содержит правила для узких экранов и панели настроек', () => {
    const css = readFileSync(join(WEBUI_DIR, 'webui.css'), 'utf8');
    assert(css.includes('@media (max-width: 720px)'), 'нет мобильного медиазапроса');
    assert(css.includes('div[role="dialog"][aria-modal="true"]'), 'нет селектора панели настроек');
    assert(css.includes('100dvh'), 'нет привязки к динамической высоте вьюпорта');
    assert(/>-? ?nav/i.test(css) || css.includes('> nav'), 'нет правил для рейла разделов');
});

check('CSS вшит в собранный слой', () => {
    const built = readFileSync(BUILT, 'utf8');
    assert(built.includes('dsh-ios-webui-style'), 'стиль не применяется');
    assert(built.includes('max-width: 720px'), 'мобильные правила потерялись при сборке');
});

console.log('== интеграция с приложением');

check('Xcode-проект подключает dsh-webui.js как ресурс', () => {
    const generator = readFileSync(join(ROOT, 'scripts/gen-xcode-project.rb'), 'utf8');
    assert(generator.includes('dsh-webui.js'), 'генератор проекта не добавляет слой в ресурсы');

    // --expect-project: строгая проверка уже сгенерированного pbxproj. Её
    // запускают после `make project` (в CI есть Ruby-гем xcodeproj), а
    // локально на машине без Ruby проект остаётся прежним — тогда проверка
    // генератора выше и есть источник истины.
    if (!process.argv.includes('--expect-project')) return;
    const pbxprojPath = join(ROOT, 'DSH.xcodeproj/project.pbxproj');
    assert(existsSync(pbxprojPath), 'DSH.xcodeproj/project.pbxproj отсутствует');
    const pbxproj = readFileSync(pbxprojPath, 'utf8');
    assert(pbxproj.includes('dsh-webui.js'), 'в project.pbxproj нет dsh-webui.js — запустите make project');
});

check('контроллер вставляет скрипт на atDocumentStart', () => {
    const source = readFileSync(join(ROOT, 'app/DSHRootViewController.m'), 'utf8');
    assert(source.includes('WKUserScriptInjectionTimeAtDocumentStart'), 'нет инъекции до загрузки страницы');
    assert(source.includes('dsh-webui'), 'контроллер не читает собранный слой');
    assert(source.includes('addUserScript'), 'скрипт не добавляется в WKWebViewConfiguration');
});

console.log('');
console.log(`passed=${passed} failed=${failures.length}`);
if (failures.length) {
    for (const failure of failures) console.log('  -', failure);
    process.exit(1);
}
