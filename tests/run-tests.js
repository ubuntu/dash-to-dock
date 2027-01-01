import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import System from 'system';

const REPO_ROOT = GLib.path_get_dirname(
    GLib.path_get_dirname(
        Gio.File.new_for_uri(import.meta.url).get_path()));

const SCHEMA_ID = 'org.gnome.shell.extensions.dash-to-dock';
const SCHEMA_DIR = GLib.build_filenamev([REPO_ROOT, 'schemas']);

class AssertionError extends Error {
    constructor(message) {
        super(message);
        this.name = 'AssertionError';
    }
}

class SkipTest extends Error {
    constructor(message) {
        super(message);
        this.name = 'SkipTest';
    }
}

function skipTest(reason) {
    throw new SkipTest(reason);
}

const TestIconContainer = GObject.registerClass({
    Properties: {
        'size': GObject.ParamSpec.int(
            'size', 'size', 'size',
            GObject.ParamFlags.READWRITE,
            0, 1024, 48),
    },
    Signals: {'destroy': {}},
}, class TestIconContainer extends GObject.Object {
    constructor() {
        super();
        this._children = [];
    }

    add_child(child) {
        this._children.push(child);
    }

    get_children() {
        return [...this._children];
    }

    set_style() {}
});

let cachedGtkRuntime = null;
let cachedNoopBuilderScope = null;

async function getGtkRuntime() {
    if (cachedGtkRuntime !== null)
        return cachedGtkRuntime;

    let Gtk = null;
    let Gdk = null;
    try {
        ({default: Gtk} = await import('gi://Gtk?version=4.0'));
        ({default: Gdk} = await import('gi://Gdk?version=4.0'));
    } catch (e) {
        cachedGtkRuntime = {available: false, reason: e.message};
        return cachedGtkRuntime;
    }

    if (!Gtk.init_check()) {
        cachedGtkRuntime = {available: false, reason: 'Gtk.init_check() returned false'};
        return cachedGtkRuntime;
    }

    const display = Gdk.Display.get_default();
    if (!display) {
        cachedGtkRuntime = {available: false, reason: 'Gdk.Display.get_default() returned null'};
        return cachedGtkRuntime;
    }

    let Adw = null;
    try {
        ({default: Adw} = await import('gi://Adw?version=1'));
    } catch (e) {
        cachedGtkRuntime = {available: false, reason: `Adw unavailable: ${e.message}`};
        return cachedGtkRuntime;
    }

    Adw.init?.();
    cachedNoopBuilderScope = GObject.registerClass({
        Implements: [Gtk.BuilderScope],
    }, class TestNoopBuilderScope extends GObject.Object {
        vfunc_create_closure() {
            return () => {};
        }
    });

    cachedGtkRuntime = {
        available: true,
        Gtk,
        Gdk,
        Adw,
        NoopBuilderScope: cachedNoopBuilderScope,
    };
    return cachedGtkRuntime;
}

function spinMainLoop(ms) {
    const loop = new GLib.MainLoop(null, false);
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        loop.quit();
        return GLib.SOURCE_REMOVE;
    });
    loop.run();
}

function extractMethodSource(src, methodName, fromIndex = 0) {
    const marker = `    ${methodName}(`;
    const start = src.indexOf(marker, fromIndex);
    assert(start !== -1, `Method ${methodName} not found`);
    const braceStart = src.indexOf('{', start);
    assert(braceStart !== -1, `Opening brace for ${methodName} not found`);
    let depth = 0;
    for (let i = braceStart; i < src.length; i++) {
        if (src[i] === '{') {
            depth++;
        } else if (src[i] === '}') {
            depth--;
            if (depth === 0)
                return src.slice(start, i + 1);
        }
    }
    throw new AssertionError(`Unclosed method ${methodName}`);
}

function assert(condition, message = 'Assertion failed') {
    if (!condition)
        throw new AssertionError(message);
}

function assertEqual(actual, expected, message) {
    if (actual !== expected) {
        const detail = `${message ?? 'Values differ'}: expected ${String(expected)}, got ${String(actual)}`;
        throw new AssertionError(detail);
    }
}

function assertDeepEqual(actual, expected, message) {
    const actualJson = JSON.stringify(actual);
    const expectedJson = JSON.stringify(expected);
    if (actualJson !== expectedJson) {
        const detail = `${message ?? 'Objects differ'}: expected ${expectedJson}, got ${actualJson}`;
        throw new AssertionError(detail);
    }
}

function assertThrows(fn, message = 'Expected function to throw') {
    let threw = false;
    try {
        fn();
    } catch {
        threw = true;
    }
    if (!threw)
        throw new AssertionError(message);
}

