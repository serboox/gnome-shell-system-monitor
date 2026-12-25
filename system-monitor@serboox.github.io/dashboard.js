import { gettext as _ } from "resource:///org/gnome/shell/extensions/extension.js";
import Cairo from "cairo";
import Clutter from "gi://Clutter";
import GLib from "gi://GLib";
import Pango from "gi://Pango";
import St from "gi://St";

import { parse_bytearray, l_limit } from './common.js';

export const HISTORY_SAMPLES = 120;
export const DASHBOARD_TYPES = new Set(['cpu', 'memory', 'swap', 'net', 'disk', 'gpu', 'thermal', 'fan']);

const CARDS_PER_ROW = 3;
const GRID_LINES = 4;
const GAP_INTERVALS = 3;
const NO_READING = '—';
const NET_SCALE_FLOOR_KIB = 64;
const DISK_SCALE_FLOOR_MIB = 1;
const STORAGE_PER_ROW = 4;
const STORAGE_FULL_PERCENT = 90;
const BYTES_PER_GIB = 1024 ** 3;
const BYTES_PER_MIB = 1024 ** 2;

const BLUE = [0.38, 0.63, 0.92];
const PURPLE = [0.75, 0.38, 0.8];
const GREEN = [0.34, 0.89, 0.54];
const TEAL = [0.2, 0.82, 0.75];
const ORANGE = [1, 0.47, 0];
const YELLOW = [0.97, 0.89, 0.36];
const RED = [1, 0.42, 0.42];

function load_average() {
    try {
        const [ok, bytes] = GLib.file_get_contents('/proc/loadavg');
        return ok ? parse_bytearray(bytes).split(' ').slice(0, 3).join('  ') : '';
    } catch {
        return '';
    }
}

function text_of(element, index) {
    return element.menu_items[index]?.text ?? '';
}

function dual_value(element, arrow, value_index, unit_index) {
    return `${arrow} ${text_of(element, value_index)} ${text_of(element, unit_index)}`;
}

function percent_text(percent) {
    return Number.isFinite(percent) ? `${Math.round(percent)} %` : NO_READING;
}

// Each card reads the history that its widget already samples for the panel, so the dashboard
// adds no polling of its own.
const CARDS = [
    {
        type: 'cpu',
        title: () => _('CPU'),
        colors: [BLUE],
        max: 100,
        value: element => `${text_of(element, 0)} %`,
        detail: () => `${_('load')} ${load_average()}`,
    },
    {
        type: 'memory',
        title: () => _('Memory'),
        colors: [PURPLE],
        max: 100,
        value: element => `${text_of(element, 0)} %`,
        detail: (element, find) => {
            const swap = find('swap');
            const used = `${text_of(element, 3)} ${text_of(element, 4)}`;
            return swap ? `${used}  ·  ${_('swap')} ${text_of(swap, 0)} %` : used;
        },
    },
    {
        type: 'gpu',
        title: () => _('GPU'),
        colors: [GREEN, PURPLE],
        max: 100,
        value: element => element._hasLoad ? `${text_of(element, 0)} %` : NO_READING,
        detail: () => _('load'),
        second: {
            value: element => percent_text(element.memory_percent()),
            detail: element => {
                const size = Number.isFinite(element.memory_percent())
                    ? `${text_of(element, 3).replace(/\s+/g, ' ')} ${text_of(element, 4)}` : NO_READING;
                return `${_('VRAM')} ${size}`;
            },
        },
        filledSeries: 1,
    },
    {
        type: 'net',
        title: () => _('Network'),
        colors: [TEAL, ORANGE],
        floor: NET_SCALE_FLOOR_KIB,
        value: element => dual_value(element, '↓', 0, 1),
        detail: element => dual_value(element, '↑', 3, 4),
    },
    {
        type: 'disk',
        title: () => _('Disk'),
        colors: [YELLOW, ORANGE],
        floor: DISK_SCALE_FLOOR_MIB,
        value: element => dual_value(element, 'R', 0, 1),
        detail: element => dual_value(element, 'W', 3, 4),
    },
    {
        type: 'thermal',
        title: () => _('Temperature'),
        colors: [RED],
        max: 100,
        value: element => `${text_of(element, 0)} ${text_of(element, 1)}`,
        detail: element => element.item_name,
    },
];

function css_color(color) {
    return `color: rgb(${color.map(channel => Math.round(channel * 255)).join(', ')});`;
}

function make_label(styleClass) {
    const label = new St.Label({style_class: styleClass, y_align: Clutter.ActorAlign.CENTER});
    label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    return label;
}

function format_span(history) {
    const seconds = Math.round((history[history.length - 1].time - history[0].time) / GLib.USEC_PER_SEC);
    return seconds < 90 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
}

// The one widget of a type that the dashboard shows. Others of the same type stay in the table.
export function dashboard_element(elements, type) {
    return elements.find(element => element.config.type === type && element.menu_visible);
}

