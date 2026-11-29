import * as hmUI from "@zos/ui";
import { getDeviceInfo } from "@zos/device";
import { px } from "@zos/utils";
import { create, id, codec } from "@zos/media";
import { openSync, readSync, closeSync, statSync, rmSync, O_RDONLY } from "@zos/fs";
import { setPageBrightTime, pauseDropWristScreenOff } from "@zos/display";
import { scrollTo } from "@zos/page";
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

const { width: W } = getDeviceInfo();
const FILE = "hermes_rec.opus";
const HISTORY_KEY = "chat_v1";
const HISTORY_MAX = 20;
const AUTO_START = true;

// Silence detection: the recorder writes SILK-mode Opus; every 20 ms frame carries the encoder's VAD bit
const FRAME_MS = 20;
const SILENCE_MS = 1500;
const NO_VOICE_MS = 8000;
const MAX_REC_MS = 60000;
const MIN_VOICED_FRAMES = 8;
const POLL_MS = 250;
const STATUS_POLL_MS = 1500;
const STATUS_TIMEOUT_MS = 240000;

const ACCENT = 0x7b61ff;
const ACCENT_PRESS = 0x4b3bb0;
const REC_RED = 0xe5484d;
const DARK_BTN = 0x2a2a2a;
const DARK_PRESS = 0x444444;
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
const ERR_CODES = ["timeout", "empty_reply", "no_speech", "bad_audio", "internal", "unauthorized", "unknown_job", "missing_input", "network"];
function errMsg(code, fallbackKey) {
  if (!code) return t(fallbackKey);
  if (ERR_CODES.indexOf(code) >= 0) return t("err_" + code);
  return String(code);
}

function vibrate(scene) {
  try {
    if (!vibrator) vibrator = new Vibrator();
    vibrator.start({ mode: scene });
  } catch (e) {}
}

