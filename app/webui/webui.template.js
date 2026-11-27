/*
 * DSHIOS web UI layer: русский интерфейс и мобильная вёрстка.
 *
 * Файл собирается скриптом scripts/build-webui.mjs из шаблона
 * app/webui/webui.template.js и словарей build/ru-out/*.json. Править нужно
 * шаблон или словари, а не этот файл: сборка перезапишет его.
 *
 * Слой решает две задачи, обе — на стороне приложения, без пересборки
 * node_modules гостя:
 *
 *   1. Русский текст. Веб-UI dsh приходит из пакетов @deepseek-ai/dsh-client-*
 *      и знает только zh и en (LOCALE_IDS жёстко ["zh", "en"] в плагине
 *      locale). Мы не можем добавить третий язык, поэтому русский подставля-
 *      ется поверх zh: словари zh заменяются русскими значениями, а тексты,
 *      которые уже попали в DOM, переводятся наблюдателем. Переключение на
 *      English остаётся английским — трогаем только zh-ветку.
 *
 *   2. Мобильная вёрстка. Панель настроек dsh рассчитана на 800×800: слева
 *      рейл 188px, справа контент. На экране телефона это даёт вырожденную
 *      колонку шириной ~150px. На узких экранах панель разворачивается на
 *      весь экран, рейл становится горизонтальной прокручиваемой лентой.
 *
 * Всё это — best-effort слой: если структура dsh изменится, текст просто
 * останется исходным, а приложение продолжит работать.
 */