// Whether the dashboard shows the data of a widget, so the table must not repeat it. The fan
// sensors panel lists every fan, and swap is a part of the memory card.
export function dashboard_covers(elements, element) {
    const {type} = element.config;
    if (type === 'fan')
        return true;
    if (!DASHBOARD_TYPES.has(type) || element !== dashboard_element(elements, type))
        return false;
    return type !== 'swap' || dashboard_element(elements, 'memory') !== undefined;
}

export function scale_maximum(history, fixedMax, floor) {
    if (fixedMax)
        return fixedMax;
    let peak = floor ?? 1;
    for (const sample of history) {
        for (const value of sample.values) {
            if (value > peak)
                peak = value;
        }
    }
    return peak;
}

// A pause longer than a few refresh intervals is a sensor that did not answer. The chart must
// not draw data for that time, so the history is cut there.
export function split_at_gaps(history, gapUs) {
    const segments = [];
    for (const sample of history) {
        const segment = segments[segments.length - 1];
        if (segment && sample.time - segment[segment.length - 1].time <= gapUs)
            segment.push(sample);
        else
            segments.push([sample]);
    }
    return segments;
}

// Points are placed by the time they were taken: a changed refresh interval does not move the
// old ones, and a sensor that stopped answering leaves a gap at the right edge.
function position(sample, now, windowUs, width) {
    return width - (now - sample.time) / windowUs * width;
}

function trace(cr, history, series, {max, width, height, inset, windowUs, now}) {
    history.forEach((sample, i) => {
        const x = position(sample, now, windowUs, width);
        const share = Math.min(Math.max(sample.values[series] / max, 0), 1);
        const y = height - inset - share * (height - 2 * inset);
        if (i === 0)
            cr.moveTo(x, y);
        else
            cr.lineTo(x, y);
    });
}

function draw_chart(area, history, {colors, filledSeries, max, windowUs, gapUs}) {
    const [width, height] = area.get_surface_size();
    const cr = area.get_context();
    const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;

    cr.setLineWidth(scale);
    cr.setSourceRGBA(1, 1, 1, 0.07);
    for (let i = 1; i < GRID_LINES; i++) {
        const y = Math.round(height * i / GRID_LINES) + 0.5;
        cr.moveTo(0, y);
        cr.lineTo(width, y);
    }
    cr.stroke();

    const now = GLib.get_monotonic_time();
    const shape = {max, width, height, inset: scale, windowUs, now};
    colors.forEach(([red, green, blue], series) => {
        const readings = history.filter(sample => Number.isFinite(sample.values[series]));
        for (const segment of split_at_gaps(readings, gapUs).filter(part => part.length > 1)) {
            if (series < filledSeries) {
                trace(cr, segment, series, shape);
                cr.lineTo(position(segment[segment.length - 1], now, windowUs, width), height);
                cr.lineTo(position(segment[0], now, windowUs, width), height);
                cr.closePath();
                const gradient = new Cairo.LinearGradient(0, 0, 0, height);
                gradient.addColorStopRGBA(0, red, green, blue, 0.45);
                gradient.addColorStopRGBA(1, red, green, blue, 0.02);
                cr.setSource(gradient);
                cr.fill();
            }

            trace(cr, segment, series, shape);
            cr.setSourceRGBA(red, green, blue, 1);
            cr.setLineWidth(1.5 * scale);
            cr.stroke();
        }
    });
    cr.$dispose();
}

class Card {
    constructor(spec) {
        this.spec = spec;
        this._history = [];
        this._max = 1;
        this._windowUs = 1;
        this._gapUs = 1;

        this.actor = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'sm-dash-card'});
        const header = new St.BoxLayout({x_expand: true});
        const title = make_label('sm-dash-title');
        title.text = spec.title();
        title.x_expand = true;
        this._span = make_label('sm-dash-span');
        header.add_child(title);
        header.add_child(this._span);

        this._value = make_label('sm-dash-value');
        this._value.style = css_color(spec.colors[0]);
        this._detail = make_label('sm-dash-detail');
        if (spec.colors.length > 1 && !spec.second)
            this._detail.style = css_color(spec.colors[1]);

        this._chart = new St.DrawingArea({x_expand: true, style_class: 'sm-dash-chart'});
        this._chart.connect('repaint', area => draw_chart(area, this._history,
            {
                colors: spec.colors,
                filledSeries: spec.filledSeries ?? spec.colors.length,
                max: this._max,
                windowUs: this._windowUs,
                gapUs: this._gapUs,
            }));

        const readings = spec.second ? [this._makeColumns()] : [this._value, this._detail];
        for (const child of [header, ...readings, this._chart])
            this.actor.add_child(child);
    }

    // Equal halves keep the second value in place when the digits of the first one change.
    _makeColumns() {
        this._secondValue = make_label('sm-dash-value');
        this._secondDetail = make_label('sm-dash-detail');
        for (const label of [this._secondValue, this._secondDetail])
            label.style = css_color(this.spec.colors[1]);

        const columns = new St.BoxLayout({x_expand: true});
        columns.layout_manager.homogeneous = true;
        for (const labels of [[this._value, this._detail], [this._secondValue, this._secondDetail]]) {
            const column = new St.BoxLayout({vertical: true, x_expand: true});
            for (const label of labels)
                column.add_child(label);
            columns.add_child(column);
        }
        return columns;
    }

    update(element, find) {
        const intervalUs = l_limit(element.config['refresh-time']) * 1000;
        this._windowUs = HISTORY_SAMPLES * intervalUs;
        this._gapUs = GAP_INTERVALS * intervalUs;
        const oldest = GLib.get_monotonic_time() - this._windowUs;
        this._history = element.history.filter(sample => sample.time >= oldest);
        this._max = scale_maximum(this._history, this.spec.max, this.spec.floor);
        this._value.text = this.spec.value(element, find);
        this._detail.text = this.spec.detail(element, find);
        if (this.spec.second) {
            this._secondValue.text = this.spec.second.value(element);
            this._secondDetail.text = this.spec.second.detail(element);
        }
        this._span.text = this._history.length > 1
            ? format_span(this._history) : '';
        this._chart.queue_repaint();
    }
}

