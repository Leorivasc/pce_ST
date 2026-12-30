// Canvas widgets of the Neon Deck page (index.html).
//
// They add what the ST deck needs to the Neon Deck set: toolbar buttons with active, busy
// and disabled states, a selectable list, a password field, the Atari ST keyboard and the
// joystick. They draw with p5 and take their colors from the active Neon Deck theme (the
// global UI object).
(function () {
  "use strict";

  const Logic = window.PCE_STDeckLogic;

  function rgba(colorArray, alpha) {
    return color(colorArray[0], colorArray[1], colorArray[2], alpha === undefined ? 255 : alpha);
  }

  function inside(bounds, mx, my) {
    return mx >= bounds.x && mx <= bounds.x + bounds.w && my >= bounds.y && my <= bounds.y + bounds.h;
  }

  // Text that does not fit is cut with an ellipsis.
  function fitText(value, maxWidth) {
    let text = String(value);
    if (textWidth(text) <= maxWidth) return text;
    while (text.length > 1 && textWidth(text + "...") > maxWidth) text = text.slice(0, -1);
    return text + "...";
  }

  // Sets the text size, made smaller when the text is wider than maxWidth.
  function fitTextSize(value, size, maxWidth) {
    textSize(size);
    const measured = textWidth(String(value));
    if (measured > maxWidth && measured > 0) textSize(Math.max(5, (size * maxWidth) / measured));
  }

  // -------------------------------------------------------------------
  // Button with optional active, busy, and disabled states.

  class StButton {
    constructor(label, opts) {
      const options = opts || {};
      this.x = 0;
      this.y = 0;
      this.w = options.w || 64;
      this.h = options.h || 24;
      this.label = label;
      this.onClick = options.onClick || function () {};
      this.onRelease = options.onRelease || null;
      this.isActive = options.isActive || null;
      this.isDisabled = options.isDisabled || null;
      this.getLabel = options.getLabel || null;
      this.tooltip = options.tooltip || "";
      this.accent = options.accent || "line";
      this.pressed = false;
    }

    moveTo(x, y) {
      this.x = x;
      this.y = y;
    }

    setBounds(x, y, w, h) {
      this.x = x;
      this.y = y;
      this.w = w;
      this.h = h;
    }

    getLayoutBounds() {
      return { x: this.x, y: this.y, w: this.w, h: this.h };
    }

    contains(mx, my) {
      return inside(this, mx, my);
    }

    currentLabel() {
      return this.getLabel ? this.getLabel() : this.label;
    }

    draw() {
      const accent = UI[this.accent] || UI.line;
      const disabled = !!(this.isDisabled && this.isDisabled());
      const active = !!(this.isActive && this.isActive());
      const hovered = !disabled && this.contains(mouseX, mouseY);
      push();
      strokeWeight(1);
      stroke(rgba(accent, disabled ? 50 : active || hovered ? 230 : 120));
      if (this.pressed) fill(rgba(accent, 120));
      else if (active) fill(rgba(accent, 70));
      else fill(rgba(UI.field, hovered ? 250 : 215));
      rect(this.x, this.y, this.w, this.h, 5);
      noStroke();
      fill(rgba(UI.text, disabled ? 90 : 255));
      textAlign(CENTER, CENTER);
      textSize(10);
      text(fitText(this.currentLabel(), this.w - 6), this.x + this.w / 2, this.y + this.h / 2 + 1);
      pop();
    }

    drawTooltip() {
      if (!this.tooltip || !this.contains(mouseX, mouseY)) return;
      push();
      textSize(10);
      const w = textWidth(this.tooltip) + 12;
      const x = Math.min(mouseX + 12, width - w - 4);
      const y = Math.min(mouseY + 16, height - 24);
      stroke(rgba(UI.line, 160));
      fill(rgba(UI.surface, 245));
      rect(x, y, w, 20, 4);
      noStroke();
      fill(rgba(UI.text));
      textAlign(LEFT, CENTER);
      text(this.tooltip, x + 6, y + 10);
      pop();
    }

    handleMousePressed(mx, my) {
      if (!this.contains(mx, my)) return false;
      if (this.isDisabled && this.isDisabled()) return true;
      this.pressed = true;
      this.onClick();
      return true;
    }

    handleMouseReleased() {
      if (this.pressed && this.onRelease) this.onRelease();
      this.pressed = false;
    }
  }

  // Lays out buttons left to right and wraps to the next row. Returns the bottom edge.
  function flowButtons(buttons, x, y, maxW, gap) {
    let cx = x;
    let cy = y;
    let rowH = 0;
    for (const button of buttons) {
      if (cx > x && cx + button.w > x + maxW) {
        cx = x;
        cy += rowH + gap;
        rowH = 0;
      }
      button.moveTo(cx, cy);
      cx += button.w + gap;
      rowH = Math.max(rowH, button.h);
    }
    return cy + rowH;
  }

  // -------------------------------------------------------------------
  // Selectable list with fixed rows, columns, and wheel scrolling. A double click
  // activates a row.

  class StList {
    constructor(opts) {
      const options = opts || {};
      this.x = 0;
      this.y = 0;
      this.w = 1;
      this.h = 1;
      this.rowH = options.rowH || 18;
      this.columns = options.columns || [{ key: "text", label: "", width: 1 }];
      this.emptyText = options.emptyText || "Empty";
      this.rows = [];
      this.selectedKey = null;
      this.scroll = 0;
      this.onSelect = options.onSelect || null;
      this.onActivate = options.onActivate || null;
      this.mono = !!options.mono;
      this.lastPress = { key: null, time: 0 };
      this.getRowKey = options.getRowKey || function (row) { return row.key; };
    }

    setBounds(x, y, w, h) {
      this.x = x;
      this.y = y;
      this.w = w;
      this.h = h;
    }

    setRows(rows) {
      this.rows = rows || [];
      const keys = this.rows.map(this.getRowKey);
      if (this.selectedKey !== null && keys.indexOf(this.selectedKey) < 0) this.selectedKey = null;
      this.scroll = Math.max(0, Math.min(this.scroll, this.maxScroll()));
    }

    clearSelection() {
      this.selectedKey = null;
      this.scroll = 0;
    }

    getSelected() {
      const getKey = this.getRowKey;
      const key = this.selectedKey;
      return this.rows.find(function (row) { return getKey(row) === key; }) || null;
    }

    visibleRows() {
      return Math.max(1, Math.floor((this.h - this.rowH) / this.rowH));
    }

    maxScroll() {
      return Math.max(0, this.rows.length - this.visibleRows());
    }

    columnX() {
      const total = this.columns.reduce(function (sum, c) { return sum + c.width; }, 0);
      const out = [];
      let cx = this.x + 6;
      for (const column of this.columns) {
        const w = ((this.w - 12) * column.width) / total;
        out.push({ x: cx, w: w, column: column });
        cx += w;
      }
      return out;
    }

    scrollToEnd() {
      this.scroll = this.maxScroll();
    }

    draw() {
      push();
      if (this.mono) textFont("monospace");
      stroke(rgba(UI.line, 90));
      fill(rgba(UI.surface, 235));
      rect(this.x, this.y, this.w, this.h, 4);
      const cols = this.columnX();
      noStroke();
      textSize(10);
      fill(rgba(UI.muted));
      for (const c of cols) {
        if (!c.column.label) continue;
        const right = c.column.align === "right";
        textAlign(right ? RIGHT : LEFT, CENTER);
        text(fitText(c.column.label, c.w - 4), right ? c.x + c.w - 4 : c.x, this.y + this.rowH / 2);
      }
      stroke(rgba(UI.line, 60));
      line(this.x + 4, this.y + this.rowH, this.x + this.w - 4, this.y + this.rowH);
      noStroke();
      if (!this.rows.length) {
        fill(rgba(UI.muted));
        textAlign(CENTER, CENTER);
        text(this.emptyText, this.x + this.w / 2, this.y + this.rowH + (this.h - this.rowH) / 2);
        pop();
        return;
      }
      const count = this.visibleRows();
      for (let i = 0; i < count; i++) {
        const row = this.rows[this.scroll + i];
        if (!row) break;
        const ry = this.y + this.rowH * (i + 1);
        const selected = this.getRowKey(row) === this.selectedKey;
        const hovered = mouseX >= this.x && mouseX <= this.x + this.w && mouseY >= ry && mouseY < ry + this.rowH;
        if (selected || hovered) {
          fill(rgba(UI.line, selected ? 70 : 25));
          rect(this.x + 2, ry, this.w - 4, this.rowH);
        }
        for (const c of cols) {
          const value = row[c.column.key];
          fill(rgba(row.color ? UI[row.color] || UI.text : UI.text));
          textAlign(c.column.align === "right" ? RIGHT : LEFT, CENTER);
          const tx = c.column.align === "right" ? c.x + c.w - 4 : c.x;
          text(fitText(value === undefined ? "" : value, c.w - 4), tx, ry + this.rowH / 2);
        }
      }
      if (this.rows.length > count) {
        const trackH = this.h - this.rowH - 4;
        const thumbH = Math.max(12, (trackH * count) / this.rows.length);
        const thumbY = this.y + this.rowH + 2 + ((trackH - thumbH) * this.scroll) / this.maxScroll();
        fill(rgba(UI.line, 110));
        rect(this.x + this.w - 5, thumbY, 3, thumbH, 2);
      }
      pop();
    }

    handleMousePressed(mx, my) {
      if (!inside(this, mx, my)) return false;
      const index = Math.floor((my - this.y) / this.rowH) - 1;
      const row = index >= 0 ? this.rows[this.scroll + index] : null;
      if (row) {
        const key = this.getRowKey(row);
        const now = Date.now();
        const isDouble = this.lastPress.key === key && now - this.lastPress.time < 400;
        this.selectedKey = key;
        this.lastPress = { key: isDouble ? null : key, time: now };
        if (this.onSelect) this.onSelect(row);
        if (isDouble && this.onActivate) this.onActivate(row);
      }
      return true;
    }

    handleWheel(event) {
      if (!inside(this, mouseX, mouseY)) return true;
      const step = event && event.delta > 0 ? 1 : -1;
      this.scroll = Math.max(0, Math.min(this.maxScroll(), this.scroll + step));
      return false;
    }
  }

  // -------------------------------------------------------------------
  // Atari ST keyboard: the layout table of js/app/keyboard.js (the main block, the cursor
  // cluster and the keypad) and the same behavior: a tap on Shift, Control or Alternate
  // holds it for the next key, a quick second tap locks it, another tap lets it go. Caps
  // Lock is an ordinary key on the ST (TOS keeps its state). Each key sends its
  // KeyboardEvent.code.

  const MODIFIER_LOCK_MS = 350;
  const KEYBOARD_ROWS = 6;
  const ICON_TEXT = { "arrow-up": "↑", "arrow-down": "↓", "arrow-left": "←", "arrow-right": "→" };

  class StKeyboardWidget {
    constructor(machine) {
      this.machine = machine;
      this.layout = window.PCE_STKeyboard.buildLayout();
      this.columns = window.PCE_STKeyboard.COLUMNS;
      this.x = 0;
      this.y = 0;
      this.w = 1;
      this.h = 1;
      this.rects = [];
      this.modifiers = {};
      for (const k of this.layout) if (k.modifier) this.modifiers[k.code] = { state: "off", at: 0 };
      this.held = null;
    }

    fitToPanel(panel) {
      this.x = panel.x + 10;
      this.y = panel.y + 28;
      this.w = Math.max(200, panel.w - 20);
      this.h = Math.max(80, panel.h - 38);
      // Centered in the panel: the keys keep their proportions.
      const col = Math.min(this.w / this.columns, this.h / KEYBOARD_ROWS / 2);
      const usedW = col * this.columns;
      this.rects = Logic.keyRects(this.layout, this.columns, KEYBOARD_ROWS, this.x + (this.w - usedW) / 2, this.y, usedW, this.h);
      this.col = col;
    }

    getMinPanelSize() {
      return { w: 480, h: 150 };
    }

    isLit(rect) {
      const code = rect.key.code;
      if (!code) return false;
      if (this.modifiers[code]) return this.modifiers[code].state !== "off";
      if (this.held && this.held.key.code === code) return true;
      return this.machine.state.physicalKeys.has(code);
    }

    draw() {
      push();
      textAlign(CENTER, CENTER);
      const size = Math.max(7, Math.min(12, this.col * 0.55));
      for (const r of this.rects) {
        const k = r.key;
        const lit = this.isLit(r);
        const hovered = !k.disabled && inside(r, mouseX, mouseY);
        const dark = k.type === "dark";
        const locked = this.modifiers[k.code] && this.modifiers[k.code].state === "locked";
        const accent = locked ? UI.pink : UI.line;
        stroke(rgba(accent, k.disabled ? 40 : lit ? 255 : hovered ? 200 : 90));
        fill(lit ? rgba(accent, 120) : rgba(dark ? UI.surface : UI.field, k.disabled ? 120 : 235));
        rect(r.x, r.y, r.w, r.h, 4);
        noStroke();
        fill(rgba(UI.text, k.disabled ? 80 : 255));
        const cx = r.x + r.w / 2;
        if (k.icon) {
          fitTextSize(ICON_TEXT[k.icon] || "?", size * 1.2, r.w - 4);
          text(ICON_TEXT[k.icon] || "?", cx, r.y + r.h / 2);
        } else if (k.top) {
          fill(rgba(UI.muted));
          fitTextSize(k.top, size * 0.8, r.w - 4);
          text(k.top, cx, r.y + r.h * 0.3);
          fill(rgba(UI.text));
          fitTextSize(k.main, size, r.w - 4);
          text(k.main, cx, r.y + r.h * 0.68);
        } else if (k.main) {
          fitTextSize(k.main, dark ? size * 0.85 : size, r.w - 4);
          text(k.main, cx, r.y + r.h / 2);
        }
      }
      pop();
    }

    setModifier(code, next) {
      const m = this.modifiers[code];
      const wasDown = m.state !== "off";
      const isDown = next.state !== "off";
      m.state = next.state;
      m.at = next.at;
      if (isDown && !wasDown) this.machine.virtualKey(true, code);
      else if (!isDown && wasDown) this.machine.virtualKey(false, code);
    }

    // After an ordinary key is released, one-shot modifiers let go.
    releaseLatched() {
      for (const code of Object.keys(this.modifiers)) {
        if (this.modifiers[code].state === "latched") this.setModifier(code, { state: "off", at: 0 });
      }
    }

    handleMousePressed(mx, my) {
      const r = this.rects.find(function (candidate) { return inside(candidate, mx, my); });
      if (!r) return false;
      const k = r.key;
      if (k.disabled || !k.code) return true;
      if (this.modifiers[k.code]) {
        const m = this.modifiers[k.code];
        this.setModifier(k.code, Logic.tapModifier(m.state, m.at, performance.now(), MODIFIER_LOCK_MS));
        return true;
      }
      this.releaseHeld();
      this.held = r;
      this.machine.virtualKey(true, k.code);
      return true;
    }

    releaseHeld() {
      if (!this.held) return;
      const code = this.held.key.code;
      this.held = null;
      this.machine.virtualKey(false, code);
      this.releaseLatched();
    }

    handleMouseReleased() {
      this.releaseHeld();
    }

    // Lets go of the held key and every latched or locked modifier.
    releaseAll() {
      this.releaseHeld();
      for (const code of Object.keys(this.modifiers)) {
        if (this.modifiers[code].state !== "off") this.setModifier(code, { state: "off", at: 0 });
      }
    }
  }

  // -------------------------------------------------------------------
  // Joystick (port 1): a stick area and a FIRE button. Press and drag in the stick area to
  // push the stick (the direction comes from the offset to the center); let go to center
  // it. The state goes to machine.joystick({ up, down, left, right, fire }) when it changes.

  const STICK_DEAD_ZONE = 0.25;        // of the stick area's half size

  class StJoystickWidget {
    constructor(machine) {
      this.machine = machine;
      this.pad = { up: false, down: false, left: false, right: false, fire: false };
      this.stickActive = false;
      this.fireActive = false;
      this.stick = { x: 0, y: 0, w: 1, h: 1 };
      this.fire = { x: 0, y: 0, w: 1, h: 1 };
    }

    fitToPanel(panel) {
      const x = panel.x + 10;
      const y = panel.y + 28;
      const w = Math.max(160, panel.w - 20);
      const h = Math.max(110, panel.h - 38);
      const size = Math.min(h - 34, w - 20);
      this.stick = { x: x + (w - size) / 2, y: y, w: size, h: size };
      this.fire = { x: x, y: y + size + 6, w: w, h: 26 };
    }

    getMinPanelSize() {
      return { w: 180, h: 160 };
    }

    report(next) {
      const pad = this.pad;
      if (next.up === pad.up && next.down === pad.down && next.left === pad.left && next.right === pad.right && next.fire === pad.fire) return;
      this.pad = next;
      this.machine.joystick(next);
    }

    pushStick(mx, my) {
      const s = this.stick;
      const half = s.w / 2;
      const dir = Logic.joystickFromPoint(mx - (s.x + half), my - (s.y + half), half * STICK_DEAD_ZONE);
      this.report(Object.assign({}, dir, { fire: this.pad.fire }));
    }

    handleMousePressed(mx, my) {
      if (inside(this.stick, mx, my)) {
        this.stickActive = true;
        this.pushStick(mx, my);
        return true;
      }
      if (inside(this.fire, mx, my)) {
        this.fireActive = true;
        this.report(Object.assign({}, this.pad, { fire: true }));
        return true;
      }
      return false;
    }

    handleMouseDragged(mx, my) {
      if (!this.stickActive) return false;
      this.pushStick(mx, my);
      return true;
    }

    handleMouseReleased() {
      if (this.stickActive) {
        this.stickActive = false;
        this.report({ up: false, down: false, left: false, right: false, fire: this.pad.fire });
      }
      if (this.fireActive) {
        this.fireActive = false;
        this.report(Object.assign({}, this.pad, { fire: false }));
      }
    }

    reset() {
      this.stickActive = false;
      this.fireActive = false;
      this.report({ up: false, down: false, left: false, right: false, fire: false });
    }

    draw() {
      const s = this.stick;
      const pad = this.pad;
      const cx = s.x + s.w / 2;
      const cy = s.y + s.h / 2;
      const reach = s.w * 0.3;
      push();
      stroke(rgba(UI.line, 120));
      fill(rgba(UI.field, 235));
      rect(s.x, s.y, s.w, s.h, 8);
      // The four direction marks light up with the stick.
      noStroke();
      const marks = [["up", 0, -1], ["down", 0, 1], ["left", -1, 0], ["right", 1, 0]];
      for (const m of marks) {
        fill(rgba(pad[m[0]] ? UI.pink : UI.muted, pad[m[0]] ? 255 : 120));
        circle(cx + m[1] * s.w * 0.4, cy + m[2] * s.h * 0.4, Math.max(6, s.w * 0.07));
      }
      const hx = cx + ((pad.right ? 1 : 0) - (pad.left ? 1 : 0)) * reach;
      const hy = cy + ((pad.down ? 1 : 0) - (pad.up ? 1 : 0)) * reach;
      stroke(rgba(UI.line, 200));
      strokeWeight(Math.max(3, s.w * 0.05));
      line(cx, cy, hx, hy);
      noStroke();
      fill(rgba(this.stickActive ? UI.pink : UI.line, 230));
      circle(hx, hy, s.w * 0.28);
      const f = this.fire;
      stroke(rgba(pad.fire ? UI.pink : UI.line, pad.fire ? 255 : 140));
      strokeWeight(1);
      fill(pad.fire ? rgba(UI.pink, 120) : rgba(UI.surface, 235));
      rect(f.x, f.y, f.w, f.h, 6);
      noStroke();
      fill(rgba(UI.text));
      textAlign(CENTER, CENTER);
      textSize(11);
      text("FIRE", f.x + f.w / 2, f.y + f.h / 2);
      pop();
    }
  }

  // Text input that hides its value, for the remote sync password.
  class PasswordInput extends window.DeckTextInput {
    draw() {
      const value = this.value;
      this.value = "*".repeat(value.length);
      super.draw();
      this.value = value;
    }
  }

  window.PCE_STDeckWidgets = {
    rgba: rgba,
    fitText: fitText,
    inside: inside,
    flowButtons: flowButtons,
    StButton: StButton,
    StList: StList,
    StKeyboardWidget: StKeyboardWidget,
    StJoystickWidget: StJoystickWidget,
    PasswordInput: PasswordInput,
  };
})();
