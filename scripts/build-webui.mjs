#!/usr/bin/env node
/*
 * Сборка слоя локализации и мобильной вёрстки для веб-UI dsh.
 *
 * Входы:
 *   localization/src/*.json — снимок исходных пар {ключ: {zh, en}} из клиентских
 *                             пакетов @deepseek-ai/dsh-client-* (0.1.0-rc.7);
 *   localization/ru/*.json  — русские переводы тех же ключей;
 *   app/webui/static-ru.json — строки, которые в пакетах зашиты литералами;
 *   app/webui/webui.css   — мобильные правила;
 *   app/webui/webui.template.js — логика слоя.
 *
 * Выход:
 *   app/dsh-webui.js      — самодостаточный JS, который приложение внедряет
 *                            в WKWebView до загрузки страницы.
 *
 * Скрипт падает, если перевод неполный, содержит иероглифы или потерял
 * плейсхолдеры: лучше остановить сборку, чем выпустить полупереведённый UI.
 */

import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const SRC_DIR = join(ROOT, 'localization/src');
const OUT_DIR = join(ROOT, 'localization/ru');
const WEBUI_DIR = join(ROOT, 'app/webui');
const TARGET = join(ROOT, 'app/dsh-webui.js');

/** Иероглифы: любой перевод, где они остались, — ошибка сборки. */
const CJK = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;
/** Подстановки вида {provider}, {n}, {size}. */
const PLACEHOLDER = /\{([A-Za-z0-9_.]+)\}/g;

const problems = [];

function readJson(path) {
    return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
}

function placeholders(text) {
    const found = new Set();
    for (const match of text.matchAll(PLACEHOLDER)) found.add(match[1]);
    return found;
}

/** Экранирование для RegExp: шаблон должен совпасть буквально, кроме {…}. */
function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Китайский шаблон → регулярное выражение с группами вместо подстановок.
 * Порядок групп совпадает с порядком появления {…} в исходной строке, чтобы
 * русский шаблон мог ссылаться на них номерами.
 *
 * Разбиение по подстановкам делается ДО экранирования: иначе escapeRegExp
 * превращает {name} в \{name\}, и ни одна группа не находится.
 */
function templateRegex(zh) {
    const parts = zh.split(/\{[A-Za-z0-9_.]+\}/);
    const escaped = parts.map(escapeRegExp);
    const groups = parts.length - 1;
    // Нежадные группы: подстановка может быть пустой и не должна съедать
    // хвост шаблона («Заняло {duration}» с duration = «1 с»).
    const source = escaped.join('(.*?)');
    return { re: new RegExp(`^${source}$`), groups };
}

/** Русский шаблон: {name} → {1}, {2}… в порядке появления. */
function templateRussian(ru, order) {
    let index = 0;
    const names = [];
    const body = ru.replace(PLACEHOLDER, (match, name) => {
        names.push(name);
        return `{${++index}}`;
    });
    // Если в переводе подстановок меньше, чем в исходнике, это потеря данных:
    // фиксируем как ошибку, а не молча ломаем строку.
    if (index !== order) problems.push(`шаблон потерял подстановки: ${ru}`);
    return body;
}

