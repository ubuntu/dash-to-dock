// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import {
    Gio,
    GLib,
} from './dependencies/gi.js';

// Icons that do not identify an application and should be replaced whenever
// a more specific icon can be found for the running window/desktop entry.
const GENERIC_ICON_NAMES = new Set([
    'application-x-executable',
    'application-x-executable-symbolic',
    'application-default-icon',
    'application-default-icon-symbolic',
    'application-x-generic',
    'application-x-generic-symbolic',
    'image-missing',
    'image-missing-symbolic',
    'package-x-generic',
    'package-x-generic-symbolic',
    'text-x-generic',
    'text-x-generic-symbolic',
    'unknown',
    'exec',
]);

// Icons that mean the desktop entry has no real application icon. A desktop
// entry declaring one of these should still get the local-icon fallback,
// while semantic icons such as package-x-generic must be respected.
const MISSING_ICON_NAMES = new Set([
    'application-x-executable',
    'application-x-executable-symbolic',
    'application-default-icon',
    'application-default-icon-symbolic',
    'image-missing',
    'image-missing-symbolic',
    'unknown',
    'exec',
]);

const ICON_EXTENSIONS = ['png', 'svg', 'xpm'];
const ICON_SIZE_DIRECTORIES = [
    'scalable',
    'symbolic',
    '512x512',
    '256x256',
    '128x128',
    '96x96',
    '64x64',
    '48x48',
    '32x32',
    '24x24',
    '22x22',
    '16x16',
];
const APP_LOCAL_ICON_SUBDIRS = [
    '',
    'icons',
    'pixmaps',
    'icon',
    'resources',
    'assets',
];
const PROCESS_EXTENSIONS = /\.(?:py|pyw|sh|bash|zsh|js|mjs|cjs|pl|rb|bin|appimage)$/i;
const IGNORED_PROCESS_NAMES = new Set([
    'python',
    'python2',
    'python3',
    'perl',
    'ruby',
    'node',
    'nodejs',
    'gjs',
    'sh',
    'bash',
    'dash',
    'zsh',
    'fish',
    'env',
    'flatpak',
    'snap',
    'bwrap',
]);
const IGNORED_DIRECTORY_NAMES = new Set([
    'bin',
    'sbin',
    'lib',
    'lib32',
    'lib64',
    'libexec',
    'share',
    'usr',
    'opt',
    'etc',
    'var',
    'tmp',
    'app',
    'apps',
    'icons',
    'pixmaps',
    'resources',
    'assets',
]);

const resolvedIcons = new WeakMap();
const iconFileCache = new Map();

let desktopEntriesCache = null;
let desktopEntriesCacheTime = 0;
let iconSearchDirectoriesCache = null;

function stripToName(value) {
    if (value === null || value === undefined)
        return null;

    let name = String(value).trim();
    if (!name)
        return null;

    name = name.replaceAll('\\', '/');
    name = name.slice(name.lastIndexOf('/') + 1);
    name = name.replace(PROCESS_EXTENSIONS, '');
    if (name.toLowerCase().endsWith('.desktop'))
        name = name.slice(0, -'.desktop'.length);

    return name || null;
}

function normalizeName(value) {
    const name = stripToName(value);
    return name ? name.toLowerCase() : null;
}

function isIgnoredProcessName(name) {
    if (!name)
        return false;

    const normalized = name.toLowerCase();
    return IGNORED_PROCESS_NAMES.has(normalized) ||
        /^(?:python|perl|ruby|node|gjs|sh|bash|dash|zsh|fish)\d*(?:\.\d+)*$/
            .test(normalized);
}

function addNormalizedName(list, seen, value) {
    const name = normalizeName(value);
    if (!name || seen.has(name) || isIgnoredProcessName(name))
        return;

    seen.add(name);
    list.push(name);
}

function addRawName(list, seen, value) {
    const name = stripToName(value);
    if (!name || isIgnoredProcessName(name))
        return;

    const key = name.toLowerCase();
    if (seen.has(key))
        return;

    seen.add(key);
    list.push(name);
}

function isGenericIconName(name) {
    const normalized = String(name).toLowerCase();
    if (GENERIC_ICON_NAMES.has(normalized))
        return true;

    return normalized.endsWith('-symbolic') &&
        GENERIC_ICON_NAMES.has(normalized.slice(0, -'-symbolic'.length));
}

