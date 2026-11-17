// Function keys overlay: F1..F10 across the top of the screen. The bar fades in while the
// pointer is over that band (or for a few seconds after a touch, since touch screens have no
// hover) and each key sends the same KeyboardEvent.code values as the physical keyboard.
// Several keys can be held at once, one per pointer.
(function (root) {
  "use strict";

  const TOUCH_HIDE_MS = 3000;     // how long the bar stays after a touch

  // opts: { app, zone, focusCanvas }. app needs onKeyDown(code) / onKeyUp(code).
  function init(opts) {
    const config = opts && typeof opts === "object" ? opts : {};
    const app = config.app;
    const zone = config.zone;
    if (!app || !zone || typeof app.onKeyDown !== "function") return;
    if (zone.dataset.initialized === "1") return;
    zone.dataset.initialized = "1";

    const focusCanvas = typeof config.focusCanvas === "function" ? config.focusCanvas : function () {};
    const held = new Map();           // pointerId -> { button, code }
    let hideTimer = 0;

    function setVisible(visible) { zone.classList.toggle("visible", visible); }

    function release(pointerId) {
      const state = held.get(pointerId);
      if (!state) return;
      held.delete(pointerId);
      state.button.classList.remove("pressed");
      app.onKeyUp(state.code);
    }

    zone.addEventListener("pointerenter", function (e) {
      if (e.pointerType === "touch") return;
      clearTimeout(hideTimer);
      setVisible(true);
    });
    zone.addEventListener("pointerleave", function (e) {
      if (e.pointerType === "touch") return;
      if (held.size === 0) setVisible(false);
    });

    zone.addEventListener("pointerdown", function (e) {
      const button = e.target.closest ? e.target.closest(".functionKey") : null;
      const wasVisible = zone.classList.contains("visible");
      if (e.pointerType === "touch") {
        // A touch first reveals the bar; a touch on a key also presses it.
        clearTimeout(hideTimer);
        setVisible(true);
        hideTimer = setTimeout(function () { if (held.size === 0) setVisible(false); }, TOUCH_HIDE_MS);
      }
      if (!button || !wasVisible) {
        focusCanvas();
        return;
      }
      e.preventDefault();
      if (button.setPointerCapture) {
        try { button.setPointerCapture(e.pointerId); } catch (err) { /* capture is optional */ }
      }
      release(e.pointerId);
      const code = button.getAttribute("data-code");
      held.set(e.pointerId, { button: button, code: code });
      button.classList.add("pressed");
      app.onKeyDown(code);
      focusCanvas();
    });

    function onPointerEnd(e) {
      release(e.pointerId);
      if (e.pointerType !== "touch" && held.size === 0 && !zone.matches(":hover")) setVisible(false);
    }
    zone.addEventListener("pointerup", onPointerEnd);
    zone.addEventListener("pointercancel", onPointerEnd);
    zone.addEventListener("lostpointercapture", onPointerEnd);
  }

  root.PCE_STFunctionKeysUI = { init: init };
})(window);
