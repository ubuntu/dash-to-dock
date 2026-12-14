// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-


import {
    AppIconIndicators,
    AppIcons,
    Docking,
    Utils,
} from './imports.js';

import {
    AppMenu,
    AppDisplay,
    Main,
    PopupMenu,
} from './dependencies/shell/ui.js';

const Labels = Object.freeze({
    RESULTS: Symbol('results'),
    ICONS: Symbol('icons'),
    FOLDERS: Symbol('folders'),
});

export class AppIconsDecorator {
    constructor() {
        this._signals = new Utils.GlobalSignalsHandler();
        this._methodInjections = new Utils.InjectionsHandler();
        this._propertyInjections = new Utils.PropertyInjectionsHandler(
            null, {allowNewProperty: true});
        this._indicators = new Set();
        this._resultIndicators = new Set();
        this._decorated = new Map();
        this._updatingIcons = new WeakSet();

        this._patchAppIcons();
        this._decorateIcons();
    }

    destroy() {
        this._signals?.destroy();
        delete this._signals;
        this._methodInjections?.destroy();
        delete this._methodInjections;
        this._propertyInjections?.destroy();
        delete this._propertyInjections;
        this._clearIndicators(Labels.ICONS);
        this._clearIndicators(Labels.RESULTS);
        delete this._indicators;
        delete this._resultIndicators;
        delete this._decorated;
        delete this._updatingIcons;
    }

    _indicatorsSet(label) {
        return {
            [Labels.ICONS]: this._indicators,
            [Labels.RESULTS]: this._resultIndicators,
        }[label];
    }

    _clearIndicators(label) {
        const indicatorsSet = this._indicatorsSet(label);
        indicatorsSet.forEach(i => i.destroy());
        indicatorsSet.clear();
        if (label === Labels.ICONS)
            this._decorated.clear();
    }

    _decorateIcon(parentIcon, signalLabel) {
        const indicator = new AppIconIndicators.UnityIndicator(parentIcon);
        const indicatorsSet = this._indicatorsSet(signalLabel);
        indicatorsSet.add(indicator);
        if (signalLabel === Labels.ICONS)
            this._decorated.set(parentIcon, indicator);
        this._signals.addWithLabel(signalLabel, parentIcon, 'destroy', () => {
            // The indicator may already be gone (icon left the grid before it was destroyed).
            if (!indicatorsSet.delete(indicator))
                return;
            this._decorated?.delete(parentIcon);
            indicator.destroy();
        });
    }

    _decorateIcons() {
        const {appDisplay} = Docking.DockManager.getDefault().overviewControls;

        // The grid keeps its icons across a redisplay (AppDisplay._redisplay only adds, moves and
        // removes), so the indicators are kept too: only icons that came or went are decorated or
        // released. Clearing and rebuilding every indicator at each 'view-loaded' cost ~38 ms with
        // the Shell's whole grid.
        const decorateAppIcons = () => {
            this._signals.removeWithLabel(Labels.FOLDERS);

            const current = new Set();
            const collectViewIcons = view => {
                view.getAllItems().forEach(i => {
                    if (i instanceof AppDisplay.AppIcon) {
                        current.add(i);
                    } else if (i instanceof AppDisplay.FolderIcon) {
                        collectViewIcons(i.view);
                        this._signals.addWithLabel(Labels.FOLDERS, i.view,
                            'view-loaded', () => decorateAppIcons());
                    }
                });
            };
            collectViewIcons(appDisplay);

            this._decorated.forEach((indicator, icon) => {
                if (current.has(icon))
                    return;
                this._indicators.delete(indicator);
                indicator.destroy();
                this._decorated.delete(icon);
            });
            current.forEach(icon => {
                if (!this._decorated.has(icon))
                    this._decorateIcon(icon, Labels.ICONS);
            });
        };

        this._signals.add(appDisplay, 'view-loaded', () => decorateAppIcons());
        decorateAppIcons();
    }

    _patchAppIcons() {
        const self = this;

        this._methodInjections.add(AppDisplay.AppSearchProvider.prototype,
            'createResultObject', function (originalFunction, ...args) {
                /* eslint-disable no-invalid-this */
                const result = originalFunction.call(this, ...args);
                if (result instanceof AppDisplay.AppIcon)
                    self._decorateIcon(result, Labels.RESULTS);
                return result;
                /* eslint-enable no-invalid-this */
            });

        this._methodInjections.add(AppDisplay.AppIcon.prototype,
            'activate', function (originalFunction, ...args) {
                /* eslint-disable no-invalid-this */
                if (this.updating) {
                    const {notifyAppIconUpdating} = AppIcons.DockAbstractAppIcon.prototype;
                    notifyAppIconUpdating.call(this,
                        Main.layoutManager.primaryMonitor.index);
                    return;
                }

                originalFunction.call(this, ...args);
                /* eslint-enable no-invalid-this */
            });

        const appIconsTypes = [
            AppDisplay.AppSearchProvider,
            AppDisplay.AppIcon,
        ];
        appIconsTypes.forEach(type =>
            this._propertyInjections.add(type.prototype, 'updating', {
                get() {
                    return self._updatingIcons.has(this);
                },
                set(updating) {
                    if (this.updating === updating)
                        return;

                    if (updating) {
                        self._updatingIcons.add(this);
                        this.add_style_class_name('updating');
                    } else {
                        self._updatingIcons.delete(this);
                        this.remove_style_class_name('updating');
                    }
                },
            }));

        this._methodInjections.add(AppMenu.AppMenu.prototype,
            'open', function (originalFunction, ...args) {
                /* eslint-disable no-invalid-this */
                if (!this.sourceActor.updating) {
                    originalFunction.call(this, ...args);
                    return;
                }

                if (this.isOpen)
                    return;

                if (this.isEmpty())
                    return;

                // Temporarily hide all the menu items a part the Pinning and
                // the details one while we're updating.
                const validItems = [
                    this._toggleFavoriteItem,
                    this._detailsItem,
                ];
                const items = this._getMenuItems().filter(
                    i => !validItems.includes(i)).map(i =>
                    i instanceof PopupMenu.PopupMenuBase ? i.actor : i);
                const itemsVisibility = items.map(i => i.visible);
                items.forEach(i => (i.visible = false));
                const menuClosedId = this.connect('menu-closed', () => {
                    this.disconnect(menuClosedId);
                    items.forEach((i, idx) => (i.visible = itemsVisibility[idx]));
                });
                originalFunction.call(this, ...args);
                /* eslint-enable no-invalid-this */
            });
    }
}
