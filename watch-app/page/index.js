import * as hmUI from "@zos/ui";
import { getDeviceInfo } from "@zos/device";
import { px } from "@zos/utils";
import { create, id, codec } from "@zos/media";
import { openSync, readSync, closeSync, statSync, rmSync, O_RDONLY } from "@zos/fs";
import { setPageBrightTime, pauseDropWristScreenOff } from "@zos/display";
import { scrollTo, getScrollTop } from "@zos/page";
import { replace } from "@zos/router";
import { onGesture, offGesture, GESTURE_LEFT, GESTURE_RIGHT, onKey, offKey, KEY_SELECT, KEY_UP, KEY_DOWN, KEY_SHORTCUT, KEY_EVENT_CLICK } from "@zos/interaction";
import { setTimeout, clearTimeout } from "@zos/timer";
import { LocalStorage } from "@zos/storage";
import {
  Vibrator,
  VIBRATOR_SCENE_SHORT_LIGHT,
  VIBRATOR_SCENE_SHORT_MIDDLE,
  VIBRATOR_SCENE_SHORT_STRONG,
  VIBRATOR_SCENE_NOTIFICATION,
} from "@zos/sensor";
import { getText as t } from "@zos/i18n";
import { BasePage } from "@zeppos/zml/base-page";
import { TITLE } from "../app-side/config";
import { toBase64 } from "../utils/base64";
import { silkHeader } from "../utils/silk";

const { width: W, height: H } = getDeviceInfo();
const HEADER_H = px(92); // header with the topic name, kept at the top while the page scrolls
const HEADER_POLL_MS = 80;
const FILE = "hermes_rec.opus";
const HISTORY_KEY = "chat_v1"; // the agent's active chat (no topic)
const TOPIC_KEY = (id) => "chat_t_" + id; // local cache of a topic's chat
const TOPICS_KEY = "topics_v1";
const LAST_TOPIC_KEY = "topic_last";
const HISTORY_MAX = 20;
const TOPIC_CACHE_MAX = 10;
const SWIPE_RECENT = 8; // swipe set = active chat + pinned topics + this many recent ones
const OLD_TEXT_MAX = 400; // older messages loaded from Telegram are shortened to keep the page light
const AUTO_START = true;

// Silence detection: the recorder writes SILK-mode Opus; every 20 ms frame carries the encoder's VAD bit
const FRAME_MS = 20;
const SILENCE_MS = 1500;
const NO_VOICE_MS = 8000;
const MAX_REC_MS = 45000;
const MIN_VOICED_FRAMES = 8;
// Noise handling: a frame is "voice" only if the encoder flags it AND its gain is within VOICE_DELTA steps
// (~17 dB) of the loudest recent frame. Background audio quieter than your voice then counts as silence.
const VOICE_DELTA = 12;
const PEAK_DECAY = 0.03; // gain steps per frame (1.5 per second)
const START_FRAMES = 12; // voice frames within START_WINDOW to consider that you started speaking
const START_WINDOW = 25;
const SILENCE_FRAMES = SILENCE_MS / 20;
const SILENCE_MAX_VOICED = 3; // a few stray voice frames in the window still count as silence
const POLL_MS = 250;
const STATUS_POLL_MS = 1500;
const STATUS_TIMEOUT_MS = 240000;

const ACCENT = 0x7b61ff;
const ACCENT_PRESS = 0x4b3bb0;
const REC_RED = 0xe5484d;
const DARK_BTN = 0x2a2a2a;
const DARK_PRESS = 0x444444;
const CHOICE_BG = 0x3a2f7a;
const GREY = 0x9a9a9a;
const MARGIN = px(48);
const TEXT_W = W - 2 * MARGIN;
const YOU_SIZE = px(26);
const BODY_SIZE = px(30);
const BTN = px(150);
const QB_W = px(110);
const QB_H = px(56);
const QUICK_KEYS = ["quickYes", "quickNo", "quickContinue"];

const STAGE_TEXT = {
  queued: "stageTranscribing",
  stt: "stageTranscribing",
  sent: "stageSent",
  writing: "stageWriting",
};

let recorder = null;
let vibrator = null;
let storage = null;
let mode = "idle"; // idle | recording | waiting
let pollTimer = null;
let maxTimer = null;
let statusTimer = null;
let vad = null;
let reqSeq = 0;
let player = null;
let playingSlot = null;
let launchParams = {};
let headerTimer = null;
const AUDIO_BTN_W = px(220);
const AUDIO_BTN_H = px(64);

function fmtDur(sec) {
  const s = Math.max(0, Math.round(sec || 0));
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}

function dataPath(p) {
  if (!p) return p;
  if (p.indexOf("data://") === 0 || p.indexOf("/") === 0) return p;
  return "data://download/" + p;
}

const errText = (e) => (e && e.message ? e.message : String(e));

