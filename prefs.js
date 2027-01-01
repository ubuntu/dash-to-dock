// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';
import Adw from 'gi://Adw';

import {
    ExtensionPreferences,

    // Use __ () and N__() for the extension gettext domain, and reuse
    // the shell domain with the default _() and N_()
    gettext as __,
} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const SCALE_UPDATE_TIMEOUT = 500;
const DEFAULT_ICONS_SIZES = [128, 96, 64, 48, 32, 24, 16];

const TransparencyMode = Object.freeze({
    DEFAULT: 0,
    FIXED: 1,
    DYNAMIC: 3,
});

// Enum value 2 does not exist in gschema.xml; map ComboRow indices explicitly.
const TRANSPARENCY_MODES = Object.freeze([
    TransparencyMode.DEFAULT,
    TransparencyMode.FIXED,
    TransparencyMode.DYNAMIC,
]);

const RunningIndicatorStyle = Object.freeze({
    DEFAULT: 0,
    DOTS: 1,
    SQUARES: 2,
    DASHES: 3,
    SEGMENTED: 4,
    SOLID: 5,
    CILIORA: 6,
    METRO: 7,
    BINARY: 8,
    DOT: 9,
});

const AUTOHIDE_RESET_KEYS = [
    'intellihide',
    'autohide',
    'intellihide-mode',
    'autohide-in-fullscreen',
    'show-dock-urgent-notify',
    'require-pressure-to-show',
    'animation-time',
    'show-delay',
    'hide-delay',
    'pressure-threshold',
];

const HOTKEYS_RESET_KEYS = [
    'shortcut',
    'shortcut-text',
    'hotkeys-overlay',
    'hotkeys-show-dock',
    'shortcut-timeout',
];

const MIDDLE_CLICK_RESET_KEYS = [
    'shift-click-action',
    'middle-click-action',
    'shift-middle-click-action',
];

const MonitorsConfig = GObject.registerClass({
    Signals: {
        'updated': {},
    },
}, class MonitorsConfig extends GObject.Object {
    static get XML_INTERFACE() {
        return '<node>\
            <interface name="org.gnome.Mutter.DisplayConfig">\
                <method name="GetCurrentState">\
                <arg name="serial" direction="out" type="u" />\
                <arg name="monitors" direction="out" type="a((ssss)a(siiddada{sv})a{sv})" />\
                <arg name="logical_monitors" direction="out" type="a(iiduba(ssss)a{sv})" />\
                <arg name="properties" direction="out" type="a{sv}" />\
                </method>\
                <signal name="MonitorsChanged" />\
            </interface>\
        </node>';
    }

    static get ProxyWrapper() {
        return Gio.DBusProxy.makeProxyWrapper(MonitorsConfig.XML_INTERFACE);
    }

    constructor() {
        super();

        this._destroyed = false;
        this._monitorsConfigProxy = new MonitorsConfig.ProxyWrapper(
            Gio.DBus.session,
            'org.gnome.Mutter.DisplayConfig',
            '/org/gnome/Mutter/DisplayConfig'
        );

        this._monitorsChangedId = this._monitorsConfigProxy.connectSignal(
            'MonitorsChanged', () => this._updateResources());

        this._primaryMonitor = null;
        this._monitors = [];
        this._logicalMonitors = [];

        this._updateResources();
    }

    destroy() {
        this._destroyed = true;
        if (this._monitorsChangedId) {
            this._monitorsConfigProxy.disconnectSignal(this._monitorsChangedId);
            this._monitorsChangedId = 0;
        }
    }

    _updateResources() {
        this._monitorsConfigProxy.GetCurrentStateRemote((resources, err) => {
            if (this._destroyed)
                return;

            if (err) {
                logError(err);
                return;
            }

            this._monitors = [];
            this._primaryMonitor = null;

            const [serial_, monitors, logicalMonitors] = resources;
            let index = 0;
            for (const monitor of monitors) {
                const [monitorSpecs, modes_, props] = monitor;
                const [connector, vendor, product, serial] = monitorSpecs;
                this._monitors.push({
                    index: index++,
                    active: false,
                    connector, vendor, product, serial,
                    displayName: props['display-name']?.unpack() ?? connector,
                });
            }

            for (const logicalMonitor of logicalMonitors) {
                const [x_, y_, scale_, transform_, isPrimary, monitorsSpecs] =
                    logicalMonitor;

                // We only care about the first one really
                for (const monitorSpecs of monitorsSpecs) {
                    const [connector, vendor, product, serial] = monitorSpecs;
                    const monitor = this._monitors.find(m =>
                        m.connector === connector && m.vendor === vendor &&
                        m.product === product && m.serial === serial);

                    if (monitor) {
                        monitor.active = true;
                        monitor.isPrimary = isPrimary;
                        if (monitor.isPrimary)
                            this._primaryMonitor = monitor;
                        break;
                    }
                }
            }

            const activeMonitors = this._monitors.filter(m => m.active);
            if (activeMonitors.length > 1 && logicalMonitors.length === 1 && this._primaryMonitor) {
                // We're in cloning mode, so let's just activate the primary monitor
                this._monitors.forEach(m => (m.active = false));
                this._primaryMonitor.active = true;
            }

            this._updateMonitorsIndexes();
            this.emit('updated');
        });
    }

    _updateMonitorsIndexes() {
        // Follow the old Gdk indexing strategy where the primary monitor has index 0.
        if (!this._monitors.length)
            return;

        const primary = this._primaryMonitor ??
            this._monitors.find(m => m.active) ??
            this._monitors[0];
        const {index: primaryMonitorIndex} = primary;
        for (const monitor of this._monitors) {
            let {index} = monitor;
            index -= primaryMonitorIndex;

            if (index < 0)
                index += this._monitors.length;

            monitor.index = index;
        }
    }

    get primaryMonitor() {
        return this._primaryMonitor;
    }

    get monitors() {
        return this._monitors;
    }
});

