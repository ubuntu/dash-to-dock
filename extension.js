// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import {DockManager} from './docking.js';
import {Main} from './dependencies/shell/ui.js';
import {Extension} from './dependencies/shell/extensions/extension.js';
import {Config} from './dependencies/shell/misc.js';

// We export this so it can be accessed by other extensions
export let dockManager;

export default class DashToDockExtension extends Extension.Extension {
    enable() {
        this._disableUbuntuDock();

        // TODO: Remove this when upstream will disable extensions on shutdown
        // See: https://gitlab.gnome.org/GNOME/gnome-shell/-/merge_requests/4214
        this._shutdownID = global.connect('shutdown', () => this.disable());
        try {
            dockManager = new DockManager(this);
        } catch (e) {
            this.disable();
            throw e;
        }
    }

    _disableUbuntuDock() {
        // Both docks patch the same shell functions, so it must be off before we patch them
        const uuid = 'ubuntu-dock@ubuntu.com';
        if (!Main.extensionManager.lookup(uuid))
            return;

        Main.extensionManager.disableExtension(uuid);
        // Before GNOME 47 the shell handles that setting only after enabling us
        if (Config.PACKAGE_VERSION.split('.')[0] < 47)
            Main.extensionManager._callExtensionDisable(uuid);
    }

    disable() {
        if (this._shutdownID)
            global.disconnect(this._shutdownID);
        delete this._shutdownID;
        // Not dockManager, as that is unset when the constructor failed
        DockManager.getDefault()?.destroy();
        dockManager = null;
    }
}