function isMissingDefaultIconName(name) {
    const normalized = String(name).toLowerCase();
    if (MISSING_ICON_NAMES.has(normalized))
        return true;

    return normalized.endsWith('-symbolic') &&
        MISSING_ICON_NAMES.has(normalized.slice(0, -'-symbolic'.length));
}

function isMissingDefaultIcon(icon) {
    if (!icon || isFileIcon(icon))
        return false;

    const names = themedIconNames(icon);
    if (!names.length)
        return false;

    return names.every(name => isMissingDefaultIconName(name));
}

function themedIconNames(icon) {
    if (!icon)
        return [];

    try {
        if (typeof icon.get_names === 'function')
            return icon.get_names() ?? [];
        if (typeof icon.get_name === 'function')
            return [icon.get_name()];
    } catch {
        return [];
    }

    return [];
}

function iconFilePath(icon) {
    if (!icon)
        return null;

    try {
        if (typeof icon.get_file === 'function')
            return icon.get_file()?.get_path?.() ?? null;
        if (icon.file)
            return icon.file.get_path?.() ?? null;
    } catch {
        return null;
    }

    return null;
}

function isFileIcon(icon) {
    return icon instanceof Gio.FileIcon ||
        typeof icon?.get_file === 'function';
}

function isGenericIcon(icon) {
    if (!icon)
        return true;

    if (isFileIcon(icon))
        return false;

    const names = themedIconNames(icon);
    if (!names.length)
        return false;

    return names.every(name => isGenericIconName(name));
}

function isUsableIcon(icon) {
    if (!icon)
        return false;

    if (isFileIcon(icon)) {
        const path = iconFilePath(icon);
        return !!path && GLib.file_test(path, GLib.FileTest.IS_REGULAR);
    }

    if (themedIconNames(icon).length) {
        return themedIconNames(icon).some(name => !isGenericIconName(name));
    }

    return true;
}

function iconKey(gicon) {
    if (!gicon)
        return null;

    if (isFileIcon(gicon)) {
        const path = iconFilePath(gicon);
        return path ? `file:${path}` : `icon:${gicon.to_string()}`;
    }

    const names = themedIconNames(gicon);
    if (names.length)
        return `theme:${names.join('|')}`;

    try {
        return `icon:${gicon.to_string()}`;
    } catch {
        return `icon:${gicon}`;
    }
}

function getCurrentIconTheme() {
    try {
        const settings = Gio.Settings.new('org.gnome.desktop.interface');
        return settings.get_string('icon-theme') || 'hicolor';
    } catch {
        return 'hicolor';
    }
}

function listDirectoryNames(path) {
    const names = [];
    try {
        const directory = Gio.File.new_for_path(path);
        const enumerator = directory.enumerate_children(
            'standard::name,standard::type',
            Gio.FileQueryInfoFlags.NONE,
            null);

        try {
            let info;
            while ((info = enumerator.next_file(null)) !== null) {
                if (info.get_file_type() === Gio.FileType.DIRECTORY)
                    names.push(info.get_name());
            }
        } finally {
            enumerator.close(null);
        }
    } catch {
        // Missing or inaccessible directories are expected.
    }

    return names;
}

