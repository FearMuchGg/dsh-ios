#!/usr/bin/env node
/*
 * Поведенческий тест слоя локализации: проверяет не текст, а механику —
 * перехват window.__ModuleLoader__, обёртку ctx и подмену словаря zh на
 * русский в момент регистрации.
 *
 * Слой исполняется в Node на минимальных заглушках браузерного окружения:
 * так проверяется рантайм-логика без Xcode и без запуска гостя.
 *
 *   node tests/webui-behavior-test.mjs
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const LAYER = readFileSync(join(ROOT, 'app/dsh-webui.js'), 'utf8');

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

/**
 * Минимальное окружение: только те API, которые реально использует слой.
 * withBody=false воспроизводит atDocumentStart, где document.body ещё нет.
 */
function makeBrowser({ withBody = true } = {}) {
    const created = [];
    const listeners = [];
    const stats = { observers: 0, observed: 0 };

    const documentElement = { lang: 'zh-CN' };
    const head = {
        children: [],
        appendChild(node) { this.children.push(node); node.parentNode = this; }
    };
    const body = {
        children: [],
        closest() { return null; },
        addEventListener(type, handler) { listeners.push([type, handler]); }
    };

    const document = {
        documentElement,
        head,
        // atDocumentStart: body ещё не создан.
        body: withBody ? body : null,
        createElement(tag) {
            const element = {
                tagName: tag.toUpperCase(),
                id: '',
                textContent: '',
                setAttribute(name, value) { this[name] = value; },
                getAttribute(name) { return this[name]; },
                appendChild(child) {
                    this.children = this.children ?? [];
                    this.children.push(child);
                }
            };
            created.push(element);
            return element;
        },
        getElementById(id) {
            return created.find((element) => element.id === id)
                ?? head.children.find((child) => child.id === id)
                ?? null;
        },
        addEventListener(type, handler, options) { listeners.push([type, handler, options]); },
        // Наблюдение в тесте не перебирает узлы: важно, что оно запустилось.
        createTreeWalker() {
            return { nextNode: () => null };
        }
    };

    class TestMutationObserver {
        constructor(handler) { this.handler = handler; }
        observe() { stats.observers += 1; stats.observed = 1; }
    }

    const window = { document };
    window.window = window;

    return {
        window, document, listeners, created, stats,
        MutationObserver: TestMutationObserver,
        NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4 }
    };
}

/** Исполнить слой в подготовленном окружении. */
function runLayer(env) {
    const context = createContext({
        window: env.window,
        document: env.document,
        NodeFilter: env.NodeFilter,
        MutationObserver: env.MutationObserver,
        JSON,
        Object,
        RegExp,
        Proxy,
        Reflect,
        console,
        setTimeout,
        clearTimeout
    });
    runInContext(LAYER, context, { filename: 'dsh-webui.js' });
}

/** Окружение с уже существующим body (обычная страница после загрузки). */
function bootLayer() {
    const env = makeBrowser();
    runLayer(env);
    return env;
}

/** Окружение без document.body: ровно момент atDocumentStart. */
function bootLayerWithoutBody() {
    const env = makeBrowser({ withBody: false });
    runLayer(env);
    return env;
}

/** Модуль клиента, который регистрирует словарь через ctx.locale. */
function fakePlugin(zh, en) {
    return {
        id: 'test-plugin',
        factory: () => ({
            apply(ctx) {
                ctx.locale.register('test.ns', { zh, en });
            }
        })
    };
}

console.log('== перехват загрузчика модулей');

check('слой перехватывает присваивание window.__ModuleLoader__', () => {
    const env = bootLayer();
    assert(env.window.__ModuleLoader__ === undefined, 'загрузчик не должен существовать до бандла оболочки');
    env.window.__ModuleLoader__ = {
        load() { return 'loaded'; }
    };
    assert(typeof env.window.__ModuleLoader__.load === 'function', 'load не стал функцией');
});

check('фабрика модуля получает ctx с подменённым locale.register', () => {
    const env = bootLayer();
    const registered = [];
    env.window.__ModuleLoader__ = {
        load(definition) {
            const module = definition.factory(() => null);
            module.apply({
                locale: {
                    register(ns, dictionaries) { registered.push({ ns, dictionaries }); }
                }
            });
        }
    };
    env.window.__ModuleLoader__.load(fakePlugin({ '设置': '设置', '保存': '保存' }, { '设置': 'Settings', '保存': 'Save' }));

    assert(registered.length === 1, 'register не вызван');
    const dictionaries = registered[0].dictionaries;
    // Главное: zh-словарь приходит на русском, английский не тронут.
    assert(dictionaries.zh['设置'] === 'Настройки', `zh не переведён: ${dictionaries.zh['设置']}`);
    assert(dictionaries.zh['保存'] === 'Сохранить', `zh не переведён: ${dictionaries.zh['保存']}`);
    assert(dictionaries.en['设置'] === 'Settings', 'en-словарь изменён');
});

check('неизвестная строка остаётся исходной, словарь не ломается', () => {
    const env = bootLayer();
    const registered = [];
    env.window.__ModuleLoader__ = {
        load(definition) {
            const module = definition.factory(() => null);
            module.apply({ locale: { register(ns, dictionaries) { registered.push(dictionaries); } } });
        }
    };
    env.window.__ModuleLoader__.load(fakePlugin(
        { 'Неизвестная строка': 'Неизвестная строка' },
        { 'Неизвестная строка': 'Unknown string' }
    ));
    const dictionaries = registered[0];
    assert(dictionaries.zh['Неизвестная строка'] === 'Неизвестная строка', 'неизвестная строка искажена');
    assert(Object.keys(dictionaries.en).length === 1, 'en-словарь потерял ключи');
});

console.log('== применение стилей и языка');

check('слой добавляет мобильный стиль в <head>', () => {
    const env = bootLayer();
    const style = env.window.document.head.children.find((element) => element.id === 'dsh-ios-webui-style');
    assert(style, 'элемент стиля не создан');
    assert(style.textContent.includes('max-width: 720px'), 'мобильные правила не попали в стиль');
    assert(style.textContent.includes('div[role="dialog"][aria-modal="true"]'), 'нет правил панели настроек');
});

check('слой помечает документ как русский', () => {
    const env = bootLayer();
    assert(env.document.documentElement.lang === 'ru', `lang=${env.document.documentElement.lang}`);
});

check('без body слой ждёт DOMContentLoaded и запускает наблюдение', () => {
    const env = bootLayerWithoutBody();
    const entry = env.listeners.find(([type]) => type === 'DOMContentLoaded');
    assert(entry, 'нет ожидания DOMContentLoaded');
    assert(typeof entry[1] === 'function', 'обработчик не функция');

    // Обработчик должен реально включить наблюдение за DOM.
    env.document.body = { closest: () => null, addEventListener() {} };
    entry[1]();
    assert(env.stats.observed === 1, 'обработчик DOMContentLoaded не запустил наблюдение');
});

check('при существующем body наблюдение стартует сразу', () => {
    const env = bootLayer();
    assert(env.stats.observed === 1, 'наблюдение не запустилось на обычной странице');
});

console.log('');
console.log(`passed=${passed} failed=${failures.length}`);
if (failures.length) {
    for (const failure of failures) console.log('  -', failure);
    process.exit(1);
}