// Bridge errors are stable codes (see bridge/bridge.py); unknown ones are shown as-is.
const ERR_CODES = ["expired", "timeout", "empty_reply", "no_speech", "bad_audio", "internal", "unauthorized", "unknown_job", "missing_input", "network"];
function errMsg(code, fallbackKey) {
  if (!code) return t(fallbackKey);
  if (ERR_CODES.indexOf(code) >= 0) return t("err_" + code);
  return String(code);
}

function parseParams(p) {
  if (!p) return {};
  if (typeof p === "object") return p;
  try { return JSON.parse(p) || {}; } catch (e) { return {}; }
}

function clip(s, n) {
  s = s || "";
  return s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s;
}

// Telegram topic messages -> exchanges {q, a}
function toExchanges(msgs) {
  const out = [];
  let cur = null;
  for (const m of msgs || []) {
    const text = m.text || (m.media === "image" ? t("imageMsg") : m.media === "audio" ? t("audioMsg") : "");
    if (!text) continue;
    if (m.out) {
      cur = { q: text, a: "" };
      out.push(cur);
    } else {
      if (!cur) { cur = { q: "", a: "" }; out.push(cur); }
      cur.a = cur.a ? cur.a + "\n\n" + text : text;
      if (m.choices) cur.choices = m.choices;
    }
  }
  const keep = out.slice(-TOPIC_CACHE_MAX);
  keep.forEach((e, i) => {
    if (i < keep.length - 2) { e.q = clip(e.q, OLD_TEXT_MAX); e.a = clip(e.a, OLD_TEXT_MAX); }
  });
  return keep;
}

const sameChat = (a, b) => JSON.stringify((a || []).map((e) => [e.q, e.a, !!e.choices])) === JSON.stringify((b || []).map((e) => [e.q, e.a, !!e.choices]));

function vibrate(scene) {
  try {
    if (!vibrator) vibrator = new Vibrator();
    vibrator.start({ mode: scene });
  } catch (e) {}
}