function getIconSearchDirectories() {
    if (iconSearchDirectoriesCache)
        return iconSearchDirectoriesCache;

    const userDataDir = GLib.get_user_data_dir();
    const homeDir = GLib.get_home_dir();
    const xdgDataDirs = (GLib.getenv('XDG_DATA_DIRS') ?? '')
        .split(':')
        .filter(Boolean);

    const iconRoots = new Set([
        `${homeDir}/.icons`,
        `${homeDir}/.local/share/icons`,
        `${userDataDir}/icons`,
        `${userDataDir}/flatpak/exports/share/icons`,
        '/var/lib/flatpak/exports/share/icons',
        '/var/lib/snapd/desktop/icons',
        '/usr/local/share/icons',
        '/usr/share/icons',
        ...xdgDataDirs.map(dir => `${dir}/icons`),
    ]);

    const pixmapRoots = new Set([
        `${homeDir}/.local/share/pixmaps`,
        `${userDataDir}/pixmaps`,
        `${userDataDir}/flatpak/exports/share/pixmaps`,
        '/var/lib/flatpak/exports/share/pixmaps',
        '/var/lib/snapd/desktop/pixmaps',
        '/usr/local/share/pixmaps',
        '/usr/share/pixmaps',
        ...xdgDataDirs.map(dir => `${dir}/pixmaps`),
    ]);

    const currentTheme = getCurrentIconTheme();
    const preferredThemes = [currentTheme, 'hicolor', 'Adwaita'];
    const themePriority = theme => {
        const index = preferredThemes.indexOf(theme);
        return index === -1 ? preferredThemes.length : index;
    };

    const iconDirectories = [];
    for (const root of iconRoots) {
        if (!GLib.file_test(root, GLib.FileTest.IS_DIR))
            continue;

        const themes = listDirectoryNames(root).sort((a, b) => {
            const priorityDiff = themePriority(a) - themePriority(b);
            return priorityDiff || a.localeCompare(b);
        });

        for (const theme of themes) {
            const themeRoot = `${root}/${theme}`;
            const themeDirectories = [themeRoot];
            for (const size of ICON_SIZE_DIRECTORIES) {
                themeDirectories.push(`${themeRoot}/${size}/apps`);
                themeDirectories.push(`${themeRoot}/${size}`);
            }

            for (const directory of themeDirectories) {
                if (GLib.file_test(directory, GLib.FileTest.IS_DIR))
                    iconDirectories.push(directory);
            }
        }
    }

    const pixmapDirectories = [...pixmapRoots]
        .filter(path => GLib.file_test(path, GLib.FileTest.IS_DIR));

    iconSearchDirectoriesCache = {iconDirectories, pixmapDirectories};
    return iconSearchDirectoriesCache;
}

function findIconFile(name) {
    const rawName = stripToName(name);
    if (!rawName || isIgnoredProcessName(rawName))
        return null;

    if (iconFileCache.has(rawName))
        return iconFileCache.get(rawName);

    const names = [rawName];
    const lowerName = rawName.toLowerCase();
    if (lowerName !== rawName)
        names.push(lowerName);

    const {iconDirectories, pixmapDirectories} = getIconSearchDirectories();
    let iconPath = null;

    for (const candidateName of names) {
        for (const directory of iconDirectories) {
            for (const extension of ICON_EXTENSIONS) {
                const candidate = `${directory}/${candidateName}.${extension}`;
                if (GLib.file_test(candidate, GLib.FileTest.IS_REGULAR)) {
                    iconPath = candidate;
                    break;
                }
            }
            if (iconPath)
                break;
        }

        if (!iconPath) {
            for (const directory of pixmapDirectories) {
                for (const extension of ICON_EXTENSIONS) {
                    const candidate = `${directory}/${candidateName}.${extension}`;
                    if (GLib.file_test(candidate, GLib.FileTest.IS_REGULAR)) {
                        iconPath = candidate;
                        break;
                    }
                }
                if (iconPath)
                    break;
            }
        }

        if (!iconPath) {
            // A symbolic icon is still preferable to the generic executable icon.
            for (const directory of iconDirectories) {
                const candidate = `${directory}/${candidateName}-symbolic.svg`;
                if (GLib.file_test(candidate, GLib.FileTest.IS_REGULAR)) {
                    iconPath = candidate;
                    break;
                }
            }
        }

        if (iconPath)
            break;
    }

    iconFileCache.set(rawName, iconPath);
    return iconPath;
}

function splitCommandLine(commandLine) {
    if (!commandLine)
        return [];

    const tokens = [];
    const regex = /"([^"]*)"|'([^']*)'|([^\s]+)/g;
    let match;
    while ((match = regex.exec(commandLine)) !== null)
        tokens.push(match[1] ?? match[2] ?? match[3]);

    return tokens;
}

function commandNameTokens(commandLine) {
    const tokens = [];
    const rawTokens = [];
    const seen = new Set();
    const rawSeen = new Set();

    for (const rawToken of splitCommandLine(commandLine)) {
        const token = rawToken.trim();
        if (!token || token.startsWith('-') || token.includes('%'))
            continue;

        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token))
            continue;

        const basename = normalizeName(token);
        if (isIgnoredProcessName(basename))
            continue;

        if (['env', 'flatpak', 'snap'].includes(basename))
            continue;

        addNormalizedName(tokens, seen, token);
        addRawName(rawTokens, rawSeen, token);
    }

    return {tokens, rawTokens};
}