/**
 * @param {Gio.Settings} settings
 */
function setShortcut(settings) {
    const shortcutText = settings.get_string('shortcut-text');
    const [success, key, mods] = Gtk.accelerator_parse(shortcutText);

    if (success && Gtk.accelerator_valid(key, mods)) {
        const shortcut = Gtk.accelerator_name(key, mods);
        settings.set_strv('shortcut', [shortcut]);
    } else {
        settings.set_strv('shortcut', []);
    }
}

const DockSettings = GObject.registerClass(class DashToDockSettings extends GObject.Object {
    _init(extensionPreferences, window) {
        super._init();

        this._extensionPreferences = extensionPreferences;
        this._window = window;
        this._settings = extensionPreferences.getSettings(
            'org.gnome.shell.extensions.dash-to-dock');
        this._appSwitcherSettings = new Gio.Settings({schema_id: 'org.gnome.shell.app-switcher'});
        this._rtl = Gtk.Widget.get_default_direction() === Gtk.TextDirection.RTL;
        this._updatingSettings = false;
        this._suppressShortcutSync = false;
        this._settingsSignals = [];
        this._appSwitcherSignals = [];
        this._monitors = [];
        this._pendingDebouncedWrites = new Map();

        this._builder = new Gtk.Builder();
        this._builder.set_translation_domain(
            extensionPreferences.metadata['gettext-domain']);
        this._builder.add_from_file(`${extensionPreferences.path}/Settings.ui`);

        this.pages = [
            this._builder.get_object('page_position'),
            this._builder.get_object('page_launchers'),
            this._builder.get_object('page_behavior'),
            this._builder.get_object('page_appearance'),
            this._builder.get_object('page_about'),
        ];

        this._monitorsConfig = new MonitorsConfig();
        this._monitorsUpdatedId = this._monitorsConfig.connect(
            'updated', () => this._updateMonitorsSettings());

        this._bindSettings();
    }

    destroy() {
        this._flushPendingWrites();

        for (const id of this._settingsSignals)
            this._settings.disconnect(id);
        this._settingsSignals = [];

        for (const id of this._appSwitcherSignals)
            this._appSwitcherSettings.disconnect(id);
        this._appSwitcherSignals = [];

        if (this._monitorsConfig) {
            if (this._monitorsUpdatedId) {
                this._monitorsConfig.disconnect(this._monitorsUpdatedId);
                this._monitorsUpdatedId = 0;
            }
            this._monitorsConfig.destroy();
            this._monitorsConfig = null;
        }

        this._window = null;
    }

    _cancelPendingWrite(key) {
        const pending = this._pendingDebouncedWrites.get(key);
        if (!pending)
            return;
        if (pending.timeoutId)
            GLib.source_remove(pending.timeoutId);
        this._pendingDebouncedWrites.delete(key);
    }

    _clearPendingWrites() {
        for (const key of [...this._pendingDebouncedWrites.keys()])
            this._cancelPendingWrite(key);
    }

    _flushPendingWrites() {
        const entries = [...this._pendingDebouncedWrites.entries()];
        this._pendingDebouncedWrites.clear();
        for (const [, pending] of entries) {
            if (pending.timeoutId)
                GLib.source_remove(pending.timeoutId);
            pending.apply();
        }
    }

    _withUpdatingSettings(callback) {
        const prev = this._updatingSettings;
        this._updatingSettings = true;
        try {
            return callback();
        } finally {
            this._updatingSettings = prev;
        }
    }

    _connectSetting(signal, callback) {
        const id = this._settings.connect(signal, callback);
        this._settingsSignals.push(id);
        return id;
    }

    _bindEnumCombo(comboId, key, enumValues = null) {
        const combo = this._builder.get_object(comboId);
        const valueToIndex = val => {
            if (!enumValues)
                return val;
            const idx = enumValues.indexOf(val);
            return idx >= 0 ? idx : 0;
        };
        const indexToValue = idx => enumValues ? enumValues[idx] : idx;

        const syncFromSettings = () => {
            const idx = valueToIndex(this._settings.get_enum(key));
            if (combo.selected === idx)
                return;
            this._withUpdatingSettings(() => combo.set_selected(idx));
        };

        syncFromSettings();
        combo.connect('notify::selected', () => {
            if (this._updatingSettings || combo.selected === Gtk.INVALID_LIST_POSITION)
                return;
            const val = indexToValue(combo.selected);
            if (val !== undefined && this._settings.get_enum(key) !== val)
                this._settings.set_enum(key, val);
        });
        this._connectSetting(`changed::${key}`, syncFromSettings);
        return combo;
    }

    _bindDebouncedScale(scaleId, key, isInt) {
        const scale = this._builder.get_object(scaleId);
        const getter = () => isInt
            ? this._settings.get_int(key)
            : this._settings.get_double(key);
        const setter = val => {
            if (isInt)
                this._settings.set_int(key, Math.round(val));
            else
                this._settings.set_double(key, val);
        };

        const syncFromSettings = () => {
            this._cancelPendingWrite(key);
            const target = getter();
            if (Math.abs(scale.get_value() - target) <= 1e-6)
                return;
            this._withUpdatingSettings(() => scale.set_value(target));
        };

        syncFromSettings();
        scale.connect('value-changed', () => {
            if (this._updatingSettings)
                return;
            this._cancelPendingWrite(key);
            const pendingValue = isInt ? Math.round(scale.get_value()) : scale.get_value();
            const apply = () => {
                this._pendingDebouncedWrites.delete(key);
                setter(pendingValue);
            };
            const timeoutId = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT, SCALE_UPDATE_TIMEOUT, () => {
                    apply();
                    return GLib.SOURCE_REMOVE;
                });
            this._pendingDebouncedWrites.set(key, {timeoutId, apply});
        });
        this._connectSetting(`changed::${key}`, syncFromSettings);
        return scale;
    }

    _bindColorButton(buttonId, key) {
        const button = this._builder.get_object(buttonId);
        const syncFromSettings = () => {
            const rgba = new Gdk.RGBA();
            if (!rgba.parse(this._settings.get_string(key)))
                return;
            this._withUpdatingSettings(() => button.set_rgba(rgba));
        };

        syncFromSettings();
        button.connect('notify::rgba', widget => {
            if (this._updatingSettings)
                return;
            const css = widget.rgba.to_string();
            if (this._settings.get_string(key) !== css)
                this._settings.set_string(key, css);
        });
        this._connectSetting(`changed::${key}`, syncFromSettings);
        return button;
    }

    _resetKeys(keys) {
        const suppressShortcut = keys.includes('shortcut') && keys.includes('shortcut-text');
        const prevSuppress = this._suppressShortcutSync;
        if (suppressShortcut)
            this._suppressShortcutSync = true;
        try {
            for (const key of keys) {
                this._cancelPendingWrite(key);
                this._settings.reset(key);
            }
        } finally {
            this._suppressShortcutSync = prevSuppress;
        }
    }

    _resetAllSettings() {
        this._clearPendingWrites();
        const schema = this._settings.settings_schema;
        if (schema)
            this._resetKeys(schema.list_keys());
    }

    _confirmResetAll() {
        const heading = __('Reset all settings?');
        const body = __('All Dash to Dock preferences will be restored to their default values.');
        let dialog;

        if (Adw.AlertDialog) {
            dialog = new Adw.AlertDialog({heading, body});
        } else {
            dialog = new Adw.MessageDialog({
                transient_for: this._window,
                modal: true,
                heading,
                body,
            });
        }

        dialog.add_response('cancel', __('Cancel'));
        dialog.add_response('reset', __('Reset'));
        dialog.set_response_appearance('reset', Adw.ResponseAppearance.DESTRUCTIVE);
        dialog.set_default_response('cancel');
        dialog.set_close_response('cancel');
        dialog.connect('response', (_dlg, response) => {
            if (response === 'reset')
                this._resetAllSettings();
        });

        if (Adw.AlertDialog)
            dialog.present(this._window);
        else
            dialog.present();
    }

    _applyPreset(preset) {
        for (const [key, value] of Object.entries(preset)) {
            if (typeof value === 'boolean')
                this._settings.set_boolean(key, value);
            else if (typeof value === 'number')
                this._settings.set_enum(key, value);
        }
    }

    _updateMonitorsSettings() {
        const preferredMonitor = this._settings.get_int('preferred-monitor');
        const preferredMonitorByConnector = this._settings.get_string('preferred-monitor-by-connector');
        const dockMonitorCombo = this._builder.get_object('dock_monitor_combo');
        const model = this._builder.get_object('dock_monitor_model');

        this._withUpdatingSettings(() => {
            this._monitors = [];
            const labels = [];
            let primaryIndex = -1;
            let selectedIndex = -1;

            for (const monitor of this._monitorsConfig.monitors) {
                if (!monitor.active && monitor.index !== preferredMonitor)
                    continue;

                if (monitor.isPrimary) {
                    /* TRANSLATORS: This will be followed by Display Name - Connector. */
                    labels.push(`${__('Primary monitor: ') + monitor.displayName} - ${monitor.connector}`);
                    primaryIndex = this._monitors.length;
                } else {
                    /* TRANSLATORS: Followed by monitor index, Display Name - Connector. */
                    labels.push(`${__('Secondary monitor ') + (monitor.index + 1)} - ${
                        monitor.displayName} - ${monitor.connector}`);
                }

                this._monitors.push(monitor);

                if (monitor.index === preferredMonitor ||
                    (preferredMonitor === -2 && preferredMonitorByConnector === monitor.connector))
                    selectedIndex = this._monitors.length - 1;
            }

            if (selectedIndex < 0 && primaryIndex >= 0)
                selectedIndex = primaryIndex;

            model.splice(0, model.get_n_items(), labels);
            dockMonitorCombo.set_selected(
                selectedIndex >= 0 ? selectedIndex : Gtk.INVALID_LIST_POSITION);
        });
    }

    _updateScrollActionWarning() {
        const fixed = this._settings.get_boolean('icon-size-fixed');
        this._builder.get_object('note_about_fixed_size_icon_row').set_visible(fixed);
    }

    _updateOpacityUi() {
        const mode = this._settings.get_enum('transparency-mode');
        const isFixed = mode === TransparencyMode.FIXED;
        const isDynamic = mode === TransparencyMode.DYNAMIC;

        this._builder.get_object('custom_opacity_row').set_visible(isFixed);
        this._builder.get_object('customize_alphas_row').set_visible(isDynamic);
        this._builder.get_object('min_alpha_row').set_visible(isDynamic);
        this._builder.get_object('max_alpha_row').set_visible(isDynamic);
    }

    _updateEmblemsSensitivity() {
        const emblems = this._settings.get_boolean('show-icons-emblems');
        const counter = this._settings.get_boolean('show-icons-notifications-counter');
        this._builder.get_object('notifications_counter_row').set_sensitive(emblems);
        this._builder.get_object('applications_override_counter_row').set_sensitive(emblems && counter);
    }

    _updateLocationsSensitivity() {
        const showTrash = this._settings.get_boolean('show-trash');
        const showMounts = this._settings.get_boolean('show-mounts');
        this._builder.get_object('show_only_mounted_devices_row').set_sensitive(showMounts);
        this._builder.get_object('show_network_volumes_row').set_sensitive(showMounts);
        this._builder.get_object('isolate_locations_row').set_sensitive(showTrash || showMounts);
    }

    _updateAutohideSensitivity() {
        const enabled = !this._settings.get_boolean('dock-fixed');
        const autohide = this._settings.get_boolean('autohide');
        const intellihide = this._settings.get_boolean('intellihide');
        const requirePressure = this._settings.get_boolean('require-pressure-to-show');

        this._builder.get_object('autohide_row').set_sensitive(enabled);
        this._builder.get_object('intellihide_row').set_sensitive(enabled);
        this._builder.get_object('intellihide_mode_combo').set_sensitive(enabled && intellihide);
        this._builder.get_object('autohide_in_fullscreen_row').set_sensitive(enabled && autohide);
        this._builder.get_object('show_dock_urgent_notify_row').set_sensitive(enabled && autohide);
        this._builder.get_object('require_pressure_row').set_sensitive(enabled && autohide);
        this._builder.get_object('animation_duration_spinrow').set_sensitive(enabled);
        this._builder.get_object('hide_timeout_spinrow').set_sensitive(enabled);
        this._builder.get_object('show_timeout_spinrow').set_sensitive(enabled && !requirePressure);
        this._builder.get_object('pressure_threshold_spinrow').set_sensitive(enabled && requirePressure);
        this._builder.get_object('reset_autohide_row').set_sensitive(enabled);
    }

    _updateRunningIndicatorsSensitivity() {
        const customStyle = this._settings.get_enum('running-indicator-style') !==
            RunningIndicatorStyle.DEFAULT;
        const customizeDots = this._settings.get_boolean('custom-theme-customize-running-dots');

        this._builder.get_object('dominant_color_row').set_sensitive(customStyle);
        this._builder.get_object('dot_style_row').set_sensitive(customStyle);
        for (const rowId of ['dot_color_row', 'dot_border_color_row', 'dot_border_width_spinrow'])
            this._builder.get_object(rowId).set_sensitive(customStyle && customizeDots);
    }

    _bindSettings() {
        // Quick Layout Presets
        this._builder.get_object('preset_floating_button').connect('clicked', () => {
            this._applyPreset({
                'apply-custom-theme': false,
                'extend-height': false,
                'dock-fixed': false,
                'autohide': true,
                'intellihide': true,
                'custom-theme-shrink': true,
                'transparency-mode': TransparencyMode.DYNAMIC,
            });
        });
        this._builder.get_object('preset_panel_button').connect('clicked', () => {
            this._applyPreset({
                'extend-height': true,
                'dock-fixed': true,
                'always-center-icons': false,
                'custom-theme-shrink': true,
            });
        });
        this._builder.get_object('preset_centered_button').connect('clicked', () => {
            this._applyPreset({
                'apply-custom-theme': false,
                'extend-height': false,
                'dock-fixed': true,
                'custom-theme-shrink': false,
                'transparency-mode': TransparencyMode.DEFAULT,
            });
        });

        // Page 1: Position and size
        this._settings.bind('multi-monitor',
            this._builder.get_object('multi_monitor_row'),
            'active',
            Gio.SettingsBindFlags.DEFAULT);
        this._settings.bind('multi-monitor',
            this._builder.get_object('dock_monitor_combo'),
            'sensitive',
            Gio.SettingsBindFlags.INVERT_BOOLEAN | Gio.SettingsBindFlags.GET);

        const dockMonitorCombo = this._builder.get_object('dock_monitor_combo');
        dockMonitorCombo.connect('notify::selected', () => {
            if (!this._monitors.length || this._updatingSettings)
                return;
            const monitor = this._monitors[dockMonitorCombo.selected];
            if (!monitor)
                return;

            this._withUpdatingSettings(() => {
                this._settings.set_string('preferred-monitor-by-connector', monitor.connector);
                this._settings.set_int('preferred-monitor', -2);
            });
        });
        this._updateMonitorsSettings();
        this._connectSetting('changed::preferred-monitor', () => this._updateMonitorsSettings());
        this._connectSetting('changed::preferred-monitor-by-connector', () => this._updateMonitorsSettings());

        // Left and Right labels are swapped in RTL locales to match StSide semantics.
        const positionLabels = this._rtl
            ? [__('Top'), __('Left'), __('Bottom'), __('Right')]
            : [__('Top'), __('Right'), __('Bottom'), __('Left')];
        this._builder.get_object('dock_position_model').splice(0, 0, positionLabels);
        this._bindEnumCombo('dock_position_combo', 'dock-position');

        // Intelligent autohide
        this._settings.bind('dock-fixed',
            this._builder.get_object('intelligent_autohide_row'),
            'active',
            Gio.SettingsBindFlags.INVERT_BOOLEAN);
        this._settings.bind('autohide',
            this._builder.get_object('autohide_row'),
            'active',
            Gio.SettingsBindFlags.NO_SENSITIVITY);
        this._settings.bind('intellihide',
            this._builder.get_object('intellihide_row'),
            'active',
            Gio.SettingsBindFlags.NO_SENSITIVITY);
        this._bindEnumCombo('intellihide_mode_combo', 'intellihide-mode');

        this._settings.bind('autohide-in-fullscreen',
            this._builder.get_object('autohide_in_fullscreen_row'),
            'active',
            Gio.SettingsBindFlags.NO_SENSITIVITY);
        this._settings.bind('show-dock-urgent-notify',
            this._builder.get_object('show_dock_urgent_notify_row'),
            'active',
            Gio.SettingsBindFlags.NO_SENSITIVITY);
        this._settings.bind('require-pressure-to-show',
            this._builder.get_object('require_pressure_row'),
            'active',
            Gio.SettingsBindFlags.NO_SENSITIVITY);

        this._settings.bind('animation-time',
            this._builder.get_object('animation_duration_spinrow'),
            'value',
            Gio.SettingsBindFlags.NO_SENSITIVITY);
        this._settings.bind('hide-delay',
            this._builder.get_object('hide_timeout_spinrow'),
            'value',
            Gio.SettingsBindFlags.NO_SENSITIVITY);
        this._settings.bind('show-delay',
            this._builder.get_object('show_timeout_spinrow'),
            'value',
            Gio.SettingsBindFlags.NO_SENSITIVITY);
        this._settings.bind('pressure-threshold',
            this._builder.get_object('pressure_threshold_spinrow'),
            'value',
            Gio.SettingsBindFlags.NO_SENSITIVITY);
        this._updateAutohideSensitivity();
        for (const key of ['dock-fixed', 'autohide', 'intellihide', 'require-pressure-to-show'])
            this._connectSetting(`changed::${key}`, () => this._updateAutohideSensitivity());
        this._builder.get_object('reset_autohide_button').connect(
            'clicked', () => this._resetKeys(AUTOHIDE_RESET_KEYS));

        // Size options
        const dockSizeScale = this._bindDebouncedScale(
            'dock_size_scale', 'height-fraction', false);
        dockSizeScale.add_mark(0.9, Gtk.PositionType.TOP, null);
        dockSizeScale.set_format_value_func((_, value) => `${Math.round(value * 100)} %`);

        const iconSizeScale = this._bindDebouncedScale(
            'icon_size_scale', 'dash-max-icon-size', true);
        iconSizeScale.set_range(8, DEFAULT_ICONS_SIZES[0]);
        DEFAULT_ICONS_SIZES.forEach(val => {
            iconSizeScale.add_mark(val, Gtk.PositionType.TOP, val.toString());
        });
        iconSizeScale.set_format_value_func((_, value) => `${Math.round(value)} px`);

        const previewSizeScale = this._builder.get_object('preview_size_scale');
        const syncPreviewSize = () => {
            const target = this._settings.get_double('preview-size-scale');
            if (Math.abs(previewSizeScale.get_value() - target) <= 1e-6)
                return;
            this._withUpdatingSettings(() => previewSizeScale.set_value(target));
        };
        syncPreviewSize();
        previewSizeScale.set_format_value_func(
            (_, value) => value === 0 ? 'auto' : value.toFixed(2));
        previewSizeScale.connect('value-changed', () => {
            if (!this._updatingSettings)
                this._settings.set_double('preview-size-scale', previewSizeScale.get_value());
        });
        this._connectSetting('changed::preview-size-scale', syncPreviewSize);

        if (this._rtl) {
            dockSizeScale.set_value_pos(Gtk.PositionType.LEFT);
            iconSizeScale.set_value_pos(Gtk.PositionType.LEFT);
            // Workaround for incorrect mark rendering in RTL when a mark exceeds 100.
            iconSizeScale.set_flippable(false);
            iconSizeScale.set_inverted(true);
        }

        this._settings.bind('extend-height',
            this._builder.get_object('dock_size_extend_row'),
            'active',
            Gio.SettingsBindFlags.DEFAULT);
        this._settings.bind('extend-height',
            this._builder.get_object('dock_size_row'),
            'sensitive',
            Gio.SettingsBindFlags.INVERT_BOOLEAN | Gio.SettingsBindFlags.GET);
        this._settings.bind('always-center-icons',
            this._builder.get_object('dock_center_icons_row'),
            'active',
            Gio.SettingsBindFlags.NO_SENSITIVITY);
        this._settings.bind('extend-height',
            this._builder.get_object('dock_center_icons_row'),
            'sensitive',
            Gio.SettingsBindFlags.GET);
        this._settings.bind('icon-size-fixed',
            this._builder.get_object('icon_size_fixed_row'),
            'active',
            Gio.SettingsBindFlags.DEFAULT);

        // Page 2: Launchers
        this._settings.bind('show-favorites',
            this._builder.get_object('show_favorite_row'),
            'active',
            Gio.SettingsBindFlags.DEFAULT);
        this._settings.bind('show-running',
            this._builder.get_object('show_running_row'),
            'active',
            Gio.SettingsBindFlags.DEFAULT);
        this._settings.bind('show-windows-preview',
            this._builder.get_object('windows_preview_row'),
            'active',
            Gio.SettingsBindFlags.DEFAULT);

        const isolationRow = this._builder.get_object('application_button_isolation_row');
        const hasIsolationOverride = () =>
            this._settings.get_user_value('isolate-workspaces') !== null;
        const gnomeIsolation = () =>
            this._appSwitcherSettings.get_boolean('current-workspace-only');
        const followGnomeSubtitle = __(
            'Follows GNOME Multitasking\'s Application Switching setting.');

        let updatingIsolationRow = false;
        const updateIsolationRow = () => {
            updatingIsolationRow = true;
            try {
                isolationRow.active = hasIsolationOverride()
                    ? this._settings.get_boolean('isolate-workspaces')
                    : gnomeIsolation();
            } finally {
                updatingIsolationRow = false;
            }
            isolationRow.subtitle = hasIsolationOverride() ? '' : followGnomeSubtitle;
        };
        isolationRow.connect('notify::active', row => {
            if (updatingIsolationRow)
                return;
            if (row.active === gnomeIsolation())
                this._settings.reset('isolate-workspaces');
            else
                this._settings.set_boolean('isolate-workspaces', row.active);
        });
        updateIsolationRow();
        this._connectSetting('changed::isolate-workspaces', updateIsolationRow);
        this._appSwitcherSignals.push(
            this._appSwitcherSettings.connect('changed::current-workspace-only', updateIsolationRow));

        this._settings.bind('workspace-agnostic-urgent-windows',
            this._builder.get_object('application_button_urgent_row'),
            'active',
            Gio.SettingsBindFlags.DEFAULT);
        this._settings.bind('isolate-monitors',
            this._builder.get_object('application_button_monitor_isolation_row'),
            'active',
            Gio.SettingsBindFlags.DEFAULT);
        this._settings.bind('scroll-to-focused-application',
            this._builder.get_object('scroll_to_icon_row'),
            'active',
            Gio.SettingsBindFlags.DEFAULT);
        this._settings.bind('dance-urgent-applications',
            this._builder.get_object('wiggle_urgent_applications_row'),
            'active',
            Gio.SettingsBindFlags.DEFAULT);
        this._settings.bind('hide-tooltip',
            this._builder.get_object('hide_tooltip_row'),
            'active',
            Gio.SettingsBindFlags.DEFAULT);

        // Show Applications button
        this._settings.bind('show-show-apps-button',
            this._builder.get_object('show_applications_row'),
            'active',
            Gio.SettingsBindFlags.DEFAULT);
        this._settings.bind('show-apps-at-top',
            this._builder.get_object('application_button_first_row'),
            'active',
            Gio.SettingsBindFlags.NO_SENSITIVITY);
        this._settings.bind('show-show-apps-button',
            this._builder.get_object('application_button_first_row'),
            'sensitive',
            Gio.SettingsBindFlags.GET);
        this._settings.bind('show-apps-always-in-the-edge',
            this._builder.get_object('show_apps_always_in_the_edge_row'),
            'active',
            Gio.SettingsBindFlags.NO_SENSITIVITY);
        this._settings.bind('show-show-apps-button',
            this._builder.get_object('show_apps_always_in_the_edge_row'),
            'sensitive',
            Gio.SettingsBindFlags.GET);

        // Notifications & Badges
        this._settings.bind('show-icons-emblems',
            this._builder.get_object('show_icons_emblems_row'),
            'active',
            Gio.SettingsBindFlags.DEFAULT);
        this._settings.bind('show-icons-notifications-counter',
            this._builder.get_object('notifications_counter_row'),
            'active',
            Gio.SettingsBindFlags.NO_SENSITIVITY);
        this._settings.bind('application-counter-overrides-notifications',
            this._builder.get_object('applications_override_counter_row'),
            'active',
            Gio.SettingsBindFlags.NO_SENSITIVITY);
        this._updateEmblemsSensitivity();
        this._connectSetting('changed::show-icons-emblems', () => this._updateEmblemsSensitivity());
        this._connectSetting(
            'changed::show-icons-notifications-counter', () => this._updateEmblemsSensitivity());

        // Trash & Removable Devices
        this._settings.bind('show-trash',
            this._builder.get_object('show_trash_row'),
            'active',
            Gio.SettingsBindFlags.DEFAULT);
        this._settings.bind('show-mounts',
            this._builder.get_object('show_mounts_row'),
            'active',
            Gio.SettingsBindFlags.DEFAULT);
        this._settings.bind('show-mounts-only-mounted',
            this._builder.get_object('show_only_mounted_devices_row'),
            'active',
            Gio.SettingsBindFlags.NO_SENSITIVITY);
        this._settings.bind('show-mounts-network',
            this._builder.get_object('show_network_volumes_row'),
            'active',
            Gio.SettingsBindFlags.NO_SENSITIVITY);
        this._settings.bind('isolate-locations',
            this._builder.get_object('isolate_locations_row'),
            'active',
            Gio.SettingsBindFlags.NO_SENSITIVITY);
        this._updateLocationsSensitivity();
        this._connectSetting('changed::show-trash', () => this._updateLocationsSensitivity());
        this._connectSetting('changed::show-mounts', () => this._updateLocationsSensitivity());

        // Page 3: Behavior
        this._settings.bind('hot-keys',
            this._builder.get_object('hot_keys_row'),
            'active',
            Gio.SettingsBindFlags.DEFAULT);
        for (const rowId of [
            'overlay_row',
            'show_dock_row',
            'shortcut_row',
            'timeout_spinrow',
            'reset_hotkeys_row',
        ]) {
            this._settings.bind('hot-keys',
                this._builder.get_object(rowId),
                'sensitive',
                Gio.SettingsBindFlags.GET);
        }
        this._settings.bind('hotkeys-overlay',
            this._builder.get_object('overlay_row'),
            'active',
            Gio.SettingsBindFlags.NO_SENSITIVITY);
        this._settings.bind('hotkeys-show-dock',
            this._builder.get_object('show_dock_row'),
            'active',
            Gio.SettingsBindFlags.NO_SENSITIVITY);
        this._connectSetting('changed::shortcut-text', () => {
            if (!this._suppressShortcutSync)
                setShortcut(this._settings);
        });
        // Set subtitle after construction so use-markup=false prevents Pango parsing <Shift>.
        this._builder.get_object('shortcut_row').set_subtitle(
            __('Syntax: <Shift>, <Ctrl>, <Alt>, <Super>'));
        this._settings.bind('shortcut-text',
            this._builder.get_object('shortcut_entry'),
            'text',
            Gio.SettingsBindFlags.NO_SENSITIVITY);
        this._settings.bind('shortcut-timeout',
            this._builder.get_object('timeout_spinrow'),
            'value',
            Gio.SettingsBindFlags.NO_SENSITIVITY);
        this._builder.get_object('reset_hotkeys_button').connect(
            'clicked', () => this._resetKeys(HOTKEYS_RESET_KEYS));

        this._bindEnumCombo('click_action_combo', 'click-action');
        this._bindEnumCombo('shift_click_action_combo', 'shift-click-action');
        this._bindEnumCombo('middle_click_action_combo', 'middle-click-action');
        this._bindEnumCombo('shift_middle_click_action_combo', 'shift-middle-click-action');
        this._builder.get_object('reset_middle_click_button').connect(
            'clicked', () => this._resetKeys(MIDDLE_CLICK_RESET_KEYS));

        this._bindEnumCombo('scroll_action_combo', 'scroll-action');
        this._updateScrollActionWarning();
        this._connectSetting('changed::icon-size-fixed', () => this._updateScrollActionWarning());

        // Page 4: Appearance
        this._settings.bind('apply-custom-theme',
            this._builder.get_object('builtin_theme_row'),
            'active',
            Gio.SettingsBindFlags.DEFAULT);
        this._settings.bind('custom-theme-shrink',
            this._builder.get_object('shrink_dash_row'),
            'active',
            Gio.SettingsBindFlags.DEFAULT);
        this._settings.bind('force-straight-corner',
            this._builder.get_object('force_straight_corner_row'),
            'active',
            Gio.SettingsBindFlags.NO_SENSITIVITY);
        this._settings.bind('apply-custom-theme',
            this._builder.get_object('force_straight_corner_row'),
            'sensitive',
            Gio.SettingsBindFlags.INVERT_BOOLEAN | Gio.SettingsBindFlags.GET);
        this._settings.bind('disable-overview-on-startup',
            this._builder.get_object('show_overview_on_startup_row'),
            'active',
            Gio.SettingsBindFlags.INVERT_BOOLEAN);

        for (const groupId of [
            'running_indicators_group',
            'color_opacity_group',
            'unity_backlight_group',
        ]) {
            this._settings.bind('apply-custom-theme',
                this._builder.get_object(groupId),
                'sensitive',
                Gio.SettingsBindFlags.INVERT_BOOLEAN | Gio.SettingsBindFlags.GET);
        }

        // Running indicators
        this._bindEnumCombo('running_indicators_combo', 'running-indicator-style');
        this._settings.bind('running-indicator-dominant-color',
            this._builder.get_object('dominant_color_row'),
            'active',
            Gio.SettingsBindFlags.NO_SENSITIVITY);
        this._settings.bind('custom-theme-customize-running-dots',
            this._builder.get_object('dot_style_row'),
            'active',
            Gio.SettingsBindFlags.NO_SENSITIVITY);
        this._updateRunningIndicatorsSensitivity();
        this._connectSetting('changed::running-indicator-style',
            () => this._updateRunningIndicatorsSensitivity());
        this._connectSetting('changed::custom-theme-customize-running-dots',
            () => this._updateRunningIndicatorsSensitivity());
        this._bindColorButton('dot_color_colorbutton', 'custom-theme-running-dots-color');
        this._bindColorButton('dot_border_color_colorbutton', 'custom-theme-running-dots-border-color');
        this._settings.bind('custom-theme-running-dots-border-width',
            this._builder.get_object('dot_border_width_spinrow'),
            'value',
            Gio.SettingsBindFlags.NO_SENSITIVITY);

        // Color and opacity
        this._settings.bind('custom-background-color',
            this._builder.get_object('custom_background_color_switch'),
            'active',
            Gio.SettingsBindFlags.DEFAULT);
        this._settings.bind('custom-background-color',
            this._builder.get_object('custom_background_color_button'),
            'sensitive',
            Gio.SettingsBindFlags.GET);
        this._bindColorButton('custom_background_color_button', 'background-color');

        this._bindEnumCombo('customize_opacity_combo', 'transparency-mode', TRANSPARENCY_MODES);
        this._updateOpacityUi();
        this._connectSetting('changed::transparency-mode', () => this._updateOpacityUi());

        const customOpacityScale = this._bindDebouncedScale(
            'custom_opacity_scale', 'background-opacity', false);
        customOpacityScale.set_format_value_func((_, value) => `${Math.round(value * 100)}%`);

        this._settings.bind('customize-alphas',
            this._builder.get_object('customize_alphas_row'),
            'active',
            Gio.SettingsBindFlags.DEFAULT);
        this._settings.bind('customize-alphas',
            this._builder.get_object('min_alpha_row'),
            'sensitive',
            Gio.SettingsBindFlags.GET);
        this._settings.bind('customize-alphas',
            this._builder.get_object('max_alpha_row'),
            'sensitive',
            Gio.SettingsBindFlags.GET);

        const minAlphaScale = this._bindDebouncedScale(
            'min_alpha_scale', 'min-alpha', false);
        minAlphaScale.set_format_value_func((_, value) => `${Math.round(value * 100)} %`);
        const maxAlphaScale = this._bindDebouncedScale(
            'max_alpha_scale', 'max-alpha', false);
        maxAlphaScale.set_format_value_func((_, value) => `${Math.round(value * 100)} %`);

        // Unity backlight
        this._settings.bind('unity-backlit-items',
            this._builder.get_object('unity_backlit_items_row'),
            'active',
            Gio.SettingsBindFlags.DEFAULT);
        this._settings.bind('apply-glossy-effect',
            this._builder.get_object('apply_gloss_effect_row'),
            'active',
            Gio.SettingsBindFlags.NO_SENSITIVITY);
        this._settings.bind('unity-backlit-items',
            this._builder.get_object('apply_gloss_effect_row'),
            'sensitive',
            Gio.SettingsBindFlags.GET);

        // Page 5: About & Reset
        this._builder.get_object('extension_version').set_label(
            `${this._extensionPreferences.metadata.version}`);
        this._builder.get_object('logo').set_from_file(
            `${this._extensionPreferences.path}/media/logo.svg`);
        this._builder.get_object('reset_all_button').connect(
            'clicked', () => this._confirmResetAll());
    }
});

export default class DockPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = new DockSettings(this, window);
        window.set_search_enabled(true);
        window.set_default_size(720, 680);
        for (const page of settings.pages)
            window.add(page);
        window.connect('close-request', () => {
            settings.destroy();
            return false;
        });
    }
}
