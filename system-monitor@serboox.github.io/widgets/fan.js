/* -*- mode: js2; js2-basic-offset: 4; indent-tabs-mode: nil -*- */

import { gettext as _ } from "resource:///org/gnome/shell/extensions/extension.js";
import GLib from "gi://GLib";
import Gio from "gi://Gio";
import { sm_log } from '../utils.js';
import { check_sensors_async, read_sensor_async, parse_bytearray } from '../common.js';
import { ElementBase, build_menu_info } from '../base.js';

const THERMAL_DIR = '/sys/class/thermal';
const ACPI_FAN_TYPE = 'Fan';
const ACPI_FANS_ON_UNIT = 'on';

function find_acpi_fan_state_paths() {
    const statePaths = [];
    try {
        const children = Gio.File.new_for_path(THERMAL_DIR)
            .enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        let info;
        while ((info = children.next_file(null))) {
            if (!info.get_name().startsWith('cooling_device'))
                continue;
            const device = children.get_child(info);
            const [ok, typeBytes] = GLib.file_get_contents(device.get_child('type').get_path());
            if (ok && parse_bytearray(typeBytes).trim() === ACPI_FAN_TYPE)
                statePaths.push(device.get_child('cur_state').get_path());
        }
        children.close(null);
    } catch {
        // No thermal cooling devices to read.
    }
    return statePaths;
}

const Fan = class SystemMonitor_Fan extends ElementBase {
    static metadata = {
        name: 'Fan',
        metrics: [{ key: 'fan0', color: true }],
        panelUnit: 'rpm',
        tooltipUnit: 'rpm',
    };

    constructor(extension, config) {
        super(extension, config);
        this.sensor_label = this.device_id;
        this.sensors = null;
        check_sensors_async('fan', sensors => {
            this.sensors = sensors;
        });
        this._display_error = true;
        this._rpm = 0;
        this._acpiFanStatePaths = find_acpi_fan_state_paths();

        this._sensorItemName = this.sensor_label ? this.sensor_label : _('Fan');
        this._sensorPanelLabel = this._shortSensorLabel();
        this._acpiFallback = false;
        this.item_name = this._sensorItemName;
        if (this._sensorPanelLabel)
            this.label.text = this._sensorPanelLabel;
    }

    _shortSensorLabel() {
        if (!this.sensor_label)
            return null;
        return this.sensor_label.split(' - ').pop().substring(0, 6);
    }

    // The ACPI count is about all fans, so it must not carry one sensor's name.
    _setAcpiFallback(enabled) {
        if (enabled === this._acpiFallback)
            return;
        this._acpiFallback = enabled;
        this.item_name = enabled ? _('Fan') : this._sensorItemName;
        this.label.text = enabled ? _('fan') : (this._sensorPanelLabel ?? _('fan'));
        build_menu_info(this.extension);
    }

    collectAsync(callback) {
        if (!this.sensors || Object.keys(this.sensors).length === 0) {
            callback(null);
            return;
        }
        let sensorInfo = this.sensors[this.sensor_label];
        if (!sensorInfo) {
            if (this._display_error) {
                const validLabels = Object.keys(this.sensors).join(', ');
                sm_log(`Invalid fan sensor label: "${this.sensor_label}" (valid choices: ${validLabels})`, 'error');
                this._display_error = false;
            }
            callback(null);
            return;
        }
        read_sensor_async(sensorInfo, value => {
            if (value === null) {
                if (this._display_error) {
                    sm_log(`Error reading fan sensor: "${this.sensor_label}"`, 'error');
                    this._display_error = false;
                }
                callback(null);
                return;
            }
            this._rpm = value;
            if (value === 0 && this._acpiFanStatePaths.length > 0) {
                this._collectAcpiFans(callback);
                return;
            }
            this._setAcpiFallback(false);
            callback({metrics: {fan0: this._rpm}});
        }, this._cancellable);
    }

    // Some laptop firmwares report 0 RPM for fans that are running. ACPI
    // still tells whether each fan is on, so show that instead of a false 0.
    _collectAcpiFans(callback) {
        const total = this._acpiFanStatePaths.length;
        const states = [];
        this._acpiFanStatePaths.forEach(sysfsPath => {
            read_sensor_async({sysfsPath}, state => {
                states.push(state);
                if (states.length < total)
                    return;
                const on = states.filter(fanState => fanState > 0).length;
                this._setAcpiFallback(true);
                if (on === 0) {
                    callback({metrics: {fan0: 0}});
                    return;
                }
                callback({
                    metrics: {fan0: 0},
                    display: `${on}/${total}`,
                    unit: ACPI_FANS_ON_UNIT,
                    tipVals: [`${on}/${total}`],
                    tipUnits: [ACPI_FANS_ON_UNIT],
                });
            }, this._cancellable);
        });
    }
}

export { Fan };