function makeDesktopEntry(appInfo) {
    if (!appInfo)
        return null;

    try {
        const filename = appInfo.get_filename?.() ?? null;
        const id = appInfo.get_id?.() ??
            (filename ? GLib.path_get_basename(filename) : null);
        if (!id && !filename)
            return null;

        const stem = normalizeName(id ?? filename);
        const rawStem = stripToName(id ?? filename);
        const executable = appInfo.get_executable?.() ?? null;
        const commandline = appInfo.get_commandline?.() ?? executable ?? '';
        const {tokens: execNames, rawTokens: rawExecNames} =
            commandNameTokens(commandline);
        if (executable) {
            const normalizedExecutable = normalizeName(executable);
            if (normalizedExecutable &&
                !execNames.includes(normalizedExecutable))
                execNames.unshift(normalizedExecutable);

            const rawExecutable = stripToName(executable);
            if (rawExecutable &&
                !rawExecNames.some(name =>
                    name.toLowerCase() === rawExecutable.toLowerCase())) {
                rawExecNames.unshift(rawExecutable);
            }
        }

        let startupWmClass = null;
        let declaredIcon = null;
        try {
            startupWmClass = appInfo.get_string?.('StartupWMClass');
        } catch {
            // Some app infos do not implement desktop entry string lookups.
        }
        try {
            declaredIcon = appInfo.get_string?.('Icon')?.trim() || null;
        } catch {
            // The entry may not declare an icon.
        }

        return {
            info: appInfo,
            id: (id ?? '').toLowerCase(),
            stem,
            rawStem,
            filename,
            execNames,
            rawExecNames,
            startupWmClass: normalizeName(startupWmClass),
            rawStartupWmClass: stripToName(startupWmClass),
            declaredIcon,
            name: normalizeName(appInfo.get_name?.()),
            icon: appInfo.get_icon?.() ?? null,
        };
    } catch {
        return null;
    }
}

function getDesktopEntries(forceRefresh = false) {
    const now = GLib.get_monotonic_time();
    if (!forceRefresh && desktopEntriesCache &&
        now - desktopEntriesCacheTime < 30_000_000)
        return desktopEntriesCache;

    const entries = [];
    const seenIds = new Set();
    let appInfos = [];
    try {
        appInfos = Gio.AppInfo.get_all();
    } catch {
        appInfos = [];
    }

    for (const appInfo of appInfos) {
        const entry = makeDesktopEntry(appInfo);
        if (!entry || seenIds.has(entry.id))
            continue;

        seenIds.add(entry.id);
        entries.push(entry);
    }

    desktopEntriesCache = entries;
    desktopEntriesCacheTime = now;
    return entries;
}

function extractSandboxIds(rawId) {
    const ids = [];
    if (!rawId)
        return ids;

    const value = String(rawId);
    ids.push(value);

    // Flatpak IDs look like app/org.example.App/arch/branch.
    const parts = value.split('/').filter(Boolean);
    if (parts.length >= 2 && parts[0] === 'app')
        ids.push(parts[1]);

    // Snap IDs often look like snap.name.name.
    if (value.startsWith('snap.'))
        ids.push(value.slice('snap.'.length));

    return ids;
}

function readProcessInfo(pid) {
    const result = {paths: [], names: []};
    if (!pid || pid <= 0)
        return result;

    try {
        const exePath = GLib.file_read_link(`/proc/${pid}/exe`);
        if (exePath &&
            !isIgnoredProcessName(normalizeName(GLib.path_get_basename(exePath)))) {
            result.paths.push(exePath);
            result.names.push(GLib.path_get_basename(exePath));
        }
    } catch {
        // Process may have exited or be inaccessible.
    }

    let args = [];
    try {
        const [ok, contents] = GLib.file_get_contents(`/proc/${pid}/cmdline`);
        if (ok) {
            args = new TextDecoder().decode(contents)
                .split('\0')
                .filter(Boolean);
        }
    } catch {
        // Ignore inaccessible command lines.
    }

    if (args.length) {
        const interpreter = normalizeName(args[0]);
        const isInterpreter = isIgnoredProcessName(interpreter);

        if (!isInterpreter) {
            result.names.push(GLib.path_get_basename(args[0]));
        } else {
            for (let i = 1; i < Math.min(args.length, 4); i++) {
                const arg = args[i];
                if (!arg || arg.startsWith('-'))
                    continue;

                const looksLikePath = arg.includes('/') ||
                    PROCESS_EXTENSIONS.test(arg);
                if (!looksLikePath)
                    continue;

                if (GLib.path_is_absolute(arg))
                    result.paths.push(arg);
                result.names.push(GLib.path_get_basename(arg));
                break;
            }
        }
    }

    try {
        const [ok, contents] = GLib.file_get_contents(`/proc/${pid}/comm`);
        if (ok)
            result.names.push(new TextDecoder().decode(contents).trim());
    } catch {
        // Ignore inaccessible comm files.
    }

    return result;
}