function writeTextFile(path, content) {
    const file = Gio.File.new_for_path(path);
    const parent = file.get_parent();
    if (parent && !parent.query_exists(null))
        parent.make_directory_with_parents(null);

    const bytes = new TextEncoder().encode(content);
    file.replace_contents(bytes, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
}

function readTextFile(path) {
    const file = Gio.File.new_for_path(path);
    const [ok, contents] = file.load_contents(null);
    assert(ok, `Failed to read ${path}`);
    return new TextDecoder('utf-8').decode(contents);
}

function copyModule(name, tmpDir, transform = null) {
    const src = GLib.build_filenamev([REPO_ROOT, name]);
    const dest = GLib.build_filenamev([tmpDir, name]);
    if (transform) {
        writeTextFile(dest, transform(readTextFile(src)));
    } else {
        const srcFile = Gio.File.new_for_path(src);
        const destFile = Gio.File.new_for_path(dest);
        destFile.make_symbolic_link(srcFile.get_path(), null);
    }
}

function deleteRecursive(file) {
    if (!file.query_exists(null))
        return;

    const info = file.query_info(
        'standard::type',
        Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
        null);
    if (info.get_file_type() === Gio.FileType.DIRECTORY) {
        const enumerator = file.enumerate_children(
            'standard::name,standard::type',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
            null);
        let childInfo;
        while ((childInfo = enumerator.next_file(null)) !== null)
            deleteRecursive(file.get_child(childInfo.get_name()));
        enumerator.close(null);
    }
    file.delete(null);
}

function createSignalEmitter() {
    const handlers = new Map();
    let nextId = 1;
    return {
        connect(name, callback) {
            const id = nextId++;
            let list = handlers.get(name);
            if (!list) {
                list = [];
                handlers.set(name, list);
            }
            list.push({id, callback});
            return id;
        },
        connect_after(name, callback) {
            return this.connect(name, callback);
        },
        disconnect(id) {
            for (const [name, list] of handlers) {
                const idx = list.findIndex(item => item.id === id);
                if (idx >= 0) {
                    list.splice(idx, 1);
                    if (!list.length)
                        handlers.delete(name);
                    return;
                }
            }
        },
        emit(name, ...args) {
            const list = handlers.get(name);
            if (!list)
                return;
            for (const item of [...list])
                item.callback(this, ...args);
        },
        signalCount(name = null) {
            if (name !== null)
                return handlers.get(name)?.length ?? 0;
            let total = 0;
            for (const list of handlers.values())
                total += list.length;
            return total;
        },
    };
}

function createHarness() {
    const tmpDir = GLib.dir_make_tmp('dash-to-dock-tests-XXXXXX');

    writeTextFile(GLib.build_filenamev([tmpDir, 'harness-state.js']), `
export const state = {
    dockManager: null,
    main: null,
    searchController: null,
    workspace: null,
    workspaceThumbnail: null,
    dbusSession: null,
    dbusProxyFactory: null,
    settingsFactory: null,
    clutterClickGesture: null,
    textDirection: 1,
    monitorManager: null,
    stSettings: null,
    themeContext: null,
};
`);

    writeTextFile(GLib.build_filenamev([tmpDir, 'dependencies/gi.js']), `
import RealGLib from 'gi://GLib';
import RealGio from 'gi://Gio';
import RealGObject from 'gi://GObject';
import {state} from '../harness-state.js';

export {RealGLib as GLib};
export {RealGObject as GObject};

export const Atk = {
    StateType: {CHECKED: 4},
};

const Actor = RealGObject.registerClass({
    Signals: {
        'destroy': {},
        'actor-added': {},
        'actor-removed': {},
    },
}, class MockClutterActor extends RealGObject.Object {});

export const Clutter = {
    Actor,
    TextDirection: {NONE: 0, LTR: 1, RTL: 2},
    EventType: {BUTTON_PRESS: 6, BUTTON_RELEASE: 7, TOUCH_END: 12},
    ActorAlign: {FILL: 0, START: 1, CENTER: 2, END: 3},
    EVENT_PROPAGATE: false,
    EVENT_STOP: true,
    KEY_Return: 65293,
    KEY_space: 32,
    get_default_text_direction: () => state.textDirection,
    get ClickGesture() {
        return state.clutterClickGesture;
    },
};

export const Cogl = {};
export const GdkPixbuf = {};
export const Pango = {
    EllipsizeMode: {NONE: 0, START: 1, MIDDLE: 2, END: 3},
};

export const Meta = {
    WindowType: {
        NORMAL: 0,
        DOCK: 1,
        DIALOG: 2,
        MODAL_DIALOG: 3,
        TOOLBAR: 4,
        MENU: 5,
        UTILITY: 6,
        SPLASHSCREEN: 7,
        DROPDOWN_MENU: 8,
        POPUP_MENU: 9,
    },
    BackendCapabilities: {BARRIERS: 1},
    MonitorManager: {
        get: () => state.monitorManager,
    },
    CursorTracker: {
        get_for_display: () => null,
    },
    later_add: () => 1,
    later_remove: () => {},
};

export const Shell = {
    AppState: {STOPPED: 0, STARTING: 1, RUNNING: 2},
};

const MockStWidget = RealGObject.registerClass({
    Signals: {
        'repaint': {},
    },
}, class MockStWidget extends Actor {
    _init(params = {}) {
        super._init();
        Object.assign(this, params);
        this._children = [];
        this._styleClasses = new Set();
        this._style = null;
        this.clutterText = {};
    }

    add_child(child) {
        this._children.push(child);
    }

    get_children() {
        return [...this._children];
    }

    add_style_class_name(cls) {
        this._styleClasses.add(cls);
    }

    remove_style_class_name(cls) {
        this._styleClasses.delete(cls);
    }

    set_style(style) {
        this._style = style;
    }

    queue_repaint() {}

    destroy() {
        this.emit('destroy');
    }
});

export const St = {
    Side: {TOP: 0, RIGHT: 1, BOTTOM: 2, LEFT: 3},
    Bin: MockStWidget,
    Label: MockStWidget,
    DrawingArea: MockStWidget,
    Icon: MockStWidget,
    Settings: {
        get: () => state.stSettings,
    },
    ThemeContext: {
        get_for_stage: () => state.themeContext,
    },
};

export const Gio = {
    Cancellable: RealGio.Cancellable,
    DBusSignalFlags: RealGio.DBusSignalFlags,
    BusNameOwnerFlags: RealGio.BusNameOwnerFlags,
    IOErrorEnum: RealGio.IOErrorEnum,
    get DBus() {
        return {session: state.dbusSession};
    },
    DBusProxy: {
        makeProxyWrapper: iface => function (...args) {
            return state.dbusProxyFactory(iface, ...args);
        },
    },
    Settings: function (params) {
        return state.settingsFactory(params);
    },
};
`);

    writeTextFile(GLib.build_filenamev([tmpDir, 'dependencies/shell/ui.js']), `
import {state} from '../../harness-state.js';

export const Main = new Proxy({}, {
    get(_target, prop) {
        return state.main?.[prop];
    },
});

export const SearchController = new Proxy({}, {
    get(_target, prop) {
        return state.searchController?.[prop];
    },
});

export const Workspace = new Proxy({}, {
    get(_target, prop) {
        return state.workspace?.[prop];
    },
});

export const WorkspaceThumbnail = new Proxy({}, {
    get(_target, prop) {
        return state.workspaceThumbnail?.[prop];
    },
});
`);

    writeTextFile(GLib.build_filenamev([tmpDir, 'dependencies/shell/misc.js']), 'export {};\n');
    writeTextFile(
        GLib.build_filenamev([tmpDir, 'dependencies/shell/misc/signalTracker.js']),
        'export function registerDestroyableType() {}\n');
    writeTextFile(
        GLib.build_filenamev([tmpDir, 'dependencies/shell/extensions/extension.js']),
        'export {};\n');
    writeTextFile(
        GLib.build_filenamev([tmpDir, 'dependencies/shell/extensions/prefs.js']), `
export class ExtensionPreferences {}
export function gettext(s) {
    return s;
}
`);

    writeTextFile(GLib.build_filenamev([tmpDir, 'imports.js']), `
import {state} from './harness-state.js';
export * as Utils from './utils.js';

export const AppIcons = {
    updateIconAccessibleName: () => {},
};

export const Docking = {
    get DockManager() {
        return state.dockManager;
    },
};

export const DBusMenuUtils = {
    haveDBusMenu: async () => null,
};
`);

    copyModule('utils.js', tmpDir);
    // Rewrite GNOME Shell's resource URI import so dockStruts.js loads without a compositor.
    copyModule('dockStruts.js', tmpDir, content =>
        content.replace(
            'resource:///org/gnome/shell/misc/signalTracker.js',
            './dependencies/shell/misc/signalTracker.js'));
    copyModule('intellihide.js', tmpDir);
    copyModule('launcherAPI.js', tmpDir);
    copyModule('notificationsMonitor.js', tmpDir);
    copyModule('appSpread.js', tmpDir);
    copyModule('fileManager1API.js', tmpDir);
    copyModule('appIconIndicators.js', tmpDir, content =>
        content.replace('vfunc_allocate(box)', '_mockAllocate(box)'));
    copyModule('prefs.js', tmpDir, content =>
        `${content.replace(
            'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js',
            './dependencies/shell/extensions/prefs.js')}\nexport {MonitorsConfig, DockSettings};\n`);

    return tmpDir;
}

function resetState(state) {
    const monitorManager = createSignalEmitter();
    const display = {
        ...createSignalEmitter(),
        list_all_windows: () => [],
        get_focus_window: () => null,
    };
    const workspaceManager = {
        ...createSignalEmitter(),
        nWorkspaces: 1,
        get_active_workspace: () => null,
        get_workspace_by_index: () => null,
    };

    globalThis.global = {
        backend: {
            get_monitor_manager: () => monitorManager,
        },
        display,
        workspaceManager,
        workspace_manager: workspaceManager,
        stage: {},
        get_window_actors: () => [],
        log: () => {},
    };

    state.monitorManager = monitorManager;
    state.textDirection = 1;
    state.clutterClickGesture = null;
    state.stSettings = {...createSignalEmitter(), accent_color: 0};
    state.themeContext = {
        ...createSignalEmitter(),
        scaleFactor: 1,
        get_font: () => ({get_size: () => 11 * 1024, get_size_is_absolute: () => false}),
        get_accent_color: () => [{red: 53, green: 132, blue: 228, alpha: 255}],
    };
    state.dockManager = {
        settings: {
            ...createSignalEmitter(),
            dockPosition: 2,
            intellihideMode: 0,
            showIconsNotificationsCounter: true,
        },
        windowTracker: {
            ...createSignalEmitter(),
            focus_app: null,
            get_window_app: () => null,
        },
    };
    state.main = {
        layoutManager: {},
        messageTray: {
            ...createSignalEmitter(),
            getSources: () => [],
        },
        overview: {
            ...createSignalEmitter(),
            isDummy: false,
            visible: false,
            dash: {showAppsButton: {...createSignalEmitter(), checked: false}},
            searchEntry: {opacity: 255, reactive: true, clutter_text: {}},
            show() {
                this.visible = true;
                this.emit('showing');
            },
            hide() {
                this.visible = false;
                this.emit('hidden');
            },
            shouldToggleByCornerOrButton: () => true,
        },
        panel: {statusArea: {}},
        activateWindow: () => {},
    };
    state.searchController = {
        SearchController: class MockSearchController {},
    };
    state.workspace = {
        Workspace: class MockWorkspace {
            _isOverviewWindow() {
                return true;
            }
        },
    };
    state.workspaceThumbnail = {
        WorkspaceThumbnail: class MockWorkspaceThumbnail {
            _isOverviewWindow() {
                return true;
            }
        },
    };
    state.dbusSession = {
        signal_subscribe: () => 1,
        signal_unsubscribe: () => {},
        own_name: () => 1,
        unown_name: () => {},
    };
    state.dbusProxyFactory = () => ({
        ...createSignalEmitter(),
        get_cached_property_names: () => [],
        OpenWindowsWithLocations: null,
    });
    state.settingsFactory = () => ({
        ...createSignalEmitter(),
        get_boolean: () => true,
    });
}

const DestroyableObject = GObject.registerClass({
    Signals: {
        'destroy': {},
        'ping': {param_types: [GObject.TYPE_INT]},
    },
}, class TestDestroyableObject extends GObject.Object {});

const MockNotification = GObject.registerClass({
    Properties: {
        'acknowledged': GObject.ParamSpec.boolean(
            'acknowledged', 'acknowledged', 'acknowledged',
            GObject.ParamFlags.READWRITE,
            false),
    },
    Signals: {
        'destroy': {},
    },
}, class TestMockNotification extends GObject.Object {
    constructor(source, resident = false, acknowledged = false) {
        super({acknowledged});
        this.source = source;
        this.resident = resident;
    }
});

function validateSettingsUiXml(xml) {
    const tokenRe = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|<[^>]+>|[^<]+/g;
    const tagStack = [];
    const ids = new Set();
    let rootTag = null;
    let match;

    while ((match = tokenRe.exec(xml)) !== null) {
        const [token] = match;
        if (token.startsWith('<!--') || token.startsWith('<?') || token.startsWith('<![CDATA['))
            continue;
        if (!token.startsWith('<'))
            continue;

        if (token.startsWith('</')) {
            const closeMatch = /^<\/\s*([A-Za-z_][\w:.-]*)\s*>$/.exec(token);
            assert(closeMatch, `Malformed closing tag: ${token}`);
            const [, name] = closeMatch;
            const top = tagStack.pop();
            assert(top && top.name === name, `Mismatched closing tag </${name}>`);
            if (name === 'child') {
                assert(
                    top.directObjects <= 1,
                    `<child> contains ${top.directObjects} direct <object> elements (max 1)`);
            }
            continue;
        }

        const selfClosing = token.endsWith('/>');
        const inner = token.slice(1, selfClosing ? -2 : -1);
        const openMatch = /^([A-Za-z_][\w:.-]*)(?:\s([\s\S]*))?$/.exec(inner);
        assert(openMatch, `Malformed opening tag: ${token}`);
        const [, name] = openMatch;
        const attrText = openMatch[2] ?? '';

        if (!rootTag)
            rootTag = name;

        const parent = tagStack.length ? tagStack[tagStack.length - 1] : null;
        if (name === 'object' && parent && parent.name === 'child')
            parent.directObjects++;

        if (name === 'object') {
            const idMatch = /(?:^|\s)id\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(attrText);
            if (idMatch) {
                const id = idMatch[1] ?? idMatch[2];
                assert(!ids.has(id), `Duplicate object id '${id}' in Settings.ui`);
                ids.add(id);
            }
        }

        if (!selfClosing)
            tagStack.push({name, directObjects: 0});
    }

    assertEqual(tagStack.length, 0, `Unclosed XML tags remaining: ${tagStack.map(t => t.name).join(', ')}`);
    assertEqual(rootTag, 'interface', 'Settings.ui root element must be <interface>');
    return ids;
}

function createTests(modules, state, tmpDir) {
    const {
        Utils,
        DockStruts,
        Intellihide,
        LauncherAPI,
        NotificationsMonitor,
        AppSpread,
        FileManager1API,
        AppIconIndicators,
    } = modules;

    const tests = [];
    const add = (name, fn) => tests.push({name, fn});

    add('schema: loads compiled schema, keys, defaults, and enums', () => {
        const defaultSource = Gio.SettingsSchemaSource.get_default();
        const source = Gio.SettingsSchemaSource.new_from_directory(SCHEMA_DIR, defaultSource, false);
        const schema = source.lookup(SCHEMA_ID, false);
        assert(schema !== null, `Schema ${SCHEMA_ID} not found in ${SCHEMA_DIR}`);

        const expectedTypes = {
            'dock-position': 's',
            'click-action': 's',
            'shift-click-action': 's',
            'middle-click-action': 's',
            'shift-middle-click-action': 's',
            'scroll-action': 's',
            'running-indicator-style': 's',
            'transparency-mode': 's',
            'intellihide-mode': 's',
            'dash-max-icon-size': 'i',
            'intellihide': 'b',
            'autohide': 'b',
            'dock-fixed': 'b',
            'extend-height': 'b',
            'background-opacity': 'd',
            'shortcut': 'as',
        };
        for (const [keyName, expectedType] of Object.entries(expectedTypes)) {
            assert(schema.has_key(keyName), `Missing schema key '${keyName}'`);
            const key = schema.get_key(keyName);
            assertEqual(key.get_value_type().dup_string(), expectedType, `Key '${keyName}' type`);
        }

        const backend = Gio.memory_settings_backend_new();
        const settings = Gio.Settings.new_full(schema, backend, null);
        assertEqual(settings.get_string('dock-position'), 'BOTTOM', 'Default dock-position');
        assertEqual(settings.get_int('dash-max-icon-size'), 48, 'Default dash-max-icon-size');
        assertEqual(settings.get_boolean('intellihide'), true, 'Default intellihide');
        assertEqual(settings.get_boolean('autohide'), true, 'Default autohide');
        assertEqual(settings.get_boolean('dock-fixed'), false, 'Default dock-fixed');
        assertEqual(settings.get_boolean('extend-height'), false, 'Default extend-height');
        assertEqual(settings.get_string('transparency-mode'), 'DEFAULT', 'Default transparency-mode');
        assertEqual(
            settings.get_string('intellihide-mode'),
            'FOCUS_APPLICATION_WINDOWS',
            'Default intellihide-mode');

        const verifyEnum = (keyName, entries) => {
            const range = schema.get_key(keyName).get_range();
            const [kind, valuesVariant] = range.deep_unpack();
            assertEqual(kind, 'enum', `${keyName} should be enum`);
            const nicks = valuesVariant.deep_unpack();
            for (const [nick, numericValue] of entries) {
                assert(nicks.includes(nick), `${keyName} missing enum nick '${nick}'`);
                assert(settings.set_enum(keyName, numericValue), `${keyName} rejected value ${numericValue}`);
                assertEqual(settings.get_string(keyName), nick, `${keyName} value ${numericValue}`);
            }
        };

        verifyEnum('click-action', [
            ['skip', 0],
            ['cycle-windows', 3],
            ['quit', 11],
        ]);
        verifyEnum('running-indicator-style', [
            ['DEFAULT', 0],
            ['DOTS', 1],
            ['BINARY', 8],
            ['DOT', 9],
        ]);
        verifyEnum('transparency-mode', [
            ['DEFAULT', 0],
            ['FIXED', 1],
            ['DYNAMIC', 3],
        ]);
        verifyEnum('intellihide-mode', [
            ['ALL_WINDOWS', 0],
            ['FOCUS_APPLICATION_WINDOWS', 1],
            ['MAXIMIZED_WINDOWS', 2],
            ['ALWAYS_ON_TOP', 3],
        ]);
        verifyEnum('dock-position', [
            ['TOP', 0],
            ['RIGHT', 1],
            ['BOTTOM', 2],
            ['LEFT', 3],
        ]);
    });

    add('utils: GlobalSignalsHandler connect, block/unblock, label remove, destroy cleanup', () => {
        const parent = new DestroyableObject();
        const target = new DestroyableObject();
        const other = new DestroyableObject();
        const handler = new Utils.GlobalSignalsHandler(parent);
        const label = Symbol('group');

        const events = [];
        handler.addWithLabel(label, target, 'ping', (_obj, val) => events.push(`label:${val}`));
        handler.add(other, 'ping', (_obj, val) => events.push(`other:${val}`));

        target.emit('ping', 1);
        handler.blockWithLabel(label);
        target.emit('ping', 2);
        other.emit('ping', 3);
        handler.unblockWithLabel(label);
        target.emit('ping', 4);
        assertDeepEqual(events, ['label:1', 'other:3', 'label:4'], 'Block/unblock filtering');

        handler.removeWithLabel(label);
        target.emit('ping', 5);
        assertDeepEqual(events, ['label:1', 'other:3', 'label:4'], 'removeWithLabel disconnects');

        const autoTarget = new DestroyableObject();
        let autoCalls = 0;
        handler.add(autoTarget, 'ping', () => autoCalls++);
        autoTarget.emit('ping', 1);
        autoTarget.emit('destroy');
        const genericStorage = handler._storage[Object.getOwnPropertySymbols(handler._storage)[0]];
        assertEqual(
            genericStorage.some(item => item[0] === autoTarget),
            false,
            'Target removed from storage on destroy');
        assertEqual(handler._destroyHandlersIds.has(autoTarget), false, 'Destroy monitor removed');
        assertEqual(autoCalls, 1, 'Auto-disconnect tracked before destroy');

        const explicitDestroyTarget = new DestroyableObject();
        let explicitCalls = 0;
        handler.add(explicitDestroyTarget, 'ping', () => explicitCalls++);
        handler.add(explicitDestroyTarget, 'destroy', () => {});
        explicitDestroyTarget.emit('ping', 1);
        explicitDestroyTarget.emit('destroy');
        explicitDestroyTarget.emit('ping', 2);
        assertEqual(explicitCalls, 1, 'Explicit destroy handler disconnects target signals');

        parent.emit('destroy');
        other.emit('ping', 6);
        assertDeepEqual(events, ['label:1', 'other:3', 'label:4'], 'Auto-cleanup on parent destroy');
    });

    add('utils: InjectionsHandler & PropertyInjectionsHandler restore originals', () => {
        const obj = {
            value: 10,
            greet(name) {
                return `hello ${name}`;
            },
        };
        const methods = new Utils.InjectionsHandler();
        methods.add(obj, 'greet', (orig, name) => `${orig.call(obj, name)}!`);
        assertEqual(obj.greet('world'), 'hello world!', 'Method injection applied');
        methods.destroy();
        assertEqual(obj.greet('world'), 'hello world', 'Method injection restored');

        let backed = 42;
        const props = new Utils.PropertyInjectionsHandler();
        props.add(obj, 'value', {
            get: () => backed,
            set: v => {
                backed = v * 2;
            },
        });
        assertEqual(obj.value, 42, 'Accessor getter injected');
        obj.value = 5;
        assertEqual(obj.value, 10, 'Accessor setter injected');
        props.destroy();
        assertEqual(obj.value, 10, 'Original data property restored');

        const addedProps = new Utils.PropertyInjectionsHandler(null, {allowNewProperty: true});
        addedProps.add(obj, 'extra', {value: 'temp'});
        assertEqual(obj.extra, 'temp', 'New property injected');
        addedProps.destroy();
        assertEqual('extra' in obj, false, 'New property deleted on destroy');
    });

    add('utils: ColorUtils RGBtoHSV / HSVtoRGB non-negative hue and round-trip', () => {
        const samples = [
            {r: 255, g: 20, b: 120},
            {r: 255, g: 0, b: 0},
            {r: 0, g: 255, b: 0},
            {r: 0, g: 0, b: 255},
            {r: 0, g: 0, b: 0},
            {r: 255, g: 255, b: 255},
        ];
        for (const rgb of samples) {
            const hsv = Utils.ColorUtils.RGBtoHSV(rgb.r, rgb.g, rgb.b);
            assert(hsv.h >= 0 && hsv.h <= 1, `Hue out of [0,1] for ${JSON.stringify(rgb)}: ${hsv.h}`);
            assert(hsv.s >= 0 && hsv.s <= 1, 'Saturation out of [0,1]');
            assert(hsv.v >= 0 && hsv.v <= 1, 'Value out of [0,1]');
            const back = Utils.ColorUtils.HSVtoRGB(hsv);
            assertDeepEqual(back, rgb, `Round-trip failed for ${JSON.stringify(rgb)}`);
        }
        assertEqual(Utils.ColorUtils.ColorLuminance(100, 100, 100, 0), '#646464', 'ColorLuminance identity');
    });

    add('utils: shellWindowsCompare handles sticky null-workspace windows', () => {
        const activeWs = {id: 1};
        globalThis.global.workspaceManager.get_active_workspace = () => activeWs;

        const sticky = {
            get_workspace: () => null,
            located_on_workspace: ws => ws === activeWs,
            showing_on_its_workspace: () => true,
            get_user_time: () => 10,
        };
        const offWs = {
            get_workspace: () => ({id: 2}),
            located_on_workspace: () => false,
            showing_on_its_workspace: () => true,
            get_user_time: () => 999,
        };

        assertEqual(Utils.shellWindowsCompare(sticky, offWs), -1, 'Sticky window sorts before off-workspace');
        assertEqual(Utils.shellWindowsCompare(offWs, sticky), 1, 'Off-workspace sorts after sticky');
    });

    add('utils: splitHandler and CancellableChild propagation', () => {
        const calls = [];
        const [onA, onB] = Utils.splitHandler((obj, a, b) => calls.push([obj, a, b]));
        const source = {name: 'src'};
        onA(source, 'first');
        assertEqual(calls.length, 0, 'Waits for all values');
        onB(source, 2);
        assertDeepEqual(calls, [[source, 'first', 2]], 'Invokes with latest values');
        onA(source, 'updated');
        assertDeepEqual(calls[1], [source, 'updated', 2], 'Retains prior value for other arg');

        const parent = new Gio.Cancellable();
        const child = new Utils.CancellableChild(parent);
        assertEqual(child.is_cancelled(), false, 'Child initially active');
        parent.cancel();
        assertEqual(child.is_cancelled(), true, 'Parent cancel propagates to child');

        const preCancelled = new Gio.Cancellable();
        preCancelled.cancel();
        const childOfCancelled = new Utils.CancellableChild(preCancelled);
        assertEqual(childOfCancelled.is_cancelled(), true, 'Already-cancelled parent cancels child');
    });

    add('dockStruts: publishes frozen extents, deduplicates, emits updated, cleans up', () => {
        const manager = new DockStruts.StrutsManager();
        const struts = state.main.layoutManager.dashToDockStruts;
        assert(struts, 'Publishes Main.layoutManager.dashToDockStruts');

        const updates = [];
        let destroyed = false;
        struts.connect('updated', (_obj, index) => updates.push(index));
        struts.connect('destroy', () => {
            destroyed = true;
        });

        const extent = {side: 2, x: 0, y: 1000, width: 1920, height: 80, affectsStruts: false};
        manager.setMonitorExtent(0, extent);
        manager.setMonitorExtent(0, {...extent});
        assertDeepEqual(updates, [0], 'Deduplicates identical extents');
        assert(Object.isFrozen(struts.monitors), 'Snapshot map is frozen');
        assert(Object.isFrozen(struts.monitors[0]), 'Nested extent is frozen');
        assertThrows(() => {
            struts.monitors[0].height = 999;
        }, 'Mutating frozen extent throws');

        manager.setMonitorExtent(0, {...extent, height: 90});
        assertDeepEqual(updates, [0, 0], 'Emits updated when extent changes');

        manager.destroy();
        assertEqual(destroyed, true, 'Emits destroy on cleanup');
        assertEqual(state.main.layoutManager.dashToDockStruts, undefined, 'Removes global reference');
    });

    add('intellihide: sticky null-workspace overlap & no duplicate signals when disabled', () => {
        const activeWs = {id: 1};
        globalThis.global.workspace_manager.get_active_workspace = () => activeWs;

        const createWindowActor = metaWin => {
            const emitter = createSignalEmitter();
            let connectCalls = 0;
            const origConnect = emitter.connect.bind(emitter);
            emitter.connect = (sig, cb) => {
                connectCalls++;
                return origConnect(sig, cb);
            };
            emitter.get_meta_window = () => metaWin;
            emitter.getConnectCalls = () => connectCalls;
            return emitter;
        };

        const stickyMeta = {
            get_gtk_application_id: () => 'org.test.Sticky',
            is_skip_taskbar: () => false,
            get_wm_class: () => 'Sticky',
            get_window_type: () => 0,
            get_monitor: () => 0,
            get_workspace: () => null,
            located_on_workspace: ws => ws === activeWs,
            showing_on_its_workspace: () => true,
            get_frame_rect: () => ({x: 0, y: 980, width: 400, height: 100}),
            maximized_vertically: false,
            maximized_horizontally: false,
            fullscreen: false,
            is_above: () => false,
        };
        const stickyActor = createWindowActor(stickyMeta);
        stickyMeta.get_compositor_private = () => stickyActor;

        const ih = new Intellihide.Intellihide(0);
        ih._windowCreated(globalThis.global.display, stickyMeta);
        assertEqual(ih._trackedWindows.size, 0, 'Disabled _windowCreated tracks zero windows');
        assertEqual(stickyActor.getConnectCalls(), 0, 'Disabled _windowCreated attaches zero signals');

        globalThis.global.get_window_actors = () => [stickyActor];
        ih.updateTargetBox({x1: 0, y1: 1000, x2: 100, y2: 1080});
        const statusEvents = [];
        ih.connect('status-changed', (_obj, status) => statusEvents.push(status));

        ih.enable();
        assertEqual(ih._trackedWindows.size, 1, 'enable() attaches signals once');
        assertEqual(stickyActor.getConnectCalls(), 2, 'Attaches allocation and destroy signals');
        assertEqual(ih.getOverlapStatus(), true, 'Sticky null-workspace window triggers overlap');
        assertDeepEqual(statusEvents, [1], 'Emits status-changed with TRUE');

        ih.enable();
        assertEqual(ih._trackedWindows.size, 1, 'Repeated enable() does not duplicate tracked windows');
        assertEqual(stickyActor.getConnectCalls(), 2, 'Repeated enable() does not duplicate handlers');

        ih.destroy();
        assertEqual(ih._trackedWindows.size, 0, 'destroy() clears tracked windows');
    });

    add('launcherAPI: source stacking, sender rollback, and prototype-pollution rejection', () => {
        let unsubscribed = 0;
        let unowned = 0;
        let nextSubId = 10;
        state.dbusSession = {
            signal_subscribe: () => nextSubId++,
            signal_unsubscribe: () => unsubscribed++,
            own_name: () => 99,
            unown_name: () => unowned++,
        };

        const model = new LauncherAPI.LauncherEntryRemoteModel();
        const entry = model.lookupById('app.desktop');
        const snapshots = [];
        entry.connect(
            ['count-changed', 'progress-changed', 'urgent-changed'],
            e => snapshots.push({count: e.count, progress: e.progress, urgent: e.urgent}));

        const origConnect = entry.connect;
        model._onUpdate(':1.10', 'application://app.desktop', {
            count: new GLib.Variant('x', 3),
            progress: new GLib.Variant('d', 0.5),
            urgent: new GLib.Variant('b', true),
            ['__proto__']: new GLib.Variant('s', 'polluted'),
            connect: new GLib.Variant('s', 'clobbered'),
            maliciousKey: new GLib.Variant('s', 'evil'),
        });
        assertEqual(entry.count, 3, 'First sender updates count');
        assertEqual(entry.progress, 0.5, 'First sender updates progress');
        assertEqual(entry.urgent, true, 'First sender updates urgent');
        assertEqual(entry.connect, origConnect, 'Rejects connect key override');
        assertEqual('maliciousKey' in entry, false, 'Rejects unknown key');
        assertEqual({}.polluted, undefined, 'Does not pollute Object.prototype');

        model._onUpdate(':1.20', 'application://app.desktop', {
            count: new GLib.Variant('x', 7),
            urgent: new GLib.Variant('b', false),
        });
        assertEqual(entry.count, 7, 'Second sender takes top of stack');
        assertEqual(entry.urgent, false, 'Second sender overrides urgent');

        model._onDBusNameChange(':1.20', '');
        assertEqual(entry.count, 3, 'Rolls back count to first sender');
        assertEqual(entry.urgent, true, 'Rolls back urgent to first sender');

        model._onDBusNameChange(':1.10', ':1.30');
        assertEqual(entry.count, 3, 'Owner transfer preserves state');
        model._onDBusNameChange(':1.30', '');
        assertEqual(entry.count, 0, 'Final sender exit rolls back to default count');
        assertEqual(entry.progress, 0, 'Final sender exit rolls back to default progress');
        assertEqual(entry.urgent, false, 'Final sender exit rolls back to default urgent');
        assert(snapshots.length >= 4, 'Emits change callbacks across stack transitions');

        model.destroy();
        assertEqual(unsubscribed, 2, 'Unsubscribes D-Bus signals on destroy');
        assertEqual(unowned, 1, 'Releases owned bus name on destroy');
    });

    add('notificationsMonitor: counts, resident acknowledged transitions, state-changed ordering', () => {
        const desktopSettings = {
            ...createSignalEmitter(),
            showBanners: true,
            get_boolean(key) {
                return key === 'show-banners' ? this.showBanners : false;
            },
            setShowBanners(val) {
                this.showBanners = val;
                this.emit('changed::show-banners');
            },
        };
        state.settingsFactory = () => desktopSettings;

        const source = {
            ...createSignalEmitter(),
            app: {id: 'mail.desktop'},
            notifications: [],
        };
        source.notifications.push(
            new MockNotification(source, false, false),
            new MockNotification(source, true, true));

        state.main.messageTray = {
            ...createSignalEmitter(),
            getSources: () => [source],
        };

        const monitor = new NotificationsMonitor.NotificationsMonitor();
        assertEqual(monitor.getAppNotificationsCount('mail.desktop'), 1, 'Skips acknowledged resident');

        const [, resident] = source.notifications;
        resident.acknowledged = false;
        assertEqual(
            monitor.getAppNotificationsCount('mail.desktop'),
            2,
            'Counts resident after acknowledged true -> false');

        resident.acknowledged = true;
        assertEqual(
            monitor.getAppNotificationsCount('mail.desktop'),
            1,
            'Drops resident after acknowledged false -> true');

        const observedOnStateChange = [];
        monitor.connect('state-changed', () => {
            observedOnStateChange.push({
                enabled: monitor.enabled,
                count: monitor.getAppNotificationsCount('mail.desktop'),
            });
        });

        desktopSettings.setShowBanners(false);
        assertDeepEqual(
            observedOnStateChange[0],
            {enabled: false, count: 0},
            'state-changed fires after counts are cleared');

        desktopSettings.setShowBanners(true);
        assertDeepEqual(
            observedOnStateChange[1],
            {enabled: true, count: 1},
            'state-changed fires after counts are recomputed');

        monitor.destroy();
        assertEqual(monitor.getAppNotificationsCount('mail.desktop'), 0, 'Returns 0 after destroy');
    });

    add('appSpread: handles absent _activitiesClickGesture and GNOME 51 input interceptor', () => {
        const interceptorCalls = [];
        class MockActivitiesButton {
            constructor() {
                this.removedClasses = [];
                this.addedClasses = [];
                this.removedActions = [];
            }

            remove_style_pseudo_class(cls) {
                this.removedClasses.push(cls);
            }

            add_style_pseudo_class(cls) {
                this.addedClasses.push(cls);
            }

            remove_accessible_state() {}

            add_accessible_state() {}

            remove_action_by_name(name) {
                this.removedActions.push(name);
            }

            _toggleAction() {
                return false;
            }
        }
        const activitiesButton = new MockActivitiesButton();
        state.main.panel.statusArea = {activities: activitiesButton};
        state.main.overview.searchEntry = {
            opacity: 200,
            reactive: true,
            clutter_text: {
                set_input_interceptor: target => interceptorCalls.push(target),
            },
        };

        const app = {
            ...createSignalEmitter(),
            get_windows: () => [{id: 1}, {id: 2}],
        };

        const spread = new AppSpread.AppSpread();
        assertEqual(spread.supported, true, 'AppSpread is supported');
        spread._showAppSpread(app);
        assertEqual(spread.isInAppSpread, true, 'Entered app spread');
        assertEqual(state.main.overview.searchEntry.opacity, 0, 'Hides searchEntry');
        assertEqual(state.main.overview.searchEntry.reactive, false, 'Disables searchEntry reactivity');
        assertDeepEqual(
            interceptorCalls,
            [null, null],
            'Detaches input interceptor immediately and on overview showing');

        spread._hideAppSpread();
        assertEqual(spread.isInAppSpread, false, 'Exited app spread');
        assertEqual(state.main.overview.searchEntry.opacity, 200, 'Restores searchEntry opacity');
        assertEqual(state.main.overview.searchEntry.reactive, true, 'Restores searchEntry reactivity');
        assertEqual(
            interceptorCalls[interceptorCalls.length - 1],
            globalThis.global.stage,
            'Restores input interceptor when overview is visible');
        assert(
            activitiesButton.removedActions.includes('dock-app-spread-restore'),
            'Removes restore action on exit');

        interceptorCalls.length = 0;
        state.main.overview.visible = false;
        spread._showAppSpread(app);
        state.main.overview.visible = false;
        spread._hideAppSpread();
        assertEqual(
            interceptorCalls.includes(globalThis.global.stage),
            false,
            'Does not restore input interceptor when overview is hidden');
        spread.destroy();
    });

    add('fileManager1API: null OpenWindowsWithLocations & unmanaged signal deduplication', () => {
        const win = {
            ...createSignalEmitter(),
            get_gtk_window_object_path: () => '/org/gnome/Nautilus/window/1',
            foreach_transient: () => {},
        };
        globalThis.global.display.list_all_windows = () => [win];

        const proxy = {
            ...createSignalEmitter(),
            cachedNames: ['OpenWindowsWithLocations'],
            get_cached_property_names() {
                return this.cachedNames;
            },
            OpenWindowsWithLocations: null,
        };
        let initCallback = null;
        state.dbusProxyFactory = (_iface, _bus, _name, _path, callback) => {
            initCallback = callback;
            return proxy;
        };

        const client = new FileManager1API.FileManager1Client();
        initCallback(proxy, null);
        assertDeepEqual(
            client.getWindows('/home/user'),
            [],
            'Null OpenWindowsWithLocations yields no windows');

        proxy.OpenWindowsWithLocations = {
            '/org/gnome/Nautilus/window/1': [
                '/home/user',
                '/home/user/docs',
                '/home/user',
            ],
        };
        let changedEvents = 0;
        client.connect('windows-changed', () => changedEvents++);
        client._updateFromPaths();

        assertEqual(win.signalCount('unmanaged'), 1, 'Deduplicates unmanaged signal across tabs');
        assertDeepEqual(client.getWindows('/home/user'), [win], 'Tracks window for root location');
        assertEqual(changedEvents, 1, 'Emits windows-changed on populate');

        win.emit('unmanaged');
        assertDeepEqual(
            client.getWindows('/home/user'),
            [],
            'Removes window from all locations on unmanaged');
        assertEqual(changedEvents, 2, 'Emits windows-changed once on unmanaged');
        client.destroy();
        assertDeepEqual(client.getWindows('/home/user'), [], 'destroy() clears location map');
    });

    add('ui: Settings.ui XML well-formed and prefs.js object IDs resolve', () => {
        const settingsUiPath = GLib.build_filenamev([REPO_ROOT, 'Settings.ui']);
        const prefsPath = GLib.build_filenamev([REPO_ROOT, 'prefs.js']);
        const xml = readTextFile(settingsUiPath);
        const prefsSource = readTextFile(prefsPath);

        const ids = validateSettingsUiXml(xml);
        const idRe = /\.get_object\(\s*['"]([^'"]+)['"]\s*\)/g;
        const missingIds = new Set();
        let match;
        while ((match = idRe.exec(prefsSource)) !== null) {
            if (!ids.has(match[1]))
                missingIds.add(match[1]);
        }
        const missingList = [...missingIds];
        assertDeepEqual(
            missingList,
            [],
            `Missing Settings.ui IDs referenced by prefs.js: ${missingList.join(', ')}`);
    });

    add('ui: Gtk.Builder instantiates Settings.ui', async () => {
        const gtkRuntime = await getGtkRuntime();
        if (!gtkRuntime.available)
            skipTest(gtkRuntime.reason);

        const {Gtk, NoopBuilderScope} = gtkRuntime;
        const settingsUiPath = GLib.build_filenamev([REPO_ROOT, 'Settings.ui']);
        const builder = new Gtk.Builder();
        builder.set_scope(new NoopBuilderScope());
        builder.add_from_file(settingsUiPath);
        assert(builder !== null, 'Gtk.Builder instantiated Settings.ui');
    });

    add('appIconIndicators: UnityIndicator keeps progress in DND and guards remoteModel', () => {
        const remoteModel = new LauncherAPI.LauncherEntryRemoteModel();
        const desktopSettings = {
            ...createSignalEmitter(),
            showBanners: false,
            get_boolean(key) {
                return key === 'show-banners' ? this.showBanners : false;
            },
            setShowBanners(val) {
                this.showBanners = val;
                this.emit('changed::show-banners');
            },
        };
        state.settingsFactory = () => desktopSettings;
        const notificationsMonitor = new NotificationsMonitor.NotificationsMonitor();
        assertEqual(notificationsMonitor.dndMode, true, 'Starts in DND mode');

        const dockSettings = {
            ...createSignalEmitter(),
            applyCustomTheme: false,
            runningIndicatorStyle: 0,
            showIconsEmblems: true,
            showIconsNotificationsCounter: true,
            applicationCounterOverridesNotifications: true,
            get_default_value: () => new GLib.Variant('i', 48),
        };
        const dockManagerInstance = {
            remoteModel,
            notificationsMonitor,
        };
        state.dockManager = {
            settings: dockSettings,
            getDefault: () => dockManagerInstance,
        };

        const iconContainer = new TestIconContainer();

        const source = {
            ...createSignalEmitter(),
            app: {id: 'downloader.desktop', get_name: () => 'Downloader'},
            icon: {iconSize: 48, set_opacity() {}},
            iconContainer,
            _dot: {show() {}, hide() {}},
            urgent: false,
            updating: false,
            running: true,
            focused: false,
            windowsCount: 1,
            add_style_class_name() {},
            remove_style_class_name() {},
            get_theme_node: () => ({lookup_double: () => [false, 0]}),
        };

        remoteModel._onUpdate(':1.50', 'application://downloader.desktop', {
            count: new GLib.Variant('x', 5),
            'count-visible': new GLib.Variant('b', true),
            progress: new GLib.Variant('d', 0.42),
            'progress-visible': new GLib.Variant('b', true),
            urgent: new GLib.Variant('b', true),
        });

        const indicator = new AppIconIndicators.AppIconIndicator(source);
        const unity = indicator._indicators.find(i => i instanceof AppIconIndicators.UnityIndicator);
        assert(unity !== undefined, 'UnityIndicator is created during DND');
        assertEqual(unity.progress, 0.42, 'Progress bar stays active during DND');
        assertEqual(unity.notificationsCount, 0, 'Unread counter is muted during DND');
        assertEqual(source.urgent, false, 'Urgency is muted during DND');

        desktopSettings.setShowBanners(true);
        assertEqual(unity.notificationsCount, 5, 'Unread counter restores when leaving DND');
        assertEqual(source.urgent, true, 'Urgency restores when leaving DND');

        // P2-05: badge text updates dynamically on iconContainer size changes without duplicating signals
        remoteModel._onUpdate(':1.50', 'application://downloader.desktop', {
            count: new GLib.Variant('x', 321),
            'count-visible': new GLib.Variant('b', true),
            progress: new GLib.Variant('d', 0.42),
            'progress-visible': new GLib.Variant('b', true),
            urgent: new GLib.Variant('b', false),
        });
        assertEqual(unity._notificationBadgeBin.child.text, '321', '48px shows full count 321');
        const initialBadgeBin = unity._notificationBadgeBin;
        const badgeSignalKey = AppIconIndicators.UnityIndicator.notificationBadgeSignals;
        const initialSubCount = unity._signalsHandler._storage[badgeSignalKey].length;

        source.icon.iconSize = 24;
        iconContainer.notify('size');
        assertEqual(unity._notificationBadgeBin.child.text, '99+', '24px collapses 321 to 99+');
        assertEqual(unity._notificationBadgeBin, initialBadgeBin, 'Reuses existing badge widget');
        assertEqual(
            unity._signalsHandler._storage[badgeSignalKey].length,
            initialSubCount,
            'Does not duplicate badge subscriptions on resize');

        source.icon.iconSize = 64;
        iconContainer.notify('size');
        assertEqual(unity._notificationBadgeBin.child.text, '321', '64px restores full count 321');

        // Exact boundary checks: 32/33 px and 99/100 notifications
        source.icon.iconSize = 32;
        remoteModel._onUpdate(':1.50', 'application://downloader.desktop', {
            count: new GLib.Variant('x', 99),
            'count-visible': new GLib.Variant('b', true),
        });
        assertEqual(unity._notificationBadgeBin.child.text, '99', '32px with 99 stays 99');

        remoteModel._onUpdate(':1.50', 'application://downloader.desktop', {
            count: new GLib.Variant('x', 100),
            'count-visible': new GLib.Variant('b', true),
        });
        assertEqual(unity._notificationBadgeBin.child.text, '99+', '32px with 100 becomes 99+');

        source.icon.iconSize = 33;
        iconContainer.notify('size');
        assertEqual(unity._notificationBadgeBin.child.text, '100', '33px with 100 restores 100');

        desktopSettings.setShowBanners(false);
        assertEqual(unity._notificationBadgeBin, null, 'DND destroys badge and removes signals');
        indicator.destroy();

        dockManagerInstance.remoteModel = undefined;
        const safeIndicator = new AppIconIndicators.AppIconIndicator(source);
        assertEqual(
            safeIndicator._indicators.some(i => i instanceof AppIconIndicators.UnityIndicator),
            false,
            'Skips UnityIndicator safely if remoteModel is unavailable');
        safeIndicator.destroy();
        notificationsMonitor.destroy();
        remoteModel.destroy();
    });

    add('docking: Ctrl+Alt+Tab switches overview group without hiding overview', () => {
        const dockingSrc = readTextFile(GLib.build_filenamev([REPO_ROOT, 'docking.js']));
        const onShowAppsCode = extractMethodSource(dockingSrc, '_onShowAppsButtonToggled');
        const prepStart = dockingSrc.indexOf('_prepareMainDash()');
        const methodInjStart = dockingSrc.indexOf(
            'this._methodInjections.addWithLabel(Labels.MAIN_DASH, [', prepStart);
        const vfuncAlloc = dockingSrc.indexOf(
            'this._vfuncInjections.addWithLabel(Labels.MAIN_DASH, Workspace.WorkspaceBackground.prototype',
            prepStart);
        const methodInjBlock = dockingSrc.slice(methodInjStart, vfuncAlloc);

        const runCtrlAltTabCase = withFocusGroup => {
            const Labels = {MAIN_DASH: Symbol('main-dash')};
            const OverviewControls = {
                ControlsState: {HIDDEN: 0, WINDOW_PICKER: 1, APP_GRID: 2},
            };
            const St = {DirectionType: {TAB_FORWARD: 0}};
            const calls = {
                overviewHide: 0,
                controlsToggled: 0,
                fadeAndDestroy: 0,
                focusGroupCalls: 0,
                focusedActor: null,
            };

            class SwitcherPopupBase {
                constructor(items) {
                    this._items = items;
                    this._selectedIndex = 0;
                }

                fadeAndDestroy() {
                    calls.fadeAndDestroy++;
                }

                _finish() {
                    this.fadeAndDestroy();
                }
            }
            const SwitcherPopup = {SwitcherPopup: SwitcherPopupBase};

            class CtrlAltTabManager {
                focusGroup(item, timestamp) {
                    calls.focusGroupCalls++;
                    if (item.focusCallback)
                        item.focusCallback(timestamp);
                }
            }

            const ctrlAltTabManager = withFocusGroup
                ? new CtrlAltTabManager()
                : {
                    _legacyFocus(item, timestamp) {
                        calls.focusGroupCalls++;
                        item.focusCallback?.(timestamp);
                    },
                };
            const origFocusGroup = withFocusGroup ? CtrlAltTabManager.prototype.focusGroup : null;
            const origSwitcherFinish = SwitcherPopupBase.prototype._finish;

            let showAppsChecked = false;
            const showAppsButton = {
                _fromDesktop: false,
                get checked() {
                    return showAppsChecked;
                },
                set checked(val) {
                    showAppsChecked = val;
                    dockManager._onShowAppsButtonToggled(showAppsButton);
                },
            };

            const Main = {
                overview: {
                    visible: false,
                    state: OverviewControls.ControlsState.HIDDEN,
                    show(s) {
                        this.visible = true;
                        this.state = s;
                    },
                    hide() {
                        calls.overviewHide++;
                        this.visible = false;
                        this.state = OverviewControls.ControlsState.HIDDEN;
                    },
                },
                ctrlAltTabManager,
            };

            const DockManagerClass = new Function(
                'Main', 'OverviewControls',
                `return class MockDockManager {
                    constructor(injections, button, stats) {
                        this._methodInjections = injections;
                        this.mainDock = {dash: {showAppsButton: button}};
                        this.overviewControls = {
                            _onShowAppsButtonToggled: () => {
                                stats.controlsToggled++;
                                Main.overview.state = this.mainDock.dash.showAppsButton.checked
                                    ? OverviewControls.ControlsState.APP_GRID
                                    : OverviewControls.ControlsState.WINDOW_PICKER;
                            },
                        };
                        this.searchController = {_setSearchActive: () => {}};
                    }
                    ${onShowAppsCode}
                };`
            )(Main, OverviewControls);

            const dockManager = new DockManagerClass(
                new Utils.InjectionsHandler(), showAppsButton, calls);
            const DockManager = {getDefault: () => dockManager};
            const ControlsManagerLayout = {
                prototype: {
                    _computeWorkspacesBoxForState() {},
                    _getAppDisplayBoxForState() {},
                },
            };
            const WorkspacesView = {
                SecondaryMonitorDisplay: {prototype: {_getWorkspacesBoxForState() {}}},
                ExtraWorkspaceView: class {},
            };

            new Function(
                'Main', 'Labels', 'SwitcherPopup', 'DockManager',
                'ControlsManagerLayout', 'WorkspacesView', 'OverviewControls',
                'St', 'workspaceBoxOriginFixer', 'maybeAdjustBoxSize', 'maybeLimitWorkspaceBoxSize',
                methodInjBlock
            ).call(
                dockManager,
                Main, Labels, SwitcherPopup, DockManager,
                ControlsManagerLayout, WorkspacesView, OverviewControls,
                St, () => {}, () => {}, () => {}
            );

            class CtrlAltTabPopup extends SwitcherPopupBase {
                _finish(time) {
                    super._finish(time);
                    if (withFocusGroup)
                        Main.ctrlAltTabManager.focusGroup(this._items[this._selectedIndex], time);
                    else
                        Main.ctrlAltTabManager._legacyFocus(this._items[this._selectedIndex], time);
                }
            }

            const windowsItem = {
                focusCallback: () => {
                    showAppsButton.checked = false;
                    calls.focusedActor = 'workspacesDisplay';
                },
            };
            const appsItem = {
                focusCallback: () => {
                    showAppsButton.checked = true;
                    calls.focusedActor = 'appDisplay';
                },
            };
            const throwingItem = {
                focusCallback: () => {
                    throw new Error('focus failure');
                },
            };

            // Open app grid from desktop via dock button, then switch to Windows via Ctrl+Alt+Tab
            showAppsButton.checked = true;
            assertEqual(Main.overview.visible, true, 'Overview opened in APP_GRID');
            assertEqual(showAppsButton._fromDesktop, true, 'Tracks _fromDesktop');

            const popup = new CtrlAltTabPopup([windowsItem, appsItem]);
            popup._selectedIndex = 0;
            popup._finish(100);
            assertEqual(Main.overview.visible, true, 'Overview stays open after Ctrl+Alt+Tab Windows');
            assertEqual(
                Main.overview.state,
                OverviewControls.ControlsState.WINDOW_PICKER,
                'Transitions to WINDOW_PICKER');
            assertEqual(calls.overviewHide, 0, 'Does not hide overview');
            assertEqual(calls.focusedActor, 'workspacesDisplay', 'Focuses windows group');
            assertEqual(calls.fadeAndDestroy, 1, 'Popup fades and destroys once');
            if (withFocusGroup)
                assertEqual(calls.focusGroupCalls, 1, 'focusGroup executes exactly once');
            assertEqual(
                Object.prototype.hasOwnProperty.call(dockManager, '_inCtrlAltTabSwitcher'),
                false,
                'Cleans up _inCtrlAltTabSwitcher flag');

            // Reverse switch back to Apps
            const popupApps = new CtrlAltTabPopup([windowsItem, appsItem]);
            popupApps._selectedIndex = 1;
            popupApps._finish(200);
            assertEqual(Main.overview.visible, true, 'Overview stays open on reverse Apps switch');
            assertEqual(
                Main.overview.state,
                OverviewControls.ControlsState.APP_GRID,
                'Returns to APP_GRID');
            assertEqual(calls.focusedActor, 'appDisplay', 'Focuses app grid');

            // Normal close via dock button from desktop-opened app grid still hides overview
            Main.overview.hide();
            showAppsChecked = false;
            showAppsButton._fromDesktop = false;
            calls.overviewHide = 0;
            showAppsButton.checked = true;
            showAppsButton.checked = false;
            assertEqual(Main.overview.visible, false, 'Normal button toggle hides overview');
            assertEqual(calls.overviewHide, 1, 'Normal button toggle calls overview.hide()');

            // Exception inside focusCallback restores previous flag state
            dockManager._inCtrlAltTabSwitcher = 'sentinel';
            assertThrows(() => {
                new CtrlAltTabPopup([throwingItem])._finish(300);
            }, 'Propagates exception from focusCallback');
            assertEqual(
                dockManager._inCtrlAltTabSwitcher,
                'sentinel',
                'Restores previous flag value on throw');
            delete dockManager._inCtrlAltTabSwitcher;

            assertThrows(() => {
                new CtrlAltTabPopup([throwingItem])._finish(400);
            }, 'Propagates exception when flag was unset');
            assertEqual(
                Object.prototype.hasOwnProperty.call(dockManager, '_inCtrlAltTabSwitcher'),
                false,
                'Deletes flag on throw when previously unset');

            // Disabling extension restores original Shell methods
            dockManager._methodInjections.removeWithLabel(Labels.MAIN_DASH);
            if (withFocusGroup) {
                assertEqual(
                    CtrlAltTabManager.prototype.focusGroup,
                    origFocusGroup,
                    'Restores CtrlAltTabManager.prototype.focusGroup');
            }
            assertEqual(
                SwitcherPopupBase.prototype._finish,
                origSwitcherFinish,
                'Restores SwitcherPopup.prototype._finish');
        };

        runCtrlAltTabCase(true);
        runCtrlAltTabCase(false);
    });

    add('scroll: running app icon absorbs dead-time scroll without scrolling dock', () => {
        const appIconsSrc = readTextFile(GLib.build_filenamev([REPO_ROOT, 'appIcons.js']));
        const dashSrc = readTextFile(GLib.build_filenamev([REPO_ROOT, 'dash.js']));
        const vfuncScrollSrc = extractMethodSource(appIconsSrc, 'vfunc_scroll_event');
        const dashScrollSrc = extractMethodSource(dashSrc, '_onScrollEvent');

        const Clutter = {
            EVENT_PROPAGATE: false,
            EVENT_STOP: true,
            ScrollDirection: {UP: 0, DOWN: 1, LEFT: 2, RIGHT: 3, SMOOTH: 4},
        };
        const Meta = {MotionDirection: {UP: -1, DOWN: -2}};
        const scrollAction = {DO_NOTHING: 0, CYCLE_WINDOWS: 1, SWITCH_WORKSPACE: 2};

        const createScrollHarness = ({isHorizontal = true} = {}) => {
            const Docking = {
                DockManager: {
                    settings: {
                        scrollAction: scrollAction.CYCLE_WINDOWS,
                        iconSizeFixed: true,
                    },
                },
            };
            const Main = {
                overview: {visible: false},
                activateWindow: () => {},
            };
            let nextTimerId = 1;
            const timers = new Map();
            const FakeGLib = {
                PRIORITY_DEFAULT: 0,
                SOURCE_REMOVE: false,
                timeout_add(_prio, ms, cb) {
                    const id = nextTimerId++;
                    timers.set(id, {ms, cb});
                    return id;
                },
                source_remove(id) {
                    timers.delete(id);
                },
                fireAllTimers() {
                    for (const [id, timer] of [...timers.entries()]) {
                        timers.delete(id);
                        timer.cb();
                    }
                },
            };

            const IconClass = new Function(
                'Docking', 'scrollAction', 'Clutter', 'Meta', 'GLib', 'Main',
                `return class MockScrollIcon {
                    constructor() {
                        this.running = true;
                        this.focused = true;
                        this._urgentWindows = new Set();
                        this._optionalScrollCycleWindowsDeadTimeId = 0;
                        this.cycles = 0;
                    }
                    _cycleThroughWindows() { this.cycles++; }
                    getInterestingWindows() { return [{}]; }
                    ${vfuncScrollSrc}
                };`
            )(Docking, scrollAction, Clutter, Meta, FakeGLib, Main);

            const DashClass = new Function(
                'Docking', 'Clutter',
                `return class MockScrollDash {
                    constructor(horizontal) {
                        this._isHorizontal = horizontal;
                        this._hadj = {
                            value: 0,
                            step_increment: 32,
                            get_value() { return this.value; },
                            set_value(v) { this.value = v; },
                        };
                        this._vadj = {
                            value: 0,
                            step_increment: 32,
                            get_value() { return this.value; },
                            set_value(v) { this.value = v; },
                        };
                        this._scrollView = {
                            get_hadjustment: () => this._hadj,
                            get_vadjustment: () => this._vadj,
                        };
                    }
                    _ensureItemVisibility() {}
                    ${dashScrollSrc}
                };`
            )(Docking, Clutter);

            const icon = new IconClass();
            const dash = new DashClass(isHorizontal);
            const dispatch = (targetIcon, ev) => {
                let res = Clutter.EVENT_PROPAGATE;
                if (targetIcon)
                    res = targetIcon.vfunc_scroll_event(ev);
                if (res === Clutter.EVENT_PROPAGATE)
                    res = dash._onScrollEvent(dash._scrollView, ev);
                return res;
            };
            const makeEv = (dir, {dx = 0, dy = 0, emulated = false} = {}) => ({
                get_scroll_direction: () => dir,
                get_scroll_delta: () => [dx, dy],
                is_pointer_emulated: () => emulated,
            });
            return {icon, dash, FakeGLib, dispatch, makeEv};
        };

        const h = createScrollHarness({isHorizontal: true});
        h.dispatch(h.icon, h.makeEv(Clutter.ScrollDirection.DOWN));
        h.dispatch(h.icon, h.makeEv(Clutter.ScrollDirection.DOWN));
        assertEqual(h.icon.cycles, 1, 'Two quick discrete scrolls cycle once');
        assertEqual(h.dash._hadj.value, 0, 'Dead-time scroll does not scroll dock');

        h.FakeGLib.fireAllTimers();
        h.dispatch(h.icon, h.makeEv(Clutter.ScrollDirection.UP));
        assertEqual(h.icon.cycles, 2, 'Cycles again after 250ms dead time');
        assertEqual(h.dash._hadj.value, 0, 'Still zero dock offset on running icon');

        // Non-running app icon scrolls dock
        h.icon.running = false;
        h.dispatch(h.icon, h.makeEv(Clutter.ScrollDirection.DOWN));
        assertEqual(h.dash._hadj.value, 32, 'Non-running app icon scrolls dock');

        // Free area smooth scroll & pointer-emulated filter
        h.dispatch(null, h.makeEv(Clutter.ScrollDirection.SMOOTH, {dx: 0, dy: 0.5}));
        assertEqual(h.dash._hadj.value, 48, 'Free area smooth scroll advances dock');
        h.dispatch(null, h.makeEv(Clutter.ScrollDirection.DOWN, {emulated: true}));
        assertEqual(h.dash._hadj.value, 48, 'Pointer-emulated event is filtered');

        // Vertical dock free area
        const v = createScrollHarness({isHorizontal: false});
        v.dispatch(null, v.makeEv(Clutter.ScrollDirection.DOWN));
        v.dispatch(null, v.makeEv(Clutter.ScrollDirection.SMOOTH, {dx: 0, dy: 0.5}));
        assertEqual(v.dash._vadj.value, 48, 'Vertical dock scrolls on discrete and smooth events');
    });

    add('indicators: default running dot zeroes translationY and uses CSS margin-bottom', () => {
        const appIconsSrc = readTextFile(GLib.build_filenamev([REPO_ROOT, 'appIcons.js']));
        const updateDotSrc = extractMethodSource(appIconsSrc, '_updateDotStyle');
        const BaseIcon = class {
            _updateDotStyle() {
                const node = this._dot.get_theme_node();
                this._dot.translationY = node.get_length('offset-y');
            }
        };
        const DotIcon = new Function(
            'BaseIcon',
            `return class MockDotIcon extends BaseIcon {
                constructor() {
                    super();
                    this._dot = {
                        translationX: 0,
                        translationY: -99,
                        get_theme_node: () => ({
                            get_length: prop => (prop === 'offset-y' ? -12 : 4),
                        }),
                    };
                }
                ${updateDotSrc}
            };`
        )(BaseIcon);

        const dotIcon = new DotIcon();
        dotIcon._updateDotStyle();
        assertEqual(dotIcon._dot.translationX, 4, 'Preserves offset-x on default dot');
        assertEqual(dotIcon._dot.translationY, 0, 'Zeroes system theme offset-y on default dot');

        const css = readTextFile(GLib.build_filenamev([REPO_ROOT, 'stylesheet.css']));
        assert(!css.includes('offset-y'), 'Compiled stylesheet removes dead offset-y rule');
        for (const side of ['bottom', 'top', 'left', 'right']) {
            for (const mode of ['', '.shrink']) {
                const selector = `#dashtodockContainer.${side}${mode} #dash ` +
                    '.dash-item-container .overview-tile .app-grid-running-dot';
                const idx = css.indexOf(selector);
                assert(idx !== -1, `Stylesheet styles default dot for ${side}${mode}`);
                const ruleEnd = css.indexOf('}', idx);
                const ruleBody = css.slice(idx, ruleEnd);
                assert(
                    ruleBody.includes('margin-bottom: 2px;'),
                    `Default dot uses margin-bottom: 2px for ${side}${mode}`);
            }
        }
        assert(
            !(/^\.dash-item-container\s+\.overview-tile/m).test(css),
            'Overview tile rules stay scoped under #dashtodockContainer');
    });

    add('regressions: GNOME 47-51 scroll direction, BoxPointer arrow, DND remoteModel', () => {
        const appIconsSrc = readTextFile(GLib.build_filenamev([REPO_ROOT, 'appIcons.js']));
        assert(
            !appIconsSrc.includes('switch (scrollEvent.direction)'),
            'appIcons.js must not read opaque Clutter.Event.direction directly');
        assert(
            appIconsSrc.includes('scrollEvent.get_scroll_direction'),
            'appIcons.js must use scrollEvent.get_scroll_direction()');
        assert(
            appIconsSrc.includes("'notify::state', () => this._updateState()"),
            'appIcons.js must update full state (including focus) on app notify::state');
        assert(
            appIconsSrc.includes('this._doubleClickGesture && clickCount > 1'),
            'appIcons.js must guard duplicate doubleClickGesture activation');

        const dockingSrc = readTextFile(GLib.build_filenamev([REPO_ROOT, 'docking.js']));
        assert(
            !dockingSrc.includes('!this._notificationsMonitor.dndMode && this._settings.showIconsEmblems'),
            'docking.js needsRemoteModel must stay active during DND');

        const previewSrc = readTextFile(GLib.build_filenamev([REPO_ROOT, 'windowPreview.js']));
        assert(
            !previewSrc.includes('setArrowSide'),
            'windowPreview.js must not call nonexistent BoxPointer.setArrowSide');
        assert(
            previewSrc.includes('updateArrowSide'),
            'windowPreview.js must call BoxPointer.updateArrowSide');
        assert(
            !previewSrc.includes('this._clickGesture.required_button = Clutter.BUTTON_PRIMARY'),
            'windowPreview.js must not restrict PopupBaseMenuItem._clickGesture away from touch');
    });

    add('prefs: instantiates DockPreferences without GSettings overwrite or post-close errors', async () => {
        const gtkRuntime = await getGtkRuntime();
        if (!gtkRuntime.available)
            skipTest(gtkRuntime.reason);

        const {Adw} = gtkRuntime;
        const {default: DockPreferences, MonitorsConfig} = await import(`file://${tmpDir}/prefs.js`);
        const defaultSource = Gio.SettingsSchemaSource.get_default();
        const source = Gio.SettingsSchemaSource.new_from_directory(SCHEMA_DIR, defaultSource, false);
        const schema = source.lookup(SCHEMA_ID, false);
        const allKeys = schema.list_keys();

        const getOverrides = settings => {
            const out = {};
            for (const key of allKeys) {
                const uv = settings.get_user_value(key);
                if (uv !== null)
                    out[key] = uv.deepUnpack();
            }
            return out;
        };

        const pendingCallbacks = [];
        const signalHandlers = [];
        const origDesc = Object.getOwnPropertyDescriptor(MonitorsConfig, 'ProxyWrapper');
        Object.defineProperty(MonitorsConfig, 'ProxyWrapper', {
            configurable: true,
            get() {
                return class MockDisplayConfigProxy {
                    connectSignal(name, cb) {
                        const id = signalHandlers.length + 1;
                        signalHandlers.push({id, name, cb, disconnected: false});
                        return id;
                    }

                    disconnectSignal(id) {
                        const entry = signalHandlers.find(h => h.id === id);
                        if (entry)
                            entry.disconnected = true;
                    }

                    GetCurrentStateRemote(cb) {
                        pendingCallbacks.push(cb);
                    }
                };
            },
        });

        const sampleResources = [
            1,
            [
                [['DP-1', 'DEL', 'U27', '1'], [], {'display-name': new GLib.Variant('s', 'Dell')}],
                [['HDMI-1', 'LG', '27', '2'], [], {'display-name': new GLib.Variant('s', 'LG')}],
            ],
            [
                [0, 0, 1.0, 0, true, [['DP-1', 'DEL', 'U27', '1']], {}],
                [2560, 0, 1.0, 0, false, [['HDMI-1', 'LG', '27', '2']], {}],
            ],
            {},
        ];

        try {
            // 1. Clean profile: no user overrides created within 620ms
            const cleanBackend = Gio.memory_settings_backend_new();
            const cleanSettings = Gio.Settings.new_full(schema, cleanBackend, null);
            const ext1 = new DockPreferences();
            ext1.path = REPO_ROOT;
            ext1.metadata = {'gettext-domain': 'dashtodock', version: 111};
            ext1.getSettings = () => cleanSettings;

            const win1 = new Adw.PreferencesWindow();
            ext1.fillPreferencesWindow(win1);
            assert(win1.get_visible_page() !== null, 'Preferences window has a visible page');
            win1.present();
            spinMainLoop(620);
            assertDeepEqual(
                getOverrides(cleanSettings),
                {},
                'Opening prefs on clean profile creates zero GSettings overrides');

            // Flush initial monitor list + two MonitorsChanged signals
            while (pendingCallbacks.length > 0)
                pendingCallbacks.shift()(sampleResources, null);
            for (let i = 0; i < 2; i++) {
                for (const h of signalHandlers.filter(x => !x.disconnected && x.name === 'MonitorsChanged'))
                    h.cb();
                while (pendingCallbacks.length > 0)
                    pendingCallbacks.shift()(sampleResources, null);
            }

            // Close cleanly & verify late D-Bus response + post-close settings signals do not throw
            const ext2 = new DockPreferences();
            ext2.path = REPO_ROOT;
            ext2.metadata = {'gettext-domain': 'dashtodock', version: 111};
            const lateBackend = Gio.memory_settings_backend_new();
            const lateSettings = Gio.Settings.new_full(schema, lateBackend, null);
            lateSettings.set_enum('dock-position', 0);
            lateSettings.set_double('height-fraction', 0.75);
            lateSettings.set_double('min-alpha', 0.3);
            lateSettings.set_double('max-alpha', 0.85);
            const beforeConfigured = getOverrides(lateSettings);

            ext2.getSettings = () => lateSettings;
            const win2 = new Adw.PreferencesWindow();
            ext2.fillPreferencesWindow(win2);
            win2.present();
            spinMainLoop(620);
            assertDeepEqual(
                getOverrides(lateSettings),
                beforeConfigured,
                'Opening prefs on configured profile creates no unexpected overrides');

            const lateCb = pendingCallbacks.pop();
            win2.emit('close-request');
            win2.emit('close-request');
            win2.destroy();

            if (lateCb)
                lateCb(sampleResources, null);
            lateSettings.set_int('preferred-monitor', 1);
            lateSettings.set_string('preferred-monitor-by-connector', 'HDMI-1');

            win1.emit('close-request');
            win1.destroy();
        } finally {
            Object.defineProperty(MonitorsConfig, 'ProxyWrapper', origDesc);
        }
    });

    add('prefs: debounced close flush, external cancel, and global reset clearing shortcut', async () => {
        const gtkRuntime = await getGtkRuntime();
        if (!gtkRuntime.available)
            skipTest(gtkRuntime.reason);

        const {Adw} = gtkRuntime;
        const {
            default: DockPreferences,
            MonitorsConfig,
            DockSettings,
        } = await import(`file://${tmpDir}/prefs.js`);

        const defaultSource = Gio.SettingsSchemaSource.get_default();
        const source = Gio.SettingsSchemaSource.new_from_directory(SCHEMA_DIR, defaultSource, false);
        const schema = source.lookup(SCHEMA_ID, false);
        const allKeys = schema.list_keys();

        const origDesc = Object.getOwnPropertyDescriptor(MonitorsConfig, 'ProxyWrapper');
        Object.defineProperty(MonitorsConfig, 'ProxyWrapper', {
            configurable: true,
            get() {
                return class {
                    connectSignal() {
                        return 1;
                    }

                    disconnectSignal() {}

                    GetCurrentStateRemote() {}
                };
            },
        });

        const openWindow = settings => {
            const ext = new DockPreferences();
            ext.path = REPO_ROOT;
            ext.metadata = {'gettext-domain': 'dashtodock', version: 111};
            ext.getSettings = () => settings;
            const win = new Adw.PreferencesWindow();
            const ds = new DockSettings(ext, win);
            win.set_search_enabled(true);
            for (const page of ds.pages)
                win.add(page);
            win.connect('close-request', () => {
                ds.destroy();
                return false;
            });
            win.present();
            spinMainLoop(30);
            return {win, ds};
        };

        try {
            // 1. P2-03: Change all 5 debounced scales and close before 500ms -> all persisted
            const s1 = Gio.Settings.new_full(schema, Gio.memory_settings_backend_new(), null);
            const {win: win1, ds: ds1} = openWindow(s1);
            ds1._builder.get_object('dock_size_scale').set_value(0.67);
            ds1._builder.get_object('min_alpha_scale').set_value(0.42);
            ds1._builder.get_object('max_alpha_scale').set_value(0.83);
            ds1._builder.get_object('icon_size_scale').set_value(56);
            ds1._builder.get_object('custom_opacity_scale').set_value(0.55);
            spinMainLoop(40);
            win1.close();
            spinMainLoop(620);
            assertEqual(
                Number(s1.get_double('height-fraction').toFixed(2)),
                0.67,
                'Flushes height-fraction on early close');
            assertEqual(
                Number(s1.get_double('min-alpha').toFixed(2)),
                0.42,
                'Flushes min-alpha on early close');
            assertEqual(
                Number(s1.get_double('max-alpha').toFixed(2)),
                0.83,
                'Flushes max-alpha on early close');
            assertEqual(
                s1.get_int('dash-max-icon-size'),
                56,
                'Flushes dash-max-icon-size on early close');
            assertEqual(
                Number(s1.get_double('background-opacity').toFixed(2)),
                0.55,
                'Flushes background-opacity on early close');

            // 2. P2-03: External change cancels stale pending debounced write
            const s2 = Gio.Settings.new_full(schema, Gio.memory_settings_backend_new(), null);
            const {win: win2, ds: ds2} = openWindow(s2);
            ds2._builder.get_object('dock_size_scale').set_value(0.61);
            spinMainLoop(50);
            s2.set_double('height-fraction', 0.88);
            spinMainLoop(620);
            assertEqual(
                Number(s2.get_double('height-fraction').toFixed(2)),
                0.88,
                'External change cancels stale local debounce timer');
            win2.close();
            spinMainLoop(20);

            // 3. P2-03: Cancelled reset keeps pending edits and flushes them on close
            const sCancel = Gio.Settings.new_full(schema, Gio.memory_settings_backend_new(), null);
            const {win: winCancel, ds: dsCancel} = openWindow(sCancel);
            dsCancel._builder.get_object('dock_size_scale').set_value(0.71);
            assertEqual(
                dsCancel._pendingDebouncedWrites.has('height-fraction'),
                true,
                'Pending write remains queued when reset is not confirmed');
            winCancel.close();
            spinMainLoop(620);
            assertEqual(
                Number(sCancel.get_double('height-fraction').toFixed(2)),
                0.71,
                'Cancelled reset still saves pending scale edit on close');

            // 4. P2-03 + P3-01: Confirmed global reset cancels pending writes and clears all keys
            const s3 = Gio.Settings.new_full(schema, Gio.memory_settings_backend_new(), null);
            const {win: win3, ds: ds3} = openWindow(s3);
            ds3._builder.get_object('shortcut_entry').set_text('<Ctrl>k');
            spinMainLoop(30);
            assertEqual(s3.get_string('shortcut-text'), '<Ctrl>k', 'Saves shortcut-text');
            assertDeepEqual(s3.get_strv('shortcut'), ['<Control>k'], 'Derives shortcut accelerator');

            ds3._builder.get_object('dock_size_scale').set_value(0.71);
            ds3._resetAllSettings();
            win3.close();
            spinMainLoop(620);
            const remainingOverrides = allKeys.filter(k => s3.get_user_value(k) !== null);
            assertDeepEqual(
                remainingOverrides,
                [],
                'Global reset leaves zero user overrides including shortcut-text and shortcut');

            // Verify shortcut derivation still works after global reset
            const {win: win4, ds: ds4} = openWindow(s3);
            ds4._builder.get_object('shortcut_entry').set_text('<Alt>j');
            spinMainLoop(30);
            assertDeepEqual(
                s3.get_strv('shortcut'),
                ['<Alt>j'],
                'Shortcut derivation works normally after global reset');
            win4.close();
            spinMainLoop(20);
        } finally {
            Object.defineProperty(MonitorsConfig, 'ProxyWrapper', origDesc);
        }
    });

    add('prefs: Libadwaita search finds and navigates to formerly nested settings', async () => {
        const gtkRuntime = await getGtkRuntime();
        if (!gtkRuntime.available)
            skipTest(gtkRuntime.reason);

        const {Gtk, Adw} = gtkRuntime;
        const {
            default: DockPreferences,
            MonitorsConfig,
            DockSettings,
        } = await import(`file://${tmpDir}/prefs.js`);

        const defaultSource = Gio.SettingsSchemaSource.get_default();
        const source = Gio.SettingsSchemaSource.new_from_directory(SCHEMA_DIR, defaultSource, false);
        const schema = source.lookup(SCHEMA_ID, false);

        const origDesc = Object.getOwnPropertyDescriptor(MonitorsConfig, 'ProxyWrapper');
        Object.defineProperty(MonitorsConfig, 'ProxyWrapper', {
            configurable: true,
            get() {
                return class {
                    connectSignal() {
                        return 1;
                    }

                    disconnectSignal() {}

                    GetCurrentStateRemote() {}
                };
            },
        });

        const findWidgets = (root, pred, out = []) => {
            if (!root)
                return out;
            if (pred(root))
                out.push(root);
            let child = root.get_first_child?.();
            while (child) {
                findWidgets(child, pred, out);
                child = child.get_next_sibling?.();
            }
            return out;
        };

        const getSearchResultRows = lb => {
            const rows = [];
            let r = lb.get_first_child();
            while (r) {
                if (r.get_visible() && r.get_child_visible())
                    rows.push(r);
                r = r.get_next_sibling();
            }
            return rows;
        };

        try {
            const settings = Gio.Settings.new_full(schema, Gio.memory_settings_backend_new(), null);
            settings.set_boolean('dock-fixed', false);
            settings.set_boolean('autohide', true);
            settings.set_boolean('require-pressure-to-show', true);
            settings.set_boolean('hot-keys', true);
            settings.set_boolean('apply-custom-theme', false);
            settings.set_enum('running-indicator-style', 1);
            settings.set_boolean('custom-theme-customize-running-dots', true);

            const ext = new DockPreferences();
            ext.path = REPO_ROOT;
            ext.metadata = {'gettext-domain': 'dashtodock', version: 111};
            ext.getSettings = () => settings;

            const win = new Adw.PreferencesWindow();
            const ds = new DockSettings(ext, win);
            win.set_search_enabled(true);
            win.set_default_size(720, 680);
            assertEqual(ds.pages.length, 5, 'Preserves 5 AdwPreferencesPage pages');
            for (const page of ds.pages)
                win.add(page);
            win.connect('close-request', () => {
                ds.destroy();
                return false;
            });
            win.present();
            spinMainLoop(40);

            // Sensitivity checks when parent toggles are disabled/enabled
            settings.set_boolean('dock-fixed', true);
            assertEqual(
                ds._builder.get_object('pressure_threshold_spinrow').get_sensitive(),
                false,
                'Disables autohide sub-rows when dock-fixed is true');
            settings.set_boolean('dock-fixed', false);
            assertEqual(
                ds._builder.get_object('pressure_threshold_spinrow').get_sensitive(),
                true,
                'Enables pressure threshold when autohide and pressure are active');

            settings.set_boolean('hot-keys', false);
            assertEqual(
                ds._builder.get_object('overlay_row').get_sensitive(),
                false,
                'Disables hotkey sub-rows when hot-keys is false');
            settings.set_boolean('hot-keys', true);
            assertEqual(
                ds._builder.get_object('overlay_row').get_sensitive(),
                true,
                'Enables overlay row when hot-keys is true');

            settings.set_enum('running-indicator-style', 0);
            assertEqual(
                ds._builder.get_object('dot_border_width_spinrow').get_sensitive(),
                false,
                'Disables indicator style rows on DEFAULT style');
            settings.set_enum('running-indicator-style', 1);
            assertEqual(
                ds._builder.get_object('dot_border_width_spinrow').get_sensitive(),
                true,
                'Enables border width row when custom indicator style and dots customization are on');

            // Activate native Libadwaita search (same widget toggled by Ctrl+F)
            assertEqual(win.get_search_enabled(), true, 'Native Libadwaita search is enabled');
            const [searchBtn] = findWidgets(win, w =>
                w instanceof Gtk.ToggleButton && w.get_icon_name?.() === 'edit-find-symbolic');
            assert(searchBtn !== undefined, 'Search toggle button exists');
            searchBtn.set_active(true);
            spinMainLoop(40);

            const searchEntry = findWidgets(win, w => w instanceof Gtk.SearchEntry)
                .find(e => e.get_mapped());
            assert(searchEntry !== undefined, 'Mapped search entry opens');
            const listBoxes = findWidgets(win, w => w instanceof Gtk.ListBox);
            const searchListBox = listBoxes[listBoxes.length - 1];

            const expectedQueries = [
                ['Pressure threshold', 'Pressure threshold'],
                ['Animation duration', 'Animation duration (s)'],
                ['Border width', 'Border width'],
                ['Number overlay', 'Number overlay'],
                ['Shift+Click', 'Shift+Click action'],
                ['Scroll action', 'Scroll action'],
                ['Intelligent autohide', 'Intelligent autohide'],
            ];

            for (const [query, expectedTitle] of expectedQueries) {
                searchEntry.set_text(query);
                searchEntry.emit('search-changed');
                spinMainLoop(40);
                const titles = getSearchResultRows(searchListBox)
                    .map(r => r.get_title?.() ?? '');
                assert(
                    titles.includes(expectedTitle),
                    `Search for "${query}" must include "${expectedTitle}", got ${JSON.stringify(titles)}`);
            }

            // Bogus query yields zero results
            searchEntry.set_text('NoSuchSettingXYZ123');
            searchEntry.emit('search-changed');
            spinMainLoop(40);
            assertEqual(
                getSearchResultRows(searchListBox).length,
                0,
                'Nonexistent query returns zero search results');

            // Navigating to a result on Page 4 ("Border width") switches page and keeps row usable
            searchEntry.set_text('Border width');
            searchEntry.emit('search-changed');
            spinMainLoop(40);
            const borderResult = getSearchResultRows(searchListBox)
                .find(r => r.get_title?.() === 'Border width');
            assert(borderResult !== undefined, 'Border width search result exists');
            searchListBox.emit('row-activated', borderResult);
            spinMainLoop(40);
            assertEqual(
                win.get_visible_page(),
                ds._builder.get_object('page_appearance'),
                'Activating search result navigates to page_appearance');
            assertEqual(
                ds._builder.get_object('dot_border_width_spinrow').get_sensitive(),
                true,
                'Target control remains sensitive and usable after navigation');

            win.close();
            spinMainLoop(20);
        } finally {
            Object.defineProperty(MonitorsConfig, 'ProxyWrapper', origDesc);
        }
    });

    return tests;
}

async function main() {
    const tmpDir = createHarness();
    let passed = 0;
    let skipped = 0;
    let failed = 0;

    try {
        const base = `file://${tmpDir}`;
        const {state} = await import(`${base}/harness-state.js`);
        const [
            Utils,
            DockStruts,
            Intellihide,
            LauncherAPI,
            NotificationsMonitor,
            AppSpread,
            FileManager1API,
            AppIconIndicators,
        ] = await Promise.all([
            import(`${base}/utils.js`),
            import(`${base}/dockStruts.js`),
            import(`${base}/intellihide.js`),
            import(`${base}/launcherAPI.js`),
            import(`${base}/notificationsMonitor.js`),
            import(`${base}/appSpread.js`),
            import(`${base}/fileManager1API.js`),
            import(`${base}/appIconIndicators.js`),
        ]);

        const tests = createTests({
            Utils,
            DockStruts,
            Intellihide,
            LauncherAPI,
            NotificationsMonitor,
            AppSpread,
            FileManager1API,
            AppIconIndicators,
        }, state, tmpDir);

        for (const test of tests) {
            resetState(state);
            try {
                // eslint-disable-next-line no-await-in-loop
                await test.fn();
                passed++;
                print(`[PASS] ${test.name}`);
            } catch (e) {
                if (e instanceof SkipTest) {
                    skipped++;
                    print(`[SKIP] ${test.name} (${e.message})`);
                } else {
                    failed++;
                    printerr(`[FAIL] ${test.name}`);
                    printerr(`       ${e.message}`);
                    if (e.stack)
                        printerr(e.stack);
                }
            }
        }
    } finally {
        deleteRecursive(Gio.File.new_for_path(tmpDir));
    }

    print(`\nResults: ${passed} passed, ${skipped} skipped, ${failed} failed`);
    System.exit(failed > 0 ? 1 : 0);
}

await main();