function main() {
    for (const dir of [SRC_DIR, OUT_DIR]) {
        if (!existsSync(dir)) throw new Error(`нет каталога ${dir}: сначала соберите словари`);
    }

    const sources = readdirSync(SRC_DIR).filter((f) => f.endsWith('.json'));
    const pairs = {};
    const zhToRu = new Map();   // zh → Set(ru): расхождения видны сразу
    const templates = [];

    for (const file of sources) {
        const source = readJson(join(SRC_DIR, file));
        const outPath = join(OUT_DIR, file);
        if (!existsSync(outPath)) { problems.push(`нет перевода для ${file}`); continue; }
        const translated = readJson(outPath);

        for (const key of Object.keys(source)) {
            const zh = source[key].zh;
            const en = source[key].en ?? '';
            const ru = translated[key];
            if (ru === undefined) { problems.push(`${file}:${key} не переведён`); continue; }
            if (typeof ru !== 'string' || !ru.trim()) { problems.push(`${file}:${key} пустой перевод`); continue; }
            if (CJK.test(ru)) { problems.push(`${file}:${key} содержит иероглифы: ${ru}`); continue; }

            pairs[`${zh}\u0001${en}`] = ru;

            const zhPlaced = placeholders(zh);
            if (zhPlaced.size > 0) {
                const { re, groups } = templateRegex(zh);
                templates.push({ re, ru: templateRussian(ru, groups) });
            } else {
                // Считаем варианты: нужен и счётчик для выбора основного
                // перевода, и сам набор, чтобы отличить «однозначно» от
                // «неоднозначно».
                if (!zhToRu.has(zh)) zhToRu.set(zh, new Map());
                const counts = zhToRu.get(zh);
                counts.set(ru, (counts.get(ru) ?? 0) + 1);
            }
        }
    }

    // Статические строки пакетов: они не проходят через словари, поэтому
    // попадают в карту точных совпадений напрямую.
    const statics = readJson(join(WEBUI_DIR, 'static-ru.json'));
    for (const [zh, ru] of Object.entries(statics)) {
        if (CJK.test(ru)) { problems.push(`static: ${zh} → содержит иероглифы`); continue; }
        if (placeholders(zh).size > 0) {
            const { re, groups } = templateRegex(zh);
            templates.push({ re, ru: templateRussian(ru, groups) });
            continue;
        }
        // Статические строки — приоритетный источник: они заданы вручную
        // иначе, чем словари, и не должны «перевешиваться» счётчиком.
        if (!zhToRu.has(zh)) zhToRu.set(zh, new Map());
        const counts = zhToRu.get(zh);
        counts.set(ru, (counts.get(ru) ?? 0) + 1000);
    }

    // Одна и та же китайская строка с разными переводами в разных экранах:
    // для словарей работает точная пара (zh+en), а для DOM-замены нужен один
    // вариант. Берём самый частый: в интерфейсе одинаковые строки чаще всего
    // и означают одно и то же («Сохранить» встречается втрое чаще
    // «Применить»), а редкий вариант останется рабочим через словарь.
    const zhOnly = {};
    for (const [zh, counts] of zhToRu) {
        let best = null;
        let bestCount = -1;
        for (const [value, count] of counts) {
            if (count > bestCount) { best = value; bestCount = count; }
        }
        if (best !== null) zhOnly[zh] = best;
    }

    const css = readFileSync(join(WEBUI_DIR, 'webui.css'), 'utf8');
    const data = {
        pairs,
        zh_only: zhOnly,
        templates: templates.map((t) => ({ re: t.re.source, flags: t.re.flags, ru: t.ru })),
        css
    };

    if (problems.length) {
        console.error(`Сборка слоя локализации остановлена: ${problems.length} проблем`);
        for (const p of problems.slice(0, 40)) console.error('  -', p);
        process.exit(1);
    }

    const serialized = {
        pairs: data.pairs,
        zh_only: data.zh_only,
        templates: data.templates.map((t) => ({ source: t.re, flags: t.flags, ru: t.ru })),
        css
    };

    const template = readFileSync(join(WEBUI_DIR, 'webui.template.js'), 'utf8');
    const marker = '/*@RU-DATA@*/ null';
    if (!template.includes(marker)) throw new Error('в шаблоне нет маркера /*@RU-DATA@*/ null');

    // Данные подставляются как JSON; RegExp собирается из source/flags уже
    // в браузере, чтобы не сериализовать регулярные выражения в литерал.
    const payload = JSON.stringify(serialized);
    const output = template.replace(marker, `JSON.parse(${JSON.stringify(payload)})`);

    writeFileSync(TARGET, output, 'utf8');
    console.log(`app/dsh-webui.js: пар ${Object.keys(data.pairs).length}, точных строк ${Object.keys(zhOnly).length}, шаблонов ${templates.length}, CSS ${css.length} байт`);
}

main();