function collectWindowMetadata(windows) {
    const metadata = {
        identifiers: [],
        rawIdentifiers: [],
        rawIds: [],
        wmClasses: [],
        processPaths: [],
    };
    const seen = new Set();
    const rawSeen = new Set();
    const seenRaw = new Set();
    const seenPaths = new Set();
    const pids = new Set();

    for (const window of windows) {
        const tryCall = fn => {
            try {
                return fn();
            } catch {
                return null;
            }
        };

        const gtkApplicationId = tryCall(() => window.get_gtk_application_id?.());
        const sandboxedAppId = tryCall(() => window.get_sandboxed_app_id?.());
        const wmClass = tryCall(() => window.get_wm_class?.());
        const wmInstance = tryCall(() => window.get_wm_class_instance?.());
        const pid = tryCall(() => window.get_pid?.());

        for (const rawId of [
            ...extractSandboxIds(gtkApplicationId),
            ...extractSandboxIds(sandboxedAppId),
        ]) {
            if (!rawId || seenRaw.has(rawId))
                continue;
            seenRaw.add(rawId);
            metadata.rawIds.push(rawId);
            addNormalizedName(metadata.identifiers, seen, rawId);
            addRawName(metadata.rawIdentifiers, rawSeen, rawId);
        }

        for (const wm of [wmClass, wmInstance]) {
            if (!wm)
                continue;
            addNormalizedName(metadata.wmClasses, seen, wm);
            addNormalizedName(metadata.identifiers, seen, wm);
            addRawName(metadata.rawIdentifiers, rawSeen, wm);
        }

        if (typeof pid === 'number' && pid > 0)
            pids.add(pid);
    }

    for (const pid of pids) {
        const processInfo = readProcessInfo(pid);
        for (const name of processInfo.names) {
            addNormalizedName(metadata.identifiers, seen, name);
            addRawName(metadata.rawIdentifiers, rawSeen, name);
        }

        for (const path of processInfo.paths) {
            if (!path || seenPaths.has(path))
                continue;
            seenPaths.add(path);
            metadata.processPaths.push(path);

            const parent = GLib.path_get_dirname(path);
            const parentName = normalizeName(parent);
            if (parentName && !['.', '..'].includes(parentName) &&
                !IGNORED_DIRECTORY_NAMES.has(parentName)) {
                addNormalizedName(metadata.identifiers, seen, parentName);
                addRawName(metadata.rawIdentifiers, rawSeen, parentName);
            }
        }
    }

    return metadata;
}

function addEntryIdentifiers(entry, identifiers, seen, rawIdentifiers, rawSeen) {
    if (!entry)
        return;

    addNormalizedName(identifiers, seen, entry.stem);
    addNormalizedName(identifiers, seen, entry.name);
    for (const name of entry.execNames)
        addNormalizedName(identifiers, seen, name);
    if (entry.startupWmClass)
        addNormalizedName(identifiers, seen, entry.startupWmClass);

    if (!rawIdentifiers)
        return;

    addRawName(rawIdentifiers, rawSeen, entry.rawStem);
    for (const name of entry.rawExecNames ?? [])
        addRawName(rawIdentifiers, rawSeen, name);
    if (entry.rawStartupWmClass)
        addRawName(rawIdentifiers, rawSeen, entry.rawStartupWmClass);
}

function fuzzyMatchScore(entry, candidate) {
    const entryNames = [
        entry.stem,
        ...entry.execNames,
        entry.startupWmClass,
    ].filter(Boolean);

    let best = 0;
    for (const rawName of entryNames) {
        const name = normalizeName(rawName);
        if (!name || name.length < 3 || candidate.length < 3)
            continue;

        if (name === candidate)
            return 100;

        if (candidate.startsWith(`${name}-`) || name.startsWith(`${candidate}-`))
            best = Math.max(best, 55);

        const nameTokens = name.split(/[-_.]+/).filter(Boolean);
        const candidateTokens = candidate.split(/[-_.]+/).filter(Boolean);
        if (nameTokens[0] && nameTokens[0] === candidateTokens[0] &&
            nameTokens[0].length >= 4) {
            best = Math.max(best, 35);
        }
    }

    return best;
}