Page(
  BasePage({
    onInit(params) {
      launchParams = parseParams(params);
    },

    build() {
      setPageBrightTime({ brightTime: 300000 });
      pauseDropWristScreenOff({ duration: 300000 });
      try { storage = new LocalStorage(); } catch (e) { storage = null; }

      this.headerW = [];
      this.headerY = 0;
      this.top = HEADER_H + px(8);
      this.cursor = this.top;
      this.bubbles = [];

      // topics: the swipe set starts with the agent's active chat (topic null)
      this.allTopics = this.loadJSON(TOPICS_KEY, []);
      let start = launchParams.topic !== undefined ? launchParams.topic : this.loadJSON(LAST_TOPIC_KEY, null);
      this.topic = start || null;
      this.buildSwipeSet();
      this.history = this.loadChat(this.topic);

      this.status = this.ui(hmUI.widget.TEXT, {
        x: MARGIN, y: 0, w: TEXT_W, h: px(40),
        text: t("tapToSpeak"), text_size: px(26), color: GREY,
        align_h: hmUI.align.CENTER_H, align_v: hmUI.align.CENTER_V,
      });
      this.btn = this.ui(hmUI.widget.BUTTON, {
        x: 0, y: 0, w: BTN, h: BTN, radius: BTN / 2,
        normal_color: ACCENT, press_color: ACCENT_PRESS,
        text: t("speak"), text_size: px(34), color: 0xffffff,
        click_func: () => this.onMain(),
      });
      this.quick = QUICK_KEYS.map((k) =>
        this.ui(hmUI.widget.BUTTON, {
          x: 0, y: 0, w: QB_W, h: QB_H, radius: QB_H / 2,
          normal_color: DARK_BTN, press_color: DARK_PRESS,
          text: t(k), text_size: px(24), color: 0xffffff,
          click_func: () => this.sendText(t(k)),
        })
      );
      this.cancelBtn = this.ui(hmUI.widget.BUTTON, {
        x: 0, y: 0, w: px(180), h: QB_H, radius: QB_H / 2,
        normal_color: DARK_BTN, press_color: DARK_PRESS,
        text: t("cancel"), text_size: px(26), color: 0xffffff,
        click_func: () => this.cancelRec(),
      });
      this.topicsBtn = this.ui(hmUI.widget.BUTTON, {
        x: 0, y: 0, w: px(170), h: px(50), radius: px(25),
        normal_color: DARK_BTN, press_color: DARK_PRESS,
        text: t("topics"), text_size: px(24), color: 0xffffff,
        click_func: () => this.openTopics(),
      });
      this.newChat = this.ui(hmUI.widget.BUTTON, {
        x: 0, y: 0, w: px(170), h: px(50), radius: px(25),
        normal_color: 0x000000, press_color: DARK_BTN,
        text: t("newChat"), text_size: px(24), color: GREY,
        click_func: () => this.clearChat(),
      });
      this.spacer = this.ui(hmUI.widget.FILL_RECT, { x: 0, y: 0, w: 1, h: 1, color: 0x000000 });

      this.renderChat(this.history);

      this.updateTitle();
      this.headerLoop();
      this.refreshChat(this.topic);
      this.refreshTopics();

      try {
        onGesture({ callback: (ev) => this.onSwipe(ev) });
      } catch (e) {}
      // physical button: stop and send while listening (useful with background noise), start when idle
      try {
        onKey({
          callback: (key, ev) => {
            if (ev !== KEY_EVENT_CLICK || (key !== KEY_SELECT && key !== KEY_UP && key !== KEY_DOWN && key !== KEY_SHORTCUT)) return false;
            if (mode === "recording") { this.stopRec("manual"); return true; }
            if (mode === "idle") { this.safeStart(); return true; }
            return false;
          },
        });
      } catch (e) {}

      // auto-listen on a fresh launch (or from the shortcut card), not when coming back from the topic list
      const auto = launchParams.autostart !== undefined ? !!launchParams.autostart : launchParams.topic === undefined;
      if (AUTO_START && auto) {
        setTimeout(() => { if (mode === "idle") this.safeStart(); }, 700);
      }
    },

    // ---------- chat container ----------
    ui(type, opts) {
      return hmUI.createWidget(type, opts);
    },
    del(w) {
      try { hmUI.deleteWidget(w); } catch (e) {}
    },
    // y = content coordinate that should appear just below the header
    scrollChat(y) {
      try { scrollTo({ y: -Math.max(0, y - HEADER_H) }); } catch (e) {}
      this.syncHeader();
    },

    // ---------- header (topic name), redrawn on top of the chat and moved with the scroll ----------
    drawHeader() {
      for (const w of this.headerW) { try { hmUI.deleteWidget(w); } catch (e) {} }
      const y = this.headerY;
      const bg = hmUI.createWidget(hmUI.widget.FILL_RECT, { x: 0, y, w: W, h: HEADER_H, color: 0x000000 });
      const line = hmUI.createWidget(hmUI.widget.FILL_RECT, { x: px(120), y: y + HEADER_H - px(2), w: W - px(240), h: px(2), color: 0x222222 });
      this.titleW = hmUI.createWidget(hmUI.widget.TEXT, {
        x: px(80), y: y + px(18), w: W - px(160), h: px(42),
        text: this.titleText || TITLE, text_size: px(30), color: 0xffffff,
        align_h: hmUI.align.CENTER_H, align_v: hmUI.align.CENTER_V, text_style: hmUI.text_style.ELLIPSIS,
      });
      this.posW = hmUI.createWidget(hmUI.widget.TEXT, {
        x: px(140), y: y + px(60), w: W - px(280), h: px(28),
        text: this.posText || "", text_size: px(22), color: GREY,
        align_h: hmUI.align.CENTER_H, align_v: hmUI.align.CENTER_V,
      });
      const openList = () => this.openTopics();
      this.titleW.addEventListener(hmUI.event.CLICK_UP, openList);
      this.posW.addEventListener(hmUI.event.CLICK_UP, openList);
      this.headerW = [bg, line, this.titleW, this.posW];
    },
    syncHeader() {
      let top = 0;
      try { top = Math.abs(getScrollTop() || 0); } catch (e) { return; }
      if (top === this.headerY || !this.headerW.length) return;
      this.headerY = top;
      const [bg, line, title, pos] = this.headerW;
      try {
        bg.setProperty(hmUI.prop.MORE, { x: 0, y: top, w: W, h: HEADER_H });
        line.setProperty(hmUI.prop.MORE, { x: px(120), y: top + HEADER_H - px(2), w: W - px(240), h: px(2) });
        title.setProperty(hmUI.prop.MORE, { x: px(80), y: top + px(18), w: W - px(160), h: px(42) });
        pos.setProperty(hmUI.prop.MORE, { x: px(140), y: top + px(60), w: W - px(280), h: px(28) });
      } catch (e) {}
    },
    headerLoop() {
      this.syncHeader();
      headerTimer = setTimeout(() => this.headerLoop(), HEADER_POLL_MS);
    },

    // ---------- storage helpers ----------
    loadJSON(key, def) {
      try {
        const raw = storage && storage.getItem(key, "");
        return raw ? JSON.parse(raw) : def;
      } catch (e) { return def; }
    },
    saveJSON(key, val) {
      try { storage && storage.setItem(key, JSON.stringify(val)); } catch (e) {}
    },

    // ---------- topics ----------
    buildSwipeSet() {
      const all = this.allTopics || [];
      const pinned = all.filter((x) => x.pinned);
      const recent = all.filter((x) => !x.pinned).slice(0, SWIPE_RECENT);
      const set = [{ id: null, title: TITLE }].concat(pinned, recent);
      if (this.topic && !set.some((x) => x.id === this.topic)) {
        const known = all.find((x) => x.id === this.topic) || { id: this.topic, title: t("topic") };
        set.splice(1 + pinned.length, 0, known);
      }
      this.swipe = set;
      this.idx = Math.max(0, set.findIndex((x) => x.id === this.topic));
    },
    updateTitle() {
      const cur = this.swipe[this.idx] || { title: TITLE };
      this.titleText = cur.title || TITLE;
      this.titleW && this.titleW.setProperty(hmUI.prop.MORE, { text: this.titleText });
      const n = this.swipe.length;
      const pos = n > 1 ? (this.idx > 0 ? "< " : "") + (this.idx + 1) + "/" + n + (this.idx < n - 1 ? " >" : "") : "";
      this.posText = pos;
      this.posW && this.posW.setProperty(hmUI.prop.MORE, { text: pos });
    },
    refreshTopics() {
      this.request({ method: "TOPICS", params: { limit: 40 } }, { timeout: 30000 })
        .then((r) => {
          if (!r || !Array.isArray(r.topics)) return;
          this.allTopics = r.topics.map((x) => ({ id: x.id, title: x.title, pinned: !!x.pinned }));
          this.saveJSON(TOPICS_KEY, this.allTopics);
          this.buildSwipeSet();
          this.updateTitle();
        })
        .catch(() => {});
    },
    onSwipe(ev) {
      if (ev !== GESTURE_LEFT && ev !== GESTURE_RIGHT) return false;
      const dir = ev === GESTURE_LEFT ? 1 : -1;
      const next = this.idx + dir;
      if (next < 0) return false; // first screen: swipe right leaves the app as usual
      if (next >= this.swipe.length) { vibrate(VIBRATOR_SCENE_SHORT_LIGHT); return true; }
      if (mode === "recording" && vad && vad.voiced < MIN_VOICED_FRAMES) this.cancelRec();
      if (mode !== "idle") { vibrate(VIBRATOR_SCENE_SHORT_LIGHT); return true; }
      this.switchTopic(next);
      return true;
    },
    switchTopic(i) {
      this.stopAudio();
      this.idx = i;
      this.topic = this.swipe[i].id;
      this.saveJSON(LAST_TOPIC_KEY, this.topic);
      this.updateTitle();
      this.renderChat(this.loadChat(this.topic));
      this.setStatus(t("tapToSpeak"), GREY);
      this.refreshChat(this.topic);
      vibrate(VIBRATOR_SCENE_SHORT_LIGHT);
    },
    openTopics() {
      if (mode !== "idle") return;
      this.stopAudio();
      replace({ url: "page/topics", params: JSON.stringify({ topic: this.topic }) });
    },

    // ---------- chat of the current topic ----------
    loadChat(topic) {
      const arr = this.loadJSON(topic ? TOPIC_KEY(topic) : HISTORY_KEY, []);
      return Array.isArray(arr) ? arr.slice(-HISTORY_MAX) : [];
    },
    // pull the latest messages of the topic from Telegram (the active chat stays local)
    refreshChat(topic) {
      if (!topic) return;
      this.request({ method: "HISTORY", params: { topic, limit: 12 } }, { timeout: 30000 })
        .then((r) => {
          if (!r || !Array.isArray(r.messages) || this.topic !== topic || mode === "waiting") return;
          const ex = toExchanges(r.messages);
          if (sameChat(ex, this.history)) return;
          this.renderChat(ex);
          this.saveHistory();
        })
        .catch(() => {});
    },
    renderChat(entries) {
      this.pendingMedia = {};
      for (const w of this.bubbles) { try { this.del(w); } catch (e) {} }
      this.bubbles = [];
      this.cursor = this.top;
      this.history = entries;
      for (const h of this.history) this.renderExchange(h);
      const last = this.history[this.history.length - 1];
      if (last && last.choices) this.addChoices(last);
      this.setMode(mode);
      this.placeControls();
      this.scrollToControls();
    },

    // ---------- history ----------
    saveHistory() {
      const max = this.topic ? TOPIC_CACHE_MAX : HISTORY_MAX;
      while (this.history.length > max) {
        const old = this.history.shift();
        for (const m of old.media || []) { if (m.path) { try { rmSync({ path: m.path }); } catch (e) {} } }
      }
      this.saveJSON(this.topic ? TOPIC_KEY(this.topic) : HISTORY_KEY, this.history);
    },
    clearChat() {
      if (mode !== "idle") return;
      this.stopAudio();
      for (const h of this.history) for (const m of h.media || []) { if (m.path) { try { rmSync({ path: m.path }); } catch (e) {} } }
      this.pendingMedia = {};
      for (const w of this.bubbles) { try { this.del(w); } catch (e) {} }
      this.bubbles = [];
      this.history = [];
      this.saveHistory();
      this.cursor = this.top;
      this.placeControls();
      this.scrollChat(0);
      this.setStatus(t("chatCleared"), GREY);
    },

    // ---------- layout ----------
    addBubble(text, size, color, align) {
      if (!text) return null;
      const { height } = hmUI.getTextLayout(text, { text_size: size, text_width: TEXT_W, wrapped: 1 });
      const y = this.cursor;
      const w = this.ui(hmUI.widget.TEXT, {
        x: MARGIN, y, w: TEXT_W, h: height + px(8),
        text, text_size: size, color, align_h: align, text_style: hmUI.text_style.WRAP,
      });
      this.bubbles.push(w);
      this.cursor = y + height + px(22);
      return y;
    },
    addYou(text) {
      return this.addBubble(text ? `«${text}»` : "", YOU_SIZE, GREY, hmUI.align.RIGHT);
    },
    addReply(text) {
      return this.addBubble(text, BODY_SIZE, 0xffffff, hmUI.align.LEFT);
    },
    renderExchange(h) {
      this.addYou(h.q);
      this.addReply(h.a);
      for (const m of h.media || []) {
        if (m.path && !statSync({ path: m.path })) m.path = null; // file gone
        if (m.path) this.addMediaSlot(m);
      }
    },

    // ---------- questions from the agent: approvals and multiple choice ----------
    addChoices(entry) {
      const c = entry.choices;
      if (!c || !c.buttons || !c.buttons.length) return;
      this.choiceWidgets = [];
      const h = px(60);
      for (const b of c.buttons) {
        const text = clip(b.label, 28);
        const w = this.ui(hmUI.widget.BUTTON, {
          x: MARGIN, y: this.cursor, w: TEXT_W, h, radius: px(16),
          normal_color: CHOICE_BG, press_color: ACCENT_PRESS,
          text, text_size: px(24), color: 0xffffff,
          click_func: () => this.pressChoice(entry, b),
        });
        this.bubbles.push(w);
        this.choiceWidgets.push(w);
        this.cursor += h + px(10);
      }
      this.cursor += px(12);
      if (c.free) this.freeAnswer = true;
    },
    dropPendingChoices() {
      const last = this.history[this.history.length - 1];
      if (last && last.choices) { delete last.choices; this.saveHistory(); }
      this.removeChoices();
    },
    removeChoices() {
      for (const w of this.choiceWidgets || []) { try { w.setProperty(hmUI.prop.VISIBLE, false); } catch (e) {} }
      this.choiceWidgets = [];
      this.freeAnswer = false;
    },
    pressChoice(entry, b) {
      if (mode === "recording") this.cancelRec();
      if (mode !== "idle" || !entry.choices) return;
      const msg = entry.choices.msg;
      delete entry.choices;
      this.saveHistory();
      this.removeChoices();
      vibrate(VIBRATOR_SCENE_SHORT_LIGHT);
      this.setMode("waiting");
      const params = { msg, index: b.i };
      this.startJob(params, b.label, "PRESS");
    },

    // ---------- media (images and audio in replies) ----------
    addMediaSlot(item) {
      const y = this.cursor;
      const slot = { item, y };
      if (item.kind === "image") {
        const w = Math.min(item.w || TEXT_W, TEXT_W);
        const h = Math.round((item.h || w) * (w / (item.w || w)));
        slot.w = w;
        slot.h = h;
        slot.ph = this.ui(hmUI.widget.TEXT, {
          x: MARGIN, y, w: TEXT_W, h,
          text: item.path ? "" : t("imageLoading"), text_size: px(24), color: GREY,
          align_h: hmUI.align.CENTER_H, align_v: hmUI.align.CENTER_V,
        });
        this.bubbles.push(slot.ph);
        if (item.path) this.showImage(slot);
        this.cursor = y + h + px(22);
      } else {
        slot.btn = this.ui(hmUI.widget.BUTTON, {
          x: MARGIN, y, w: AUDIO_BTN_W, h: AUDIO_BTN_H, radius: AUDIO_BTN_H / 2,
          normal_color: DARK_BTN, press_color: DARK_PRESS,
          text: item.path ? this.audioLabel(item) : t("audioLoading"), text_size: px(26), color: 0xffffff,
          click_func: () => this.toggleAudio(slot),
        });
        this.bubbles.push(slot.btn);
        this.cursor = y + AUDIO_BTN_H + px(22);
      }
      return slot;
    },

    showImage(slot) {
      const img = this.ui(hmUI.widget.IMG, {
        x: MARGIN + Math.floor((TEXT_W - slot.w) / 2), y: slot.y, w: slot.w, h: slot.h,
        src: slot.item.path,
      });
      this.bubbles.push(img);
      slot.ph.setProperty(hmUI.prop.MORE, { text: "" });
    },

    audioLabel(item) {
      return t("play") + " " + fmtDur(item.dur);
    },

    toggleAudio(slot) {
      if (!slot.item.path) return;
      if (playingSlot === slot) return this.stopAudio();
      this.stopAudio();
      try {
        if (!player) {
          player = create(id.PLAYER);
          player.addEventListener(player.event.PREPARE, (ok) => {
            if (ok) player.start();
            else this.audioEnded(t("audioPlayError"));
          });
          player.addEventListener(player.event.COMPLETE, () => this.audioEnded());
        }
        playingSlot = slot;
        slot.btn.setProperty(hmUI.prop.MORE, { text: t("stop") });
        player.setSource(player.source.FILE, { file: slot.item.path });
        player.prepare();
      } catch (e) {
        this.audioEnded(t("audioPlayError"));
      }
    },

    stopAudio() {
      if (!playingSlot) return;
      try { player.stop(); } catch (e) {}
      this.audioEnded();
    },

    audioEnded(errMsgText) {
      const slot = playingSlot;
      playingSlot = null;
      if (slot) slot.btn.setProperty(hmUI.prop.MORE, { text: this.audioLabel(slot.item) });
      if (errMsgText) this.setStatus(errMsgText, REC_RED);
    },

    // ask the phone to fetch each attachment; files arrive in onReceivedFile
    requestMedia(entry, slots) {
      const next = (i) => {
        if (i >= slots.length) return;
        const slot = slots[i];
        slot.entry = entry;
        this.pendingMedia[slot.item.id] = slot;
        this.request({ method: "MEDIA", params: { id: slot.item.id, kind: slot.item.kind } }, { timeout: 90000 })
          .then((r) => {
            if (!r || !r.ok) this.mediaFailed(slot);
          })
          .catch(() => this.mediaFailed(slot))
          .finally(() => next(i + 1));
      };
      next(0);
    },

    mediaFailed(slot) {
      delete this.pendingMedia[slot.item.id];
      const msg = t("mediaFailed");
      if (slot.ph) slot.ph.setProperty(hmUI.prop.MORE, { text: msg });
      if (slot.btn) slot.btn.setProperty(hmUI.prop.MORE, { text: msg });
    },

    onReceivedFile(file) {
      file.on("change", (ev) => {
        const state = ev && ev.data && ev.data.readyState;
        let params = file.params || {};
        if (typeof params === "string") { try { params = JSON.parse(params); } catch (e) { params = {}; } }
        const key = params.id || Object.keys(this.pendingMedia).find((k) => (file.fileName || "").indexOf(k) >= 0);
        const slot = key && this.pendingMedia[key];
        if (!slot) return;
        if (state === "transferred") {
          delete this.pendingMedia[key];
          slot.item.path = dataPath(file.filePath || file.fileName);
          if (slot.item.kind === "image") this.showImage(slot);
          else slot.btn.setProperty(hmUI.prop.MORE, { text: this.audioLabel(slot.item) });
          this.saveHistory();
        } else if (state === "error") {
          this.mediaFailed(slot);
        }
      });
    },

    placeControls() {
      const y = this.cursor + px(10);
      const btnY = y + px(48);
      const rowY = btnY + BTN + px(14);
      this.status.setProperty(hmUI.prop.MORE, { x: MARGIN, y, w: TEXT_W, h: px(40) });
      this.btn.setProperty(hmUI.prop.MORE, { x: (W - BTN) / 2, y: btnY, w: BTN, h: BTN });
      const gap = px(8);
      const rowW = QB_W * 3 + gap * 2;
      this.quick.forEach((b, i) => {
        b.setProperty(hmUI.prop.MORE, { x: (W - rowW) / 2 + i * (QB_W + gap), y: rowY, w: QB_W, h: QB_H });
      });
      this.cancelBtn.setProperty(hmUI.prop.MORE, { x: (W - px(180)) / 2, y: rowY, w: px(180), h: QB_H });
      const ncY = rowY + QB_H + px(16);
      const two = !this.topic; // "New chat" only clears the local active chat
      const bw = px(170);
      const bx = two ? (W - 2 * bw - gap) / 2 : (W - bw) / 2;
      this.topicsBtn.setProperty(hmUI.prop.MORE, { x: bx, y: ncY, w: bw, h: px(50) });
      this.newChat.setProperty(hmUI.prop.MORE, { x: bx + bw + gap, y: ncY, w: bw, h: px(50) });
      this.spacer.setProperty(hmUI.prop.MORE, { x: 0, y: ncY + px(50), w: 1, h: px(100) });
      this.controlsY = y;
      this.drawHeader(); // widgets created later are drawn on top, so the header is recreated last
    },
    scrollToControls() {
      this.scrollChat(this.controlsY - px(10));
    },
    scrollToY(y) {
      this.scrollChat(y - px(10));
    },

    setStatus(t, color = GREY) {
      this.status.setProperty(hmUI.prop.MORE, { text: t, color });
    },

    setMode(m) {
      mode = m;
      const idle = m === "idle";
      this.quick.forEach((b) => b.setProperty(hmUI.prop.VISIBLE, idle));
      this.newChat.setProperty(hmUI.prop.VISIBLE, idle && !this.topic);
      this.topicsBtn.setProperty(hmUI.prop.VISIBLE, idle);
      this.cancelBtn.setProperty(hmUI.prop.VISIBLE, m === "recording");
      if (m === "idle") this.btn.setProperty(hmUI.prop.MORE, { text: t("speak"), normal_color: ACCENT });
      if (m === "recording") this.btn.setProperty(hmUI.prop.MORE, { text: t("send"), normal_color: REC_RED });
      if (m === "waiting") this.btn.setProperty(hmUI.prop.MORE, { text: t("cancel"), normal_color: DARK_BTN });
    },

    // ---------- main button ----------
    onMain() {
      if (mode === "idle") this.safeStart();
      else if (mode === "recording") this.stopRec("manual");
      else if (mode === "waiting") this.cancelWait();
    },

    safeStart() {
      try {
        this.startRec();
      } catch (e) {
        this.cleanupRec();
        this.setMode("idle");
        this.setStatus(t("error") + ": " + errText(e), REC_RED);
        vibrate(VIBRATOR_SCENE_SHORT_STRONG);
      }
    },

    // ---------- recording ----------
    startRec() {
      this.stopAudio();
      this.setStatus(t("micStarting"), ACCENT);
      try { rmSync({ path: FILE }); } catch (e) {}
      if (!recorder) recorder = create(id.RECORDER);
      if (!recorder) throw new Error(t("recorderUnavailable"));
      recorder.setFormat(codec.OPUS, { target_file: `data://${FILE}` });
      recorder.start();
      vad = { pos: 0, rest: null, frames: 0, voiced: 0, lastVoice: 0, ok: true, peak: 0, started: false, hist: [], gainOk: true };
      this.setMode("recording");
      this.setStatus(t("listening"), REC_RED);
      this.scrollToControls();
      vibrate(VIBRATOR_SCENE_SHORT_MIDDLE);
      maxTimer = setTimeout(() => { if (mode === "recording") this.stopRec("max"); }, MAX_REC_MS);
      this.schedulePoll();
    },

    schedulePoll() {
      pollTimer = setTimeout(() => {
        if (mode !== "recording") return;
        try { this.pollVad(); } catch (e) { vad.ok = false; }
        if (mode === "recording") this.schedulePoll();
      }, POLL_MS);
    },

    pollVad() {
      if (!vad.ok) return;
      const st = statSync({ path: FILE });
      if (!st || st.size <= vad.pos) return;
      const n = st.size - vad.pos;
      const buf = new ArrayBuffer(n);
      const fd = openSync({ path: FILE, flag: O_RDONLY });
      readSync({ fd, buffer: buf, options: { position: vad.pos } });
      closeSync({ fd });
      vad.pos = st.size;
      let b = new Uint8Array(buf);
      if (vad.rest && vad.rest.length) {
        const m = new Uint8Array(vad.rest.length + b.length);
        m.set(vad.rest, 0);
        m.set(b, vad.rest.length);
        b = m;
      }
      let i = 0;
      while (i + 9 <= b.length) {
        const len = ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
        if (len === 0 || len > 1000) { vad.ok = false; return; }
        if (i + 8 + len > b.length) break;
        const toc = b[i + 8];
        const silk = (toc >> 3) < 12;
        let voiced;
        if (!silk || len < 2) {
          voiced = true;
        } else if (vad.gainOk) {
          let h = null;
          try { h = silkHeader(b, i + 9, i + 8 + len); } catch (e) { vad.gainOk = false; }
          if (h) {
            const g = h.gain < 0 ? vad.peak : h.gain;
            vad.peak = Math.max(g, vad.peak - PEAK_DECAY);
            voiced = h.vad === 1 && g >= vad.peak - VOICE_DELTA;
          } else {
            voiced = (b[i + 9] & 0x80) !== 0;
          }
        } else {
          voiced = (b[i + 9] & 0x80) !== 0;
        }
        vad.frames++;
        if (voiced) { vad.voiced++; vad.lastVoice = vad.frames; }
        vad.hist.push(voiced ? 1 : 0);
        if (vad.hist.length > SILENCE_FRAMES) vad.hist.shift();
        if (!vad.started) {
          let n2 = 0;
          for (let k = Math.max(0, vad.hist.length - START_WINDOW); k < vad.hist.length; k++) n2 += vad.hist[k];
          if (n2 >= START_FRAMES || vad.voiced >= START_FRAMES * 3) vad.started = true;
        }
        i += 8 + len;
      }
      vad.rest = b.slice(i);
      if (vad.started) {
        let inWin = 0;
        for (const x of vad.hist) inWin += x;
        if (vad.hist.length >= SILENCE_FRAMES && inWin <= SILENCE_MAX_VOICED) this.stopRec("silence");
      } else if (vad.frames * FRAME_MS >= NO_VOICE_MS) {
        this.stopRec("novoice");
      }
    },

    cleanupRec() {
      if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
      if (maxTimer) { clearTimeout(maxTimer); maxTimer = null; }
    },

    cancelRec() {
      if (mode !== "recording") return;
      this.cleanupRec();
      try { recorder.stop(); } catch (e) {}
      this.setMode("idle");
      this.setStatus(t("cancelled"), GREY);
      vibrate(VIBRATOR_SCENE_SHORT_LIGHT);
    },

    stopRec(reason) {
      this.cleanupRec();
      try { recorder.stop(); } catch (e) {}
      if (reason === "novoice") {
        this.setMode("idle");
        this.setStatus(t("noVoice"), GREY);
        vibrate(VIBRATOR_SCENE_SHORT_LIGHT);
        return;
      }
      vibrate(VIBRATOR_SCENE_SHORT_LIGHT);
      this.setMode("waiting");
      this.setStatus(t("preparingAudio"), ACCENT);
      setTimeout(() => this.sendAudio(), 400);
    },

    readAudio() {
      const st = statSync({ path: FILE });
      if (!st || !st.size) throw new Error(t("emptyRecording"));
      const buf = new ArrayBuffer(st.size);
      const fd = openSync({ path: FILE, flag: O_RDONLY });
      readSync({ fd, buffer: buf });
      closeSync({ fd });
      return new Uint8Array(buf);
    },

    // ---------- send and wait ----------
    sendAudio() {
      if (mode !== "waiting") return;
      this.dropPendingChoices();
      let audio;
      try {
        audio = toBase64(this.readAudio());
      } catch (e) {
        return this.finish(t("audioError") + ": " + errText(e), true);
      }
      this.startJob({ audio_b64: audio, fmt: "opus" }, null);
    },

    sendText(t) {
      if (mode !== "idle") return;
      this.dropPendingChoices();
      this.setMode("waiting");
      this.startJob({ text: t }, t);
    },

    startJob(params, knownText, method = "ASK") {
      const seq = ++reqSeq;
      this.current = { seq, job: null, shownYou: false, q: knownText || "", started: Date.now(), topic: this.topic };
      if (this.topic) params.topic = this.topic;
      if (knownText) {
        this.current.yTop = this.addYou(knownText);
        this.current.shownYou = true;
        this.placeControls();
      }
      this.setStatus(knownText ? t("stageSent") : t("uploadingAudio"), ACCENT);
      this.request({ method, params }, { timeout: 90000 })
        .then((r) => {
          if (seq !== reqSeq) return;
          if (!r || !r.job) return this.finish(errMsg(r && r.error, "bridgeUnavailable"), true);
          this.current.job = r.job;
          this.pollStatus(seq);
        })
        .catch(() => { if (seq === reqSeq) this.finish(t("phoneUnreachable"), true); });
    },

    pollStatus(seq) {
      statusTimer = setTimeout(() => {
        if (seq !== reqSeq || mode !== "waiting") return;
        const cur = this.current;
        if (Date.now() - cur.started > STATUS_TIMEOUT_MS) return this.finish(t("err_timeout"), true);
        this.request({ method: "STATUS", params: { job: cur.job } }, { timeout: 20000 })
          .then((r) => {
            if (seq !== reqSeq) return;
            r = r || {};
            if (r.transcript && !cur.shownYou) {
              cur.q = r.transcript;
              cur.yTop = this.addYou(r.transcript);
              cur.shownYou = true;
              this.placeControls();
            }
            if (r.status === "pending") {
              this.setStatus(t(STAGE_TEXT[r.stage] || "stageWaiting"), ACCENT);
              return this.pollStatus(seq);
            }
            if (r.status === "done") {
              const y = this.addReply(r.reply || "");
              const media = (r.media || []).map((m) => ({ id: m.id, kind: m.kind, w: m.w, h: m.h, dur: m.dur, path: null }));
              const slots = media.map((m) => this.addMediaSlot(m));
              this.placeControls();
              const entry = { q: cur.q, a: r.reply || "", media };
              if (r.choices) entry.choices = r.choices;
              this.history.push(entry);
              this.saveHistory();
              if (entry.choices) { this.addChoices(entry); this.placeControls(); }
              if (slots.length) this.requestMedia(entry, slots);
              this.scrollToY(cur.yTop != null ? cur.yTop : y);
              vibrate(VIBRATOR_SCENE_NOTIFICATION);
              return this.finish(entry.choices ? t(entry.choices.free ? "chooseOrSpeak" : "choose") : t("tapToSpeak"), false);
            }
            if (r.status === "cancelled") return this.finish(t("cancelled"), false);
            return this.finish(errMsg(r.error, "error"), true);
          })
          .catch(() => {
            if (seq !== reqSeq) return;
            this.pollStatus(seq); // retry: BLE can drop a message
          });
      }, STATUS_POLL_MS);
    },

    cancelWait() {
      const cur = this.current;
      reqSeq++;
      if (statusTimer) { clearTimeout(statusTimer); statusTimer = null; }
      if (cur && cur.job) this.request({ method: "CANCEL", params: { job: cur.job } }, { timeout: 15000 }).catch(() => {});
      if (cur && cur.shownYou) {
        this.history.push({ q: cur.q, a: "" });
        this.saveHistory();
      }
      this.finish(t("cancelled"), false);
      vibrate(VIBRATOR_SCENE_SHORT_LIGHT);
    },

    finish(msg, isError) {
      if (statusTimer) { clearTimeout(statusTimer); statusTimer = null; }
      this.setMode("idle");
      this.setStatus(msg, isError ? REC_RED : GREY);
      if (isError) vibrate(VIBRATOR_SCENE_SHORT_STRONG);
    },

    onDestroy() {
      try { offGesture(); } catch (e) {}
      try { offKey(); } catch (e) {}
      if (headerTimer) { clearTimeout(headerTimer); headerTimer = null; }
      this.cleanupRec();
      if (statusTimer) clearTimeout(statusTimer);
      if (mode === "recording") { try { recorder.stop(); } catch (e) {} }
      try { vibrator && vibrator.stop(); } catch (e) {}
      try { if (player) { player.stop(); player.release && player.release(); } } catch (e) {}
    },
  })
);
