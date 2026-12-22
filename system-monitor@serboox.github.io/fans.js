import { gettext as _ } from "resource:///org/gnome/shell/extensions/extension.js";
import Clutter from "gi://Clutter";
import GLib from "gi://GLib";
import Pango from "gi://Pango";
import St from "gi://St";

import { parse_bytearray } from './common.js';

const THERMAL_DIR = '/sys/class/thermal';
const HWMON_DIR = '/sys/class/hwmon';
const ACPI_FAN_TYPE = 'Fan';
const ARROW_COLLAPSED = '▸';
const ARROW_EXPANDED = '▾';

function read_text(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? parse_bytearray(bytes).trim() : null;
    } catch {
        return null;
    }
}

function list_numbered(dir, prefix) {
    try {
        const names = [];
        const dirHandle = GLib.Dir.open(dir, 0);
        let name;
        while ((name = dirHandle.read_name()) !== null) {
            if (name.startsWith(prefix))
                names.push(name);
        }
        return names.sort((a, b) => a.localeCompare(b, undefined, {numeric: true}));
    } catch {
        return [];
    }
}

// An ACPI fan is a power resource: the firmware reports only on or off, never a speed.
export function read_acpi_fans() {
    const fans = [];
    for (const name of list_numbered(THERMAL_DIR, 'cooling_device')) {
        const device = `${THERMAL_DIR}/${name}`;
        if (read_text(`${device}/type`) !== ACPI_FAN_TYPE)
            continue;
        const state = read_text(`${device}/cur_state`);
        if (state === null)
            continue;
        const acpiPath = read_text(`${device}/device/firmware_node/path`);
        fans.push({
            title: `ACPI ${acpiPath ? acpiPath.split('.').pop() : name}`,
            value: state === '0' ? _('off') : _('on'),
        });
    }
    return fans;
}

// A chip whose fans all read 0 RPM is a firmware that answers with an empty buffer, not a set of
// stopped fans: the same chip reports 0.0 °C for its temperature.
export function read_hwmon_fans() {
    const fans = [];
    for (const hwmon of list_numbered(HWMON_DIR, 'hwmon')) {
        const dir = `${HWMON_DIR}/${hwmon}`;
        const chip = read_text(`${dir}/name`) ?? hwmon;
        const readings = list_numbered(dir, 'fan')
            .filter(file => file.endsWith('_input'))
            .map(file => ({
                label: read_text(`${dir}/${file.replace('_input', '_label')}`) ?? file.replace('_input', ''),
                rpm: parseInt(read_text(`${dir}/${file}`), 10),
            }))
            .filter(reading => Number.isFinite(reading.rpm));
        const live = readings.some(reading => reading.rpm > 0);
        for (const reading of readings) {
            fans.push({
                title: `${reading.label} (${chip})`,
                value: live ? `${reading.rpm} RPM` : null,
            });
        }
    }
    return fans;
}

function make_label(text, ...styleClasses) {
    const label = new St.Label({
        text,
        style_class: styleClasses.join(' '),
        y_align: Clutter.ActorAlign.CENTER,
    });
    label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    return label;
}

// Collapsible list with one row per fan sensor. A sensor that has no real reading is listed as
// such instead of showing a made-up number.
export class FanPanel {
    constructor() {
        this._gpus = [];
        this._rows = [];

        this._arrow = make_label(ARROW_COLLAPSED, 'sm-info-fans-arrow');
        const header = new St.Button({
            style_class: 'sm-info-fans-header',
            can_focus: true,
            track_hover: true,
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
        });
        const headerBox = new St.BoxLayout({x_expand: true});
        headerBox.add_child(this._arrow);
        headerBox.add_child(make_label(_('Fan sensors'), 'sm-info-title'));
        header.set_child(headerBox);
        header.connect('clicked', () => this._toggle());

        this._body = new St.BoxLayout({x_expand: true, visible: false, style_class: 'sm-info-fans-body'});
        this._body.layout_manager.homogeneous = true;
        this._columns = [0, 1].map(() => {
            const column = new St.BoxLayout({vertical: true, x_expand: true});
            this._body.add_child(column);
            return column;
        });

        this.actor = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'sm-info-card'});
        this.actor.add_child(header);
        this.actor.add_child(this._body);
    }

    _toggle() {
        this._body.visible = !this._body.visible;
        this._arrow.text = this._body.visible ? ARROW_EXPANDED : ARROW_COLLAPSED;
    }

    set_gpus(gpus) {
        this._gpus = gpus;
        this.refresh();
    }

    refresh() {
        const sensors = [
            ...this._gpus.map(gpu => ({
                title: `${gpu.name} (GPU)`,
                value: gpu.fan === null ? null : `${Math.round(gpu.fan)} %`,
                missing: _('no sensor'),
            })),
            ...read_hwmon_fans().map(fan => ({...fan, missing: _('no data')})),
            ...read_acpi_fans(),
        ];
        this._render(sensors);
    }

    _render(sensors) {
        if (sensors.length !== this._rows.length) {
            for (const row of this._rows)
                row.box.destroy();
            const perColumn = Math.ceil(sensors.length / this._columns.length);
            this._rows = sensors.map((_sensor, index) => {
                const box = new St.BoxLayout({x_expand: true, style_class: 'sm-info-fan-row'});
                const name = make_label('', 'sm-info-name');
                name.x_expand = true;
                const value = make_label('', 'sm-info-value', 'sm-info-fan-value');
                box.add_child(name);
                box.add_child(value);
                this._columns[Math.floor(index / perColumn)].add_child(box);
                return {box, name, value};
            });
        }
        sensors.forEach((sensor, i) => {
            const row = this._rows[i];
            row.name.text = sensor.title;
            const missing = sensor.value === null;
            row.value.text = missing ? sensor.missing : sensor.value;
            if (missing)
                row.value.add_style_class_name('sm-info-unavailable');
            else
                row.value.remove_style_class_name('sm-info-unavailable');
        });
    }
}