function scoreDesktopEntry(entry, metadata, identifiers) {
    let best = 0;

    for (const rawId of metadata.rawIds) {
        const normalizedId = normalizeName(rawId);
        if (normalizedId &&
            (entry.id === normalizedId || entry.stem === normalizedId))
            best = Math.max(best, 120);
    }

    for (const wmClass of metadata.wmClasses) {
        if (entry.stem === wmClass)
            best = Math.max(best, 110);
        if (entry.startupWmClass === wmClass)
            best = Math.max(best, 115);
        if (entry.execNames.includes(wmClass))
            best = Math.max(best, 105);
    }

    for (const candidate of identifiers) {
        if (entry.stem === candidate || entry.id === candidate)
            best = Math.max(best, 100);
        if (entry.startupWmClass === candidate)
            best = Math.max(best, 95);
        if (entry.execNames.includes(candidate))
            best = Math.max(best, 90);
        if (entry.name === candidate)
            best = Math.max(best, 80);
        best = Math.max(best, fuzzyMatchScore(entry, candidate));
    }

    for (const processPath of metadata.processPaths) {
        const basePath = processPath.toLowerCase();
        if (entry.filename &&
            entry.filename.toLowerCase() === basePath)
            best = Math.max(best, 120);
    }

    return best;
}

function findDesktopEntry(metadata, identifiers, appInfo) {
    if (appInfo) {
        const entry = makeDesktopEntry(appInfo);
        if (entry)
            return entry;
    }

    const search = entries => {
        let bestEntry = null;
        let bestScore = 0;

        for (const entry of entries) {
            const score = scoreDesktopEntry(entry, metadata, identifiers);
            if (score > bestScore) {
                bestScore = score;
                bestEntry = entry;
            }
        }

        return bestEntry;
    };

    let matchedEntry = search(getDesktopEntries());
    if (!matchedEntry) {
        // The application may have been installed after the shell started.
        matchedEntry = search(getDesktopEntries(true));
    }

    return matchedEntry;
}

function candidateNameVariants(candidates) {
    const variants = [];
    const seen = new Set();
    for (const candidate of candidates) {
        const rawName = stripToName(candidate);
        if (!rawName || rawName.length < 2 || isIgnoredProcessName(rawName))
            continue;

        for (const variant of [rawName, rawName.toLowerCase()]) {
            if (seen.has(variant))
                continue;
            seen.add(variant);
            variants.push(variant);
        }
    }

    return variants;
}

function findAppLocalIcon(candidates, metadata) {
    const variants = candidateNameVariants(candidates);
    const directories = [];
    const seenDirectories = new Set();

    const addDirectory = directory => {
        if (!directory || seenDirectories.has(directory))
            return;
        if (!GLib.file_test(directory, GLib.FileTest.IS_DIR))
            return;

        seenDirectories.add(directory);
        directories.push(directory);
    };

    const userDataDir = GLib.get_user_data_dir();
    const dataRoots = new Set([
        '/usr/share',
        '/usr/local/share',
        userDataDir,
        '/usr/lib',
        '/usr/lib64',
        '/opt',
    ]);

    for (const candidate of variants) {
        if (!candidate || IGNORED_DIRECTORY_NAMES.has(candidate.toLowerCase()))
            continue;

        for (const root of dataRoots)
            addDirectory(`${root}/${candidate}`);

        for (const processPath of metadata.processPaths) {
            const processDir = GLib.path_get_dirname(processPath);
            addDirectory(processDir);
            addDirectory(`${processDir}/icons`);
            addDirectory(`${processDir}/pixmaps`);

            const parentDir = GLib.path_get_dirname(processDir);
            addDirectory(`${parentDir}/${candidate}`);
        }
    }

    for (const processPath of metadata.processPaths) {
        const processDir = GLib.path_get_dirname(processPath);
        addDirectory(processDir);
    }

    for (const directory of directories) {
        for (const candidate of variants) {
            for (const subdir of APP_LOCAL_ICON_SUBDIRS) {
                for (const extension of ICON_EXTENSIONS) {
                    const base = subdir ? `${directory}/${subdir}` : directory;
                    const iconPath = `${base}/${candidate}.${extension}`;
                    if (GLib.file_test(iconPath, GLib.FileTest.IS_REGULAR))
                        return iconPath;
                }
            }

            // Some applications ship their icon inside an hicolor layout.
            for (const layout of [
                'icons/hicolor/scalable/apps',
                'icons/hicolor/48x48/apps',
                'icons/hicolor/64x64/apps',
                'share/icons/hicolor/scalable/apps',
            ]) {
                for (const extension of ICON_EXTENSIONS) {
                    const iconPath =
                        `${directory}/${layout}/${candidate}.${extension}`;
                    if (GLib.file_test(iconPath, GLib.FileTest.IS_REGULAR))
                        return iconPath;
                }
            }
        }
    }

    return null;
}

