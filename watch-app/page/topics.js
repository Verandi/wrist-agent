import * as hmUI from "@zos/ui";
import { getDeviceInfo } from "@zos/device";
import { px } from "@zos/utils";
import { replace } from "@zos/router";
import { onGesture, offGesture, GESTURE_RIGHT } from "@zos/interaction";
import { LocalStorage } from "@zos/storage";
import { Vibrator, VIBRATOR_SCENE_SHORT_LIGHT, VIBRATOR_SCENE_SHORT_MIDDLE } from "@zos/sensor";
import { getText as t } from "@zos/i18n";
import { BasePage } from "@zeppos/zml/base-page";
import { TITLE } from "../app-side/config";

// Full list of the bot chat's topics. Tap = open, long press = pin/unpin, "+" = new topic.
const { width: W } = getDeviceInfo();
const TOPICS_KEY = "topics_v1";
const LAST_TOPIC_KEY = "topic_last";
const ROW_W = px(380);
const ROW_H = px(66);
const GAP = px(10);
const ACCENT = 0x7b61ff;
const ACCENT_PRESS = 0x4b3bb0;
const PINNED_BG = 0x3a2f7a;
const DARK_BTN = 0x2a2a2a;
const DARK_PRESS = 0x444444;
const GREY = 0x9a9a9a;

let storage = null;
let vibrator = null;

function vibrate(scene) {
  try {
    if (!vibrator) vibrator = new Vibrator();
    vibrator.start({ mode: scene });
  } catch (e) {}
}

function clip(s, n) {
  s = s || "";
  return s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s;
}

function two(n) {
  return String(n).padStart(2, "0");
}

Page(
  BasePage({
    onInit(params) {
      try { this.current = JSON.parse(params || "{}").topic || null; } catch (e) { this.current = null; }
    },

    build() {
      try { storage = new LocalStorage(); } catch (e) { storage = null; }
      this.widgets = [];
      this.busy = false;
      hmUI.createWidget(hmUI.widget.TEXT, {
        x: 0, y: px(24), w: W, h: px(44),
        text: t("topics"), text_size: px(34), color: 0xffffff,
        align_h: hmUI.align.CENTER_H, align_v: hmUI.align.CENTER_V,
      });
      this.hint = hmUI.createWidget(hmUI.widget.TEXT, {
        x: px(60), y: px(70), w: W - px(120), h: px(56),
        text: t("topicsHint"), text_size: px(22), color: GREY,
        align_h: hmUI.align.CENTER_H, align_v: hmUI.align.CENTER_V, text_style: hmUI.text_style.WRAP,
      });
      this.topics = this.load();
      this.render();
      this.refresh();
      try {
        onGesture({ callback: (ev) => { if (ev === GESTURE_RIGHT) { this.open(this.current); return true; } return false; } });
      } catch (e) {}
    },

    load() {
      try {
        const raw = storage && storage.getItem(TOPICS_KEY, "");
        return raw ? JSON.parse(raw) : [];
      } catch (e) { return []; }
    },
    save() {
      try { storage && storage.setItem(TOPICS_KEY, JSON.stringify(this.topics)); } catch (e) {}
    },

    refresh() {
      this.request({ method: "TOPICS", params: { limit: 60 } }, { timeout: 30000 })
        .then((r) => {
          if (!r || !Array.isArray(r.topics)) return this.setHint(t("phoneUnreachable"));
          this.topics = r.topics.map((x) => ({ id: x.id, title: x.title, pinned: !!x.pinned }));
          this.save();
          this.render();
        })
        .catch(() => this.setHint(t("phoneUnreachable")));
    },

    setHint(text) {
      this.hint.setProperty(hmUI.prop.MORE, { text });
    },

    render() {
      for (const w of this.widgets) { try { hmUI.deleteWidget(w); } catch (e) {} }
      this.widgets = [];
      let y = px(136);
      const x = (W - ROW_W) / 2;
      const row = (text, bg, press, onClick, onLong, color = 0xffffff) => {
        const w = hmUI.createWidget(hmUI.widget.BUTTON, {
          x, y, w: ROW_W, h: ROW_H, radius: px(18),
          normal_color: bg, press_color: press,
          text, text_size: px(26), color,
          click_func: onClick,
          longpress_func: onLong,
        });
        this.widgets.push(w);
        y += ROW_H + GAP;
      };
      const mark = (id) => (id === this.current ? "› " : "");
      row(mark(null) + clip(TITLE + " · " + t("activeChat"), 26), DARK_BTN, DARK_PRESS, () => this.open(null));
      row("+ " + t("newTopic"), 0x000000, DARK_BTN, () => this.create(), undefined, ACCENT);
      for (const tp of this.topics) {
        row(mark(tp.id) + clip(tp.title, 24), tp.pinned ? PINNED_BG : DARK_BTN, tp.pinned ? ACCENT_PRESS : DARK_PRESS,
          () => this.open(tp.id), () => this.togglePin(tp));
      }
      const pad = hmUI.createWidget(hmUI.widget.FILL_RECT, { x: 0, y, w: 1, h: px(120), color: 0x000000 });
      this.widgets.push(pad);
    },

    open(id) {
      try { storage && storage.setItem(LAST_TOPIC_KEY, JSON.stringify(id || null)); } catch (e) {}
      replace({ url: "page/index", params: JSON.stringify({ topic: id || null }) });
    },

    togglePin(tp) {
      if (this.busy) return;
      this.busy = true;
      const pinned = !tp.pinned;
      vibrate(VIBRATOR_SCENE_SHORT_MIDDLE);
      this.setHint(pinned ? t("pinning") : t("unpinning"));
      this.request({ method: "PIN", params: { topic: tp.id, pinned } }, { timeout: 30000 })
        .then((r) => {
          this.busy = false;
          if (!r || !r.ok) return this.setHint(t("error"));
          tp.pinned = pinned;
          this.setHint(pinned ? t("pinned") : t("unpinned"));
          // pinned first, then the previous (recency) order
          const order = this.topics.slice();
          this.topics = order.filter((x) => x.pinned).concat(order.filter((x) => !x.pinned));
          this.save();
          this.render();
        })
        .catch(() => { this.busy = false; this.setHint(t("phoneUnreachable")); });
    },

    create() {
      if (this.busy) return;
      this.busy = true;
      const d = new Date();
      const title = t("watchTopic") + " " + two(d.getDate()) + "/" + two(d.getMonth() + 1) + " " + two(d.getHours()) + ":" + two(d.getMinutes());
      this.setHint(t("creatingTopic"));
      this.request({ method: "NEW_TOPIC", params: { title } }, { timeout: 30000 })
        .then((r) => {
          this.busy = false;
          if (!r || !r.ok || !r.id) return this.setHint(t("error"));
          vibrate(VIBRATOR_SCENE_SHORT_LIGHT);
          this.topics.unshift({ id: r.id, title, pinned: false });
          this.save();
          try { storage && storage.setItem(LAST_TOPIC_KEY, JSON.stringify(r.id)); } catch (e) {}
          replace({ url: "page/index", params: JSON.stringify({ topic: r.id, autostart: true }) });
        })
        .catch(() => { this.busy = false; this.setHint(t("phoneUnreachable")); });
    },

    onDestroy() {
      try { offGesture(); } catch (e) {}
    },
  })
);