(function () {
    'use strict';

    var DATA = /*@RU-DATA@*/ null;
    if (!DATA || !DATA.pairs) return;

    // Инъекция выполняется в atDocumentStart, поэтому window уже есть, а
    // document.body ещё нет — DOM-часть ждёт DOMContentLoaded.
    var doc = window.document;

    // ---------- 1. Подмена словарей ----------

    // Ключ пары — «zh\u0001en»: одна и та же китайская строка в разных местах
    // может значить разное (复制 = Copy и Duplicate), поэтому одного zh мало.
    function pairKey(zh, en) { return zh + '\u0001' + en; }

    function translateValue(zh, en) {
        var hit = DATA.pairs[pairKey(zh, en)];
        if (hit !== undefined) return hit;
        var byZh = DATA.zh_only[zh];
        return byZh !== undefined ? byZh : null;
    }

    // Обёртка вокруг ctx.locale.register: у каждого клиентского плагина
    // регистрация идёт через него, и это единственная точка, где словарь
    // ещё можно изменить до первого рендера. Переопределяем метод на самом
    // объекте сервиса — cordis-сервисы это обычные объекты классов.
    function patchLocaleService(locale) {
        if (!locale || locale.__dshRu || typeof locale.register !== 'function') return;
        var original = locale.register.bind(locale);
        try {
            locale.register = function (ns, dictionaries) {
                if (dictionaries && typeof dictionaries === 'object') {
                    var zh = dictionaries.zh;
                    if (zh && typeof zh === 'object') {
                        var translated = {};
                        for (var key in zh) {
                            if (!Object.prototype.hasOwnProperty.call(zh, key)) continue;
                            var value = zh[key];
                            if (typeof value !== 'string') { translated[key] = value; continue; }
                            var ru = translateValue(value, dictionaries.en ? dictionaries.en[key] : '');
                            translated[key] = ru === null ? value : ru;
                        }
                        dictionaries = Object.assign({}, dictionaries, {zh: translated});
                    }
                }
                return original(ns, dictionaries);
            };
            locale.__dshRu = true;
        } catch (e) {
            // Сервис мог быть заморожен (frozen); тогда работает только
            // DOM-часть ниже.
        }
    }

    // Перехват ctx: плагинам нужен ctx.locale, и мы хотим вмешаться ровно
    // в момент, когда он читается. Proxy поверх cordis-ctx прозрачен для
    // всего остального; методы возвращаются с исходным this, иначе cordis
    // потеряет контекст волокна.
    function wrapContext(ctx) {
        if (!ctx || typeof ctx !== 'object' || ctx.__dshRuWrapped) return ctx;
        return new Proxy(ctx, {
            get: function (target, prop, receiver) {
                if (prop === 'locale') {
                    var locale = target.locale;
                    patchLocaleService(locale);
                    return locale;
                }
                var value = Reflect.get(target, prop, receiver);
                if (typeof value === 'function') return value.bind(target);
                return value;
            }
        });
    }

    // Клиентские модули грузятся через window.__ModuleLoader__.load({id,
    // factory}); оборачиваем фабрику, чтобы подменить ctx в apply. Свойство
    // создаётся самим бандлом оболочки — ловим присваивание сеттером, потому
    // что на atDocumentStart его ещё нет.
    function patchModuleLoader(loader) {
        if (!loader || loader.__dshRu || typeof loader.load !== 'function') return;
        var originalLoad = loader.load.bind(loader);
        loader.load = function (definition) {
            if (definition && typeof definition.factory === 'function') {
                var originalFactory = definition.factory;
                definition = Object.assign({}, definition, {
                    factory: function (require) {
                        var module = originalFactory(require);
                        if (module && typeof module.apply === 'function') {
                            var originalApply = module.apply;
                            module.apply = function (ctx) {
                                return originalApply.call(this, wrapContext(ctx));
                            };
                        }
                        return module;
                    }
                });
            }
            return originalLoad(definition);
        };
        loader.__dshRu = true;
    }

    var pendingLoader = null;
    try {
        Object.defineProperty(window, '__ModuleLoader__', {
            configurable: true,
            get: function () { return pendingLoader || undefined; },
            set: function (value) {
                pendingLoader = value;
                patchModuleLoader(value);
                Object.defineProperty(window, '__ModuleLoader__', {
                    configurable: true, writable: true, value: value
                });
            }
        });
    } catch (e) {
        // Уже определён как обычное свойство — патчим напрямую.
        if (window.__ModuleLoader__) patchModuleLoader(window.__ModuleLoader__);
    }

    // ---------- 2. Перевод уже отрисованного текста ----------

    var EXACT = DATA.zh_only;           // точные совпадения

    // Шаблоны приходят сериализованными как {source, flags, ru}: регулярное
    // выражение собирается здесь, потому что JSON не умеет RegExp. Падение
    // одного шаблона не должно ломать весь слой — такие строки просто
    // останутся в исходном виде.
    var TEMPLATES = [];
    for (var t = 0; t < DATA.templates.length; t++) {
        var template = DATA.templates[t];
        try {
            TEMPLATES.push({ re: new RegExp(template.source, template.flags), ru: template.ru });
        } catch (e) { /* шаблон с недопустимым выражением пропускаем */ }
    }
    var ATTRS = ['placeholder', 'title', 'aria-label', 'alt'];
    // Кириллица и латиница вместе с пунктуацией: строка, которая уже
    // переведена, повторно не обрабатывается.
    var CYRILLIC = /[А-Яа-яЁё]/;

    function isTranslatable(text) {
        if (!text) return false;
        var trimmed = text.trim();
        if (!trimmed) return false;
        // Уже русский текст — пропускаем (защита от повторного прохода).
        if (CYRILLIC.test(trimmed)) return false;
        return true;
    }

    function translateText(text) {
        if (!isTranslatable(text)) return null;
        var trimmed = text.trim();
        if (Object.prototype.hasOwnProperty.call(EXACT, trimmed)) {
            var hit = EXACT[trimmed];
            // Сохраняем исходные пробелы по краям, если они были.
            return text.replace(trimmed, hit);
        }
        for (var i = 0; i < TEMPLATES.length; i++) {
            var template = TEMPLATES[i];
            var match = trimmed.match(template.re);
            if (match) {
                var out = template.ru;
                for (var g = 1; g < match.length; g++) {
                    out = out.split('{' + g + '}').join(match[g]);
                }
                return text.replace(trimmed, out);
            }
        }
        return null;
    }

    function translateNode(node) {
        if (node.nodeType === 3) {
            var parent = node.parentNode;
            // Вводимый пользователем текст и содержимое сообщений не трогаем:
            // там может быть что угодно, включая собственные китайские фразы.
            if (parent && parent.closest && parent.closest(
                    'input, textarea, [contenteditable="true"], [contenteditable=""]')) return;
            var translated = translateText(node.nodeValue);
            if (translated !== null) node.nodeValue = translated;
            return;
        }
        if (node.nodeType !== 1) return;
        for (var a = 0; a < ATTRS.length; a++) {
            var attr = ATTRS[a];
            var value = node.getAttribute && node.getAttribute(attr);
            if (!value) continue;
            var next = translateText(value);
            if (next !== null) node.setAttribute(attr, next);
        }
    }

    function translateTree(root) {
        if (!root) return;
        translateNode(root);
        var walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, null);
        var node;
        while ((node = walker.nextNode())) translateNode(node);
    }

    function startObserving() {
        // Второй шанс для стиля: на atDocumentStart документа могло ещё не
        // быть в той степени, в какой он нужен appendChild.
        applyStyles();
        translateTree(doc.body);
        var observer = new MutationObserver(function (records) {
            for (var i = 0; i < records.length; i++) {
                var record = records[i];
                if (record.type === 'characterData') {
                    translateNode(record.target);
                } else if (record.type === 'attributes') {
                    translateNode(record.target);
                } else {
                    for (var j = 0; j < record.addedNodes.length; j++) translateTree(record.addedNodes[j]);
                }
            }
        });
        observer.observe(doc.body, {
            subtree: true,
            childList: true,
            characterData: true,
            attributes: true,
            attributeFilter: ATTRS
        });
    }

    // ---------- 3. Мобильная вёрстка ----------

    var CSS = DATA.css;

    function applyStyles() {
        if (!CSS || doc.getElementById('dsh-ios-webui-style')) return;
        // На atDocumentStart ни <head>, ни <html> может ещё не быть; тогда
        // стиль откладывается до следующего вызова (см. startObserving).
        var parent = doc.head || doc.documentElement;
        if (!parent || typeof parent.appendChild !== 'function') return;
        var style = doc.createElement('style');
        style.id = 'dsh-ios-webui-style';
        style.textContent = CSS;
        parent.appendChild(style);
    }

    function applyLanguageTag() {
        try { doc.documentElement.lang = 'ru'; } catch (e) { /* безразлично */ }
    }

    function start() {
        applyStyles();
        applyLanguageTag();
        if (doc.body) startObserving();
        else doc.addEventListener('DOMContentLoaded', startObserving, {once: true});
    }

    start();
})();