class StorageTile {
    constructor() {
        this._share = 0;
        this.actor = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'sm-dash-card'});
        const header = new St.BoxLayout({x_expand: true});
        this._name = make_label('sm-dash-title');
        this._name.x_expand = true;
        this._percent = make_label('sm-dash-storage-percent');
        header.add_child(this._name);
        header.add_child(this._percent);
        this._bar = new St.DrawingArea({x_expand: true, style_class: 'sm-dash-storage-bar'});
        this._bar.connect('repaint', area => this._draw(area));
        this._size = make_label('sm-dash-detail');
        for (const child of [header, this._bar, this._size])
            this.actor.add_child(child);
    }

    update(path, {used, total}) {
        this._share = total > 0 ? used / total : 0;
        this._name.text = path === '/' ? path : path.split('/').pop();
        // A total of zero means that the filesystem has not answered yet.
        if (total > 0) {
            const [unit, name] = total < BYTES_PER_GIB ? [BYTES_PER_MIB, 'MiB'] : [BYTES_PER_GIB, 'GiB'];
            this._percent.text = `${Math.round(this._share * 100)} %`;
            this._size.text = `${(used / unit).toFixed(0)} / ${(total / unit).toFixed(0)} ${name}`;
        } else {
            this._percent.text = NO_READING;
            this._size.text = NO_READING;
        }
        this._bar.queue_repaint();
    }

    _draw(area) {
        const [width, height] = area.get_surface_size();
        const cr = area.get_context();
        const [red, green, blue] = this._share * 100 >= STORAGE_FULL_PERCENT ? RED : BLUE;
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.setLineWidth(height);
        cr.setSourceRGBA(1, 1, 1, 0.12);
        cr.moveTo(height / 2, height / 2);
        cr.lineTo(width - height / 2, height / 2);
        cr.stroke();
        if (this._share > 0) {
            cr.setSourceRGBA(red, green, blue, 1);
            cr.moveTo(height / 2, height / 2);
            cr.lineTo(height / 2 + this._share * (width - height), height / 2);
            cr.stroke();
        }
        cr.$dispose();
    }
}

export class Dashboard {
    constructor(extension) {
        this._extension = extension;
        this._storage = [];
        this._cards = CARDS.map(spec => new Card(spec));
        this.actor = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'sm-dash'});
        for (let start = 0; start < this._cards.length; start += CARDS_PER_ROW) {
            const row = new St.BoxLayout({x_expand: true, style_class: 'sm-dash-row'});
            row.layout_manager.homogeneous = true;
            for (const card of this._cards.slice(start, start + CARDS_PER_ROW))
                row.add_child(card.actor);
            this.actor.add_child(row);
        }
        this._storageBox = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'sm-dash'});
        this.actor.add_child(this._storageBox);
    }

    _refreshStorage() {
        const monitor = this._extension._MountsMonitor;
        const shown = this._extension._Schema.get_string('disk-usage-style') === 'bar';
        const mounts = shown ? monitor.get_mounts() : [];
        this._storageBox.visible = mounts.length > 0;
        if (mounts.length !== this._storage.length) {
            this._storageBox.destroy_all_children();
            let row;
            this._storage = mounts.map((_mount, index) => {
                if (index % STORAGE_PER_ROW === 0) {
                    row = new St.BoxLayout({x_expand: true, style_class: 'sm-dash-row'});
                    row.layout_manager.homogeneous = true;
                    this._storageBox.add_child(row);
                }
                const tile = new StorageTile();
                row.add_child(tile.actor);
                return tile;
            });
        }
        if (mounts.length > 0)
            monitor.refresh_usage();
        mounts.forEach((path, i) => this._storage[i].update(path, monitor.get_usage(path)));
    }

    refresh() {
        // Widgets are rebuilt when settings change, so they are looked up on every refresh.
        const elements = this._extension.__sm.elts;
        const find = type => dashboard_element(elements, type);
        for (const card of this._cards) {
            const element = find(card.spec.type);
            card.actor.visible = element !== undefined;
            if (element)
                card.update(element, find);
        }
        this._refreshStorage();
    }
}
