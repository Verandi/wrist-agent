import * as hmUI from "@zos/ui";
import { push } from "@zos/router";
import { px } from "@zos/utils";
import { getText as t } from "@zos/i18n";
import { TITLE } from "../app-side/config";

// Shortcut card (the screen to the right of the watch face): one tap opens the app already listening.
const ACCENT = 0x7b61ff;

AppWidget({
  build() {
    try {
      const H = px(150);
      try { hmUI.setAppWidgetSize({ h: H }); } catch (e) {}
      const size = hmUI.getAppWidgetSize() || {};
      const w = size.w || px(400);
      const go = () => push({ url: "page/index", params: JSON.stringify({ autostart: true }) });
      hmUI.createWidget(hmUI.widget.BUTTON, {
        x: 0, y: 0, w, h: H, radius: size.radius || px(30),
        normal_color: 0x1c1c1c, press_color: 0x333333,
        text: "", click_func: go,
      });
      const C = px(96);
      const mic = hmUI.createWidget(hmUI.widget.CIRCLE, {
        center_x: px(24) + C / 2, center_y: H / 2, radius: C / 2, color: ACCENT,
      });
      mic.addEventListener(hmUI.event.CLICK_UP, go);
      // simple microphone glyph drawn with shapes (no font glyph needed)
      hmUI.createWidget(hmUI.widget.FILL_RECT, {
        x: px(24) + C / 2 - px(11), y: H / 2 - px(28), w: px(22), h: px(38), radius: px(11), color: 0xffffff,
      });
      hmUI.createWidget(hmUI.widget.FILL_RECT, {
        x: px(24) + C / 2 - px(3), y: H / 2 + px(14), w: px(6), h: px(14), color: 0xffffff,
      });
      hmUI.createWidget(hmUI.widget.FILL_RECT, {
        x: px(24) + C / 2 - px(14), y: H / 2 + px(26), w: px(28), h: px(5), radius: px(2), color: 0xffffff,
      });
      const tx = px(24) + C + px(20);
      const title = hmUI.createWidget(hmUI.widget.TEXT, {
        x: tx, y: H / 2 - px(40), w: w - tx - px(16), h: px(40),
        text: TITLE, text_size: px(32), color: 0xffffff,
        align_v: hmUI.align.CENTER_V, text_style: hmUI.text_style.ELLIPSIS,
      });
      const sub = hmUI.createWidget(hmUI.widget.TEXT, {
        x: tx, y: H / 2 + px(2), w: w - tx - px(16), h: px(36),
        text: t("tapToSpeak"), text_size: px(24), color: 0x9a9a9a,
        align_v: hmUI.align.CENTER_V, text_style: hmUI.text_style.ELLIPSIS,
      });
      title.addEventListener(hmUI.event.CLICK_UP, go);
      sub.addEventListener(hmUI.event.CLICK_UP, go);
    } catch (e) {
      console.log("card error", e);
    }
  },
});