function makeFileIcon(path) {
    return Gio.FileIcon.new(Gio.File.new_for_path(path));
}

function isSpecificIconAvailable(icon) {
    if (!icon || isGenericIcon(icon))
        return false;

    if (isFileIcon(icon))
        return isUsableIcon(icon);

    const names = themedIconNames(icon).filter(name => !isGenericIconName(name));
    if (!names.length)
        return isUsableIcon(icon);

    return names.some(name => !!findIconFile(name));
}

function resolveSpecificIcon(entry, identifiers, rawIdentifiers) {
    if (entry?.declaredIcon && entry.icon &&
        !isMissingDefaultIcon(entry.icon)) {
        if (isFileIcon(entry.icon)) {
            if (isUsableIcon(entry.icon))
                return entry.icon;
        } else if (themedIconNames(entry.icon).length) {
            return entry.icon;
        }
    }

    if (isSpecificIconAvailable(entry?.icon))
        return entry.icon;

    const candidates = [
        ...rawIdentifiers,
        ...candidateNameVariants(identifiers),
    ];

    for (const candidate of candidates) {
        const iconPath = findIconFile(candidate);
        if (iconPath)
            return makeFileIcon(iconPath);
    }

    return null;
}

function computeResolvedIcon(app, appInfo, windows) {
    const originalIcon = appInfo?.get_icon?.() ??
        app.get_icon?.() ??
        app.icon ??
        null;

    if (isUsableIcon(originalIcon) && !isGenericIcon(originalIcon))
        return null;

    const metadata = collectWindowMetadata(windows);
    const identifiers = [...metadata.identifiers];
    const seen = new Set(identifiers);
    const rawIdentifiers = [...metadata.rawIdentifiers];
    const rawSeen = new Set(rawIdentifiers.map(name => name.toLowerCase()));

    addEntryIdentifiers(makeDesktopEntry(appInfo), identifiers, seen,
        rawIdentifiers, rawSeen);
    const entry = findDesktopEntry(metadata, identifiers, appInfo);
    addEntryIdentifiers(entry, identifiers, seen, rawIdentifiers, rawSeen);

    let resolvedIcon = resolveSpecificIcon(entry, identifiers, rawIdentifiers);

    if (!resolvedIcon) {
        const iconPath = findAppLocalIcon(rawIdentifiers, metadata);
        if (iconPath)
            resolvedIcon = makeFileIcon(iconPath);
    }

    if (!resolvedIcon)
        return null;

    return {
        gicon: resolvedIcon,
        key: iconKey(resolvedIcon),
        fallbackIconName: 'application-x-executable',
    };
}

/**
 * Resolve a specific icon for an application whose shell/dock icon is generic.
 *
 * @param {Shell.App} app A shell application (including window-backed apps).
 * @param {boolean} [force] Recompute the cached result.
 * @returns {{gicon: Gio.Icon, key: string, fallbackIconName: string}|null}
 */
export function resolveAppIcon(app, force = false) {
    if (!app)
        return null;

    if (!force && resolvedIcons.has(app))
        return resolvedIcons.get(app);

    let result = null;
    try {
        const appInfo = app.appInfo ??
            app.get_app_info?.() ??
            null;
        const windows = app.get_windows?.() ?? [];
        result = computeResolvedIcon(app, appInfo, windows);
    } catch (e) {
        logError(e, 'Failed to resolve application icon');
        result = null;
    }

    resolvedIcons.set(app, result);
    return result;
}