Page(
  BasePage({
    build() {
      setPageBrightTime({ brightTime: 300000 });
      pauseDropWristScreenOff({ duration: 300000 });
      try { storage = new LocalStorage(); } catch (e) { storage = null; }

      hmUI.createWidget(hmUI.widget.TEXT, {
        x: 0, y: px(24), w: W, h: px(44),
        text: TITLE, text_size: px(34), color: 0xffffff,
        align_h: hmUI.align.CENTER_H, align_v: hmUI.align.CENTER_V,
      });

      this.top = px(84);
      this.cursor = this.top;
      this.bubbles = [];
      this.history = this.loadHistory();

      this.status = hmUI.createWidget(hmUI.widget.TEXT, {
        x: MARGIN, y: 0, w: TEXT_W, h: px(40),
        text: t("tapToSpeak"), text_size: px(26), color: GREY,
        align_h: hmUI.align.CENTER_H, align_v: hmUI.align.CENTER_V,
      });
      this.btn = hmUI.createWidget(hmUI.widget.BUTTON, {
        x: 0, y: 0, w: BTN, h: BTN, radius: BTN / 2,
        normal_color: ACCENT, press_color: ACCENT_PRESS,
        text: t("speak"), text_size: px(34), color: 0xffffff,
        click_func: () => this.onMain(),
      });
      this.quick = QUICK_KEYS.map((k) =>
        hmUI.createWidget(hmUI.widget.BUTTON, {
          x: 0, y: 0, w: QB_W, h: QB_H, radius: QB_H / 2,
          normal_color: DARK_BTN, press_color: DARK_PRESS,
          text: t(k), text_size: px(24), color: 0xffffff,
          click_func: () => this.sendText(t(k)),
        })
      );
      this.cancelBtn = hmUI.createWidget(hmUI.widget.BUTTON, {
        x: 0, y: 0, w: px(180), h: QB_H, radius: QB_H / 2,
        normal_color: DARK_BTN, press_color: DARK_PRESS,
        text: t("cancel"), text_size: px(26), color: 0xffffff,
        click_func: () => this.cancelRec(),
      });
      this.newChat = hmUI.createWidget(hmUI.widget.BUTTON, {
        x: 0, y: 0, w: px(200), h: px(50), radius: px(25),
        normal_color: 0x000000, press_color: DARK_BTN,
        text: t("newChat"), text_size: px(24), color: GREY,
        click_func: () => this.clearChat(),
      });
      this.spacer = hmUI.createWidget(hmUI.widget.FILL_RECT, { x: 0, y: 0, w: 1, h: 1, color: 0x000000 });

      this.pendingMedia = {};
      for (const h of this.history) this.renderExchange(h);
      this.setMode("idle");
      this.placeControls();
      this.scrollToControls();

      if (AUTO_START) {
        setTimeout(() => { if (mode === "idle") this.safeStart(); }, 700);
      }
    },

    // ---------- history ----------
    loadHistory() {
      try {
        const raw = storage && storage.getItem(HISTORY_KEY, "");
        const arr = raw ? JSON.parse(raw) : [];
        return Array.isArray(arr) ? arr.slice(-HISTORY_MAX) : [];
      } catch (e) { return []; }
    },
    saveHistory() {
      while (this.history.length > HISTORY_MAX) {
        const old = this.history.shift();
        for (const m of old.media || []) { if (m.path) { try { rmSync({ path: m.path }); } catch (e) {} } }
      }
      try { storage && storage.setItem(HISTORY_KEY, JSON.stringify(this.history.slice(-HISTORY_MAX))); } catch (e) {}
    },
    clearChat() {
      if (mode !== "idle") return;
      this.stopAudio();
      for (const h of this.history) for (const m of h.media || []) { if (m.path) { try { rmSync({ path: m.path }); } catch (e) {} } }
      this.pendingMedia = {};
      for (const w of this.bubbles) { try { hmUI.deleteWidget(w); } catch (e) {} }
      this.bubbles = [];
      this.history = [];
      this.saveHistory();
      this.cursor = this.top;
      this.placeControls();
      try { scrollTo({ y: 0 }); } catch (e) {}
      this.setStatus(t("chatCleared"), GREY);
    },

    // ---------- layout ----------
    addBubble(text, size, color, align) {
      if (!text) return null;
      const { height } = hmUI.getTextLayout(text, { text_size: size, text_width: TEXT_W, wrapped: 1 });
      const y = this.cursor;
      const w = hmUI.createWidget(hmUI.widget.TEXT, {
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

    // ---------- media (images and audio in replies) ----------
    addMediaSlot(item) {
      const y = this.cursor;
      const slot = { item, y };
      if (item.kind === "image") {
        const w = Math.min(item.w || TEXT_W, TEXT_W);
        const h = Math.round((item.h || w) * (w / (item.w || w)));
        slot.w = w;
        slot.h = h;
        slot.ph = hmUI.createWidget(hmUI.widget.TEXT, {
          x: MARGIN, y, w: TEXT_W, h,
          text: item.path ? "" : t("imageLoading"), text_size: px(24), color: GREY,
          align_h: hmUI.align.CENTER_H, align_v: hmUI.align.CENTER_V,
        });
        this.bubbles.push(slot.ph);
        if (item.path) this.showImage(slot);
        this.cursor = y + h + px(22);
      } else {
        slot.btn = hmUI.createWidget(hmUI.widget.BUTTON, {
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
      const img = hmUI.createWidget(hmUI.widget.IMG, {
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
      this.newChat.setProperty(hmUI.prop.MORE, { x: (W - px(200)) / 2, y: ncY, w: px(200), h: px(50) });
      this.spacer.setProperty(hmUI.prop.MORE, { x: 0, y: ncY + px(50), w: 1, h: px(100) });
      this.controlsY = y;
    },
    scrollToControls() {
      try { scrollTo({ y: -Math.max(0, this.controlsY - px(70)) }); } catch (e) {}
    },
    scrollToY(y) {
      try { scrollTo({ y: -Math.max(0, y - px(70)) }); } catch (e) {}
    },

    setStatus(t, color = GREY) {
      this.status.setProperty(hmUI.prop.MORE, { text: t, color });
    },

    setMode(m) {
      mode = m;
      const idle = m === "idle";
      this.quick.forEach((b) => b.setProperty(hmUI.prop.VISIBLE, idle));
      this.newChat.setProperty(hmUI.prop.VISIBLE, idle);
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
      vad = { pos: 0, rest: null, frames: 0, voiced: 0, lastVoice: 0, ok: true };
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
        const voiced = !silk || len < 2 || (b[i + 9] & 0x80) !== 0;
        vad.frames++;
        if (voiced) { vad.voiced++; vad.lastVoice = vad.frames; }
        i += 8 + len;
      }
      vad.rest = b.slice(i);
      if (vad.voiced >= MIN_VOICED_FRAMES) {
        if ((vad.frames - vad.lastVoice) * FRAME_MS >= SILENCE_MS) this.stopRec("silence");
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
      this.setMode("waiting");
      this.startJob({ text: t }, t);
    },

    startJob(params, knownText) {
      const seq = ++reqSeq;
      this.current = { seq, job: null, shownYou: false, q: knownText || "", started: Date.now() };
      if (knownText) {
        this.current.yTop = this.addYou(knownText);
        this.current.shownYou = true;
        this.placeControls();
      }
      this.setStatus(knownText ? t("stageSent") : t("uploadingAudio"), ACCENT);
      this.request({ method: "ASK", params }, { timeout: 90000 })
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
              this.history.push(entry);
              this.saveHistory();
              if (slots.length) this.requestMedia(entry, slots);
              this.scrollToY(cur.yTop != null ? cur.yTop : y);
              vibrate(VIBRATOR_SCENE_NOTIFICATION);
              return this.finish(t("tapToSpeak"), false);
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
      this.cleanupRec();
      if (statusTimer) clearTimeout(statusTimer);
      if (mode === "recording") { try { recorder.stop(); } catch (e) {} }
      try { vibrator && vibrator.stop(); } catch (e) {}
      try { if (player) { player.stop(); player.release && player.release(); } } catch (e) {}
    },
  })
);
