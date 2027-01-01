// Neon Deck panels of the deck page (index.html).
//
// Each panel matches one part of the classic.html interface. Panels draw on the p5 canvas
// and call window.PCE_STDeckMachine for every machine action; they may read state, for
// example app().isRunning(). The emulator screen is the only DOM element of the deck; the
// SCREEN panel places it.
(function () {
  "use strict";

  const M = window.PCE_STDeckMachine;
  const W = window.PCE_STDeckWidgets;
  const Logic = window.PCE_STDeckLogic;
  const HD = window.PCE_STDeckHardDisks;
  const StButton = W.StButton;
  const rgba = W.rgba;
  const formatSize = Logic.formatSize;
  const textControls = [];
  const telemetryLog = new window.TelemetryLog(400);
  let screenPanel = null;
  let libraryPanel = null;
  let keyboardWidget = null;
  let joystickWidget = null;

  M.setLogSink(function (entry) {
    telemetryLog.emit(entry.source, entry.message, { level: entry.level });
  });

  function app() {
    return M.app();
  }

  function appFlag(getter) {
    const a = app();
    return !!(a && typeof a[getter] === "function" && a[getter]());
  }

  function deck() {
    return window.DeckAppMainLoop;
  }

  function isPanelVisible(key) {
    return !!deck().layoutManager && deck().isPanelVisible(key);
  }

  // A panel opened from a launcher comes to the top: presets put some panels in the same
  // place (the keyboard and the library, the DATA FEED and TELEMETRY), and the deck draws
  // and gives clicks in list order. The order is not saved; a reload starts from the
  // preset's order.
  function bringToFront(key) {
    const d = deck();
    const byKey = function (item) { return item.key; };
    d.layoutManager.panelLayout = Logic.moveToEnd(d.layoutManager.panelLayout, key, byKey);
    d.panelWidgets = Logic.moveToEnd(d.panelWidgets, key, byKey);
  }

  function togglePanel(key) {
    const show = !isPanelVisible(key);
    deck().setPanelVisibility(key, show);
    if (show) bringToFront(key);
  }

  function confirmThen(title, message, action) {
    window.NeonDeck.confirm({ title: title, message: message, confirmLabel: "OK" }).then(function (ok) {
      if (ok) action();
    });
  }

  // The URL options (crt, library...) go with the page.
  function openClassicView() {
    window.location.href = "classic.html" + window.location.search;
  }

  function button(label, opts) {
    return new StButton(label, opts);
  }

  function drawText(value, x, y, opts) {
    const options = opts || {};
    push();
    noStroke();
    fill(rgba(UI[options.color || "text"]));
    textSize(options.size || 10);
    textAlign(options.align || LEFT, options.valign || TOP);
    text(options.maxW ? W.fitText(value, options.maxW) : value, x, y);
    pop();
  }

  function drawLed(x, y, state, label) {
    const colors = { off: null, on: UI.line, read: UI.amber, write: UI.pink, error: [255, 70, 70] };
    const lit = colors[state] || null;
    push();
    stroke(rgba(UI.muted, 160));
    fill(lit ? rgba(lit, 240) : rgba(UI.surface, 255));
    circle(x, y, 9);
    pop();
    if (label) drawText(label, x + 9, y, { valign: CENTER, color: "muted" });
  }

  function hex32(value) {
    return "$" + (value >>> 0).toString(16).toUpperCase().padStart(8, "0");
  }

  // The LED of a floppy drive: lit while the drive reads or writes, on with a floppy, pink
  // when the ST changed it.
  function floppyLed(slot) {
    const activity = M.driveActivity(slot);
    if (activity) return activity;
    const info = M.floppyInfo(slot);
    return !info ? "off" : info.modified ? "write" : "on";
  }

  // -------------------------------------------------------------------
  // Base panel: owns child controls and routes every input event to them.

  class ControlPanel {
    constructor() {
      this.x = 0;
      this.y = 0;
      this.w = 1;
      this.h = 1;
      this.controls = [];
    }

    add(control) {
      this.controls.push(control);
      if (control instanceof window.DeckTextInput || control instanceof window.DeckTextArea) {
        textControls.push(control);
      }
      return control;
    }

    fitToPanel(panel) {
      this.panel = panel;
      this.x = panel.x + 10;
      this.y = panel.y + 28;
      this.w = Math.max(60, panel.w - 20);
      this.h = Math.max(40, panel.h - 38);
      this.layout();
    }

    layout() {}

    // Panels with several modes return only the controls of the active mode.
    activeControls() {
      return this.controls;
    }

    getMinPanelSize() {
      return { w: 220, h: 120 };
    }

    drawContent() {}

    // Neon Deck draws every panel frame first and every panel content after. Drawing the
    // own frame again here keeps overlapped panels opaque: each panel covers the panels
    // that come before it in the layout order.
    drawFrame() {
      const panel = this.panel;
      if (!panel) return;
      // The Neon Deck panel fill is slightly transparent: paint an opaque base.
      push();
      noStroke();
      fill(rgba(UI.bg));
      rect(panel.x, panel.y, panel.w, panel.h, 6);
      pop();
      deck().drawPanel(panel);
    }

    draw() {
      this.drawFrame();
      this.drawContent();
      const controls = this.activeControls();
      for (const control of controls) control.draw();
      for (const control of controls) {
        if (control instanceof StButton) control.drawTooltip();
      }
    }

    handleMousePressed(mx, my) {
      let consumed = false;
      for (const control of this.activeControls()) {
        const handler = control.handleMousePressed || control.handleMouse;
        if (handler && handler.call(control, mx, my)) consumed = true;
      }
      return consumed;
    }

    handleMouseDragged(mx, my) {
      for (const control of this.activeControls()) {
        if (control.handleMouseDragged && control.handleMouseDragged(mx, my)) return true;
      }
      return false;
    }

    handleMouseReleased() {
      for (const control of this.activeControls()) {
        if (control.handleMouseReleased) control.handleMouseReleased();
      }
    }

    handleWheel(event) {
      for (const control of this.activeControls()) {
        if (control.handleWheel && control.handleWheel(event) === false) return false;
      }
      return true;
    }

    handleKeyPressed(pressedKey, pressedKeyCode) {
      for (const control of this.activeControls()) {
        if (control.handleKeyPressed && control.handleKeyPressed(pressedKey, pressedKeyCode)) return true;
      }
      return false;
    }

    handleDomKeyDown(event) {
      for (const control of this.activeControls()) {
        if (control.handleDomKeyDown && control.handleDomKeyDown(event)) return true;
      }
      return false;
    }

    handlePasteText(value) {
      for (const control of this.activeControls()) {
        if (control.handlePasteText && control.handlePasteText(value)) return true;
      }
      return false;
    }
  }

  // -------------------------------------------------------------------
  // SCREEN: places the DOM emulator canvas over the panel body. The footer has the drive
  // and hard-disk LEDs and the machine status.

  // Function keys under the picture, as the function-key bar of classic.html: the key is
  // held while the mouse button is down, and the screen keeps the keyboard focus.
  const FUNCTION_KEYS = ["F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10"];
  const FKEY_W = 24;
  const FKEY_STEP = 26;
  const RESIZE_CORNER = 28;

  class ScreenPanel extends ControlPanel {
    constructor() {
      super();
      this.rect = null;
      this.functionKeys = FUNCTION_KEYS.map((code) => this.add(button(code, {
        w: FKEY_W,
        h: 13,
        accent: "amber",
        onClick: function () {
          M.virtualKey(true, code);
          M.focusScreen();
        },
        onRelease: function () { M.virtualKey(false, code); },
      })));
    }

    fitToPanel(panel) {
      this.panel = panel;
      // Leave the bottom-right corner free for the Neon Deck resize handle.
      this.rect = {
        x: Math.round(panel.x + 6),
        y: Math.round(panel.y + 24),
        w: Math.max(40, Math.round(panel.w - 12)),
        h: Math.max(30, Math.round(panel.h - 42)),
      };
      this.footerY = panel.y + panel.h - 9;
      this.footerX = panel.x + 10;
      // Right-aligned, clear of the resize handle in the corner. The picture ends 18 px
      // above the panel bottom.
      let kx = panel.x + panel.w - RESIZE_CORNER - FUNCTION_KEYS.length * FKEY_STEP;
      for (const key of this.functionKeys) {
        key.moveTo(kx, panel.y + panel.h - 16);
        kx += FKEY_STEP;
      }
    }

    getMinPanelSize() {
      return { w: 520, h: 240 };
    }

    // The black display area is the DOM host itself (see index.html). Neon Deck draws all
    // panel frames before all panel contents, so a fill here would cover the frame of a
    // panel placed above the screen.
    draw() {
      this.drawFrame();
      const x = this.footerX + 6;
      drawLed(x, this.footerY, floppyLed(0), "A:");
      drawLed(x + 34, this.footerY, floppyLed(1), "B:");
      drawLed(x + 68, this.footerY, HD.getActivity(0) || "off", "C:");
      drawLed(x + 102, this.footerY, HD.getActivity(1) || "off", "D:");
      drawLed(x + 136, this.footerY, M.isMouseCaptured() ? "on" : "off", "MOUSE");
      const status = M.statusText();
      const error = /^(ERROR|ROM|NO ROM)/.test(status);
      drawText(status, x + 196, this.footerY, { valign: CENTER, color: error ? "pink" : "muted", maxW: Math.max(40, this.functionKeys[0].x - x - 204) });
      for (const key of this.functionKeys) key.draw();
    }
  }

  // Keeps the DOM screen in step with the deck: hidden with its panel, hidden while a modal
  // popup must be visible above it, and cut where a panel that Neon Deck draws later (so
  // on top) overlaps it.
  const screenSync = {
    key: "screenSync",
    draw: function (context) {
      const visible = context.isPanelVisible("screen") && !context.popupManager.isOpen();
      if (!visible || !screenPanel || !screenPanel.rect) {
        M.layoutScreen(null);
        return;
      }
      const panels = context.getLayoutManager().getDrawablePanels();
      const index = panels.findIndex(function (panel) { return panel.key === "screen"; });
      const holes = panels.slice(index + 1).map(function (panel) {
        return { x: panel.x, y: panel.y, w: panel.w, h: panel.h };
      });
      M.layoutScreen(screenPanel.rect, holes);
    },
  };

  // A click anywhere blurs the canvas text fields that were not clicked, so only one deck
  // field takes typed keys.
  const focusGuard = {
    key: "focusGuard",
    handleMousePressed: function (mx, my) {
      for (const control of textControls) {
        if (!W.inside(control.getLayoutBounds(), mx, my)) control.focused = false;
      }
      return false;
    },
  };

  // When the KEYBOARD panel is hidden, its held key and modifiers let go (as the
  // classic.html keyboard does when it is hidden).
  const keyboardGuard = {
    key: "keyboardGuard",
    wasVisible: false,
    draw: function (context) {
      const visible = context.isPanelVisible("keyboard");
      if (this.wasVisible && !visible && keyboardWidget) keyboardWidget.releaseAll();
      this.wasVisible = visible;
    },
  };

  // Joystick mode follows the JOYSTICK panel (as the on-screen joystick of classic.html):
  // shown, the machine reads the stick instead of the numeric keypad; hidden, the stick
  // lets go.
  const joystickGuard = {
    key: "joystickGuard",
    wasVisible: null,
    draw: function (context) {
      const visible = context.isPanelVisible("joystick");
      if (visible === this.wasVisible || !app()) return;
      if (!visible && joystickWidget) joystickWidget.reset();
      M.setJoystickPanel(visible);
      this.wasVisible = visible;
    },
  };

  // -------------------------------------------------------------------
  // PANELS: layout preset and one button per optional panel.

  const LAUNCHERS = [
    ["KEYBOARD", "keyboard"], ["JOYSTICK", "joystick"], ["FLOPPY LIBRARY", "library"], ["HARD DISKS", "harddisks"],
    ["SNAPSHOTS", "snapshots"], ["REMOTE SYNC", "remote"], ["DATA FEED", "feed"], ["TELEMETRY", "telemetry"],
  ];

  class PanelsPanel extends ControlPanel {
    constructor() {
      super();
      this.presetSelect = this.add(new window.DeckSelect(0, 0, 100, 22, [
        { label: "EMULATION", value: "emulation" },
        { label: "WORK", value: "work" },
        { label: "STORAGE", value: "storage" },
      ], storedPreset(), { onChange: applyLayoutPreset }));
      this.launchers = LAUNCHERS.map((entry) => this.add(button(entry[0], {
        w: 100,
        h: 20,
        accent: "amber",
        tooltip: "Show or hide the " + entry[0] + " panel",
        isActive: function () { return isPanelVisible(entry[1]); },
        onClick: function () { togglePanel(entry[1]); },
      })));
    }

    getMinPanelSize() {
      return { w: 120, h: 290 };
    }

    layout() {
      const w = this.w;
      this.presetSelect.moveTo(this.x, this.y + 14);
      this.presetSelect.w = w;
      for (const b of this.launchers) b.w = w;
      W.flowButtons(this.launchers, this.x, this.y + 58, w, 5);
    }

    drawContent() {
      drawText("LAYOUT", this.x, this.y, { color: "muted" });
      drawText("SHOW / HIDE", this.x, this.y + 44, { color: "muted" });
    }
  }

  // -------------------------------------------------------------------
  // MACHINE: run, restart, toggles, the mouse, the keyboard joystick, fullscreen, the RAM
  // size and the monitor.

  class MachinePanel extends ControlPanel {
    constructor() {
      super();
      this.buttons = [
        this.add(button("RUN", {
          w: 70,
          getLabel: function () {
            const busy = M.state.runPauseBusy;
            if (busy) return busy === "start" ? "STARTING" : "PAUSING";
            return appFlag("isRunning") ? "PAUSE" : "RUN";
          },
          isActive: function () { return appFlag("isRunning"); },
          isDisabled: function () { return !app() || !app().isReady() || M.state.runPauseBusy === "pause"; },
          tooltip: "Start or pause the emulation",
          onClick: M.runPause,
        })),
        this.add(button("RESTART", {
          tooltip: "Restart the machine (power cycle). The floppies stay in their drives.",
          isDisabled: function () { return !app() || !app().hasRom() || !!M.state.runPauseBusy; },
          onClick: M.powerCycle,
        })),
        this.add(button("AUDIO", {
          tooltip: "Emulator audio on or off",
          isActive: function () { return appFlag("getAudioEnabled"); },
          onClick: function () { M.setAudioEnabled(!appFlag("getAudioEnabled")); },
        })),
        this.add(button("CRT", {
          tooltip: "CRT filter on or off",
          isActive: function () { return M.state.crtEnabled; },
          onClick: function () { M.setCrtEnabled(!M.state.crtEnabled); },
        })),
        this.add(button("TURBO", {
          tooltip: "Run as fast as possible (audio is muted)",
          isActive: function () { return appFlag("getTurbo"); },
          onClick: function () { M.setTurbo(!appFlag("getTurbo")); },
        })),
        this.add(button("MOUSE", {
          tooltip: "Capture the mouse for the ST (Esc releases it). A click on the screen does the same.",
          isActive: M.isMouseCaptured,
          isDisabled: function () { return !appFlag("isRunning"); },
          onClick: M.toggleMouseCapture,
        })),
        this.add(button("KEY JOY", {
          w: 60,
          tooltip: "Use the arrow keys and Left Ctrl as the joystick (port 1)",
          isActive: function () { return M.state.keyJoystick; },
          onClick: function () { M.setKeyJoystick(!M.state.keyJoystick); },
        })),
        this.add(button("FULLSCREEN", {
          w: 80,
          tooltip: "ST display fullscreen (F11 on the display)",
          onClick: M.toggleScreenFullscreen,
        })),
        // The classic view is the other page (classic.html). It shares the library,
        // the preferences and the snapshots, but the machine starts again there.
        this.add(button("CLASSIC", {
          tooltip: "Open the classic view (the machine restarts there)",
          onClick: function () {
            confirmThen("CLASSIC VIEW", "Open the classic view? The machine restarts there.", openClassicView);
          },
        })),
      ];
      this.ramSelect = this.add(new window.DeckSelect(0, 0, 80, 22, M.RAM_OPTIONS, M.state.ramKB, {
        onChange: M.setRamKB,
      }));
      this.monitorSelect = this.add(new window.DeckSelect(0, 0, 80, 22, [
        { label: "MONO", value: "mono" },
        { label: "COLOR", value: "color" },
      ], M.state.mono ? "mono" : "color", {
        onChange: function (value) { M.setMonitor(value === "mono"); },
      }));
    }

    getMinPanelSize() {
      return { w: 260, h: 190 };
    }

    layout() {
      const bottom = W.flowButtons(this.buttons, this.x, this.y, this.w, 6);
      this.selectY = bottom + 10;
      this.ramSelect.moveTo(this.x + 54, this.selectY);
      this.monitorSelect.moveTo(this.x + 194, this.selectY);
      this.monitorSelect.w = Math.max(60, Math.min(90, this.w - 194));
      this.hintY = this.selectY + 28;
      this.ledY = this.hintY + 22;
    }

    drawContent() {
      // Follow changes made elsewhere (a snapshot restore, the stored preference).
      if (!this.ramSelect.isOpen && this.ramSelect.value !== M.state.ramKB) this.ramSelect.value = M.state.ramKB;
      const monitor = M.state.mono ? "mono" : "color";
      if (!this.monitorSelect.isOpen && this.monitorSelect.value !== monitor) this.monitorSelect.value = monitor;
      drawText("MEMORY", this.x, this.selectY + 11, { valign: CENTER, color: "muted" });
      drawText("MONITOR", this.x + 140, this.selectY + 11, { valign: CENTER, color: "muted" });
      drawText("Memory and monitor restart the machine", this.x, this.hintY, { color: "muted", maxW: this.w });
      const a = app();
      drawLed(this.x + 5, this.ledY, a && a.isRunning() ? "on" : "off", "RUN");
      drawLed(this.x + 60, this.ledY, a && a.hasRom() ? "on" : "error", "ROM");
      drawLed(this.x + 110, this.ledY, appFlag("getTurbo") ? "read" : "off", "TURBO");
      drawLed(this.x + 170, this.ledY, M.isMouseCaptured() ? "on" : "off", "MOUSE");
    }
  }

  // -------------------------------------------------------------------
  // MEDIA: the ROM and the two floppy drives.

  class MediaPanel extends ControlPanel {
    constructor() {
      super();
      this.romSelect = this.add(new window.DeckSelect(0, 0, 150, 22, [{ label: M.DEFAULT_ROM_NAME + " (built in)", value: "" }], "", {
        maxVisible: 8,
        onChange: function (value) { M.chooseRom(value); },
      }));
      this.romKey = "";
      this.romTools = [
        this.add(button("LOAD ROM", { w: 70, accent: "pink", tooltip: "Load a TOS or EmuTOS ROM image (192K); it stays in this browser", onClick: M.pickRom })),
        this.add(button("REMOVE", {
          w: 60,
          tooltip: "Remove the selected ROM from this browser and go back to " + M.DEFAULT_ROM_NAME,
          isDisabled: function () { return !M.state.romChoice; },
          onClick: function () {
            confirmThen("REMOVE ROM", "Remove the ROM " + M.state.romChoice + " from this browser? The machine restarts with " + M.DEFAULT_ROM_NAME + ".", M.removeRom);
          },
        })),
      ];
      this.driveRows = [];
      for (let slot = 0; slot < M.DRIVE_COUNT; slot++) {
        this.driveRows.push({
          insert: this.add(button("INSERT", {
            w: 50,
            h: 20,
            tooltip: "Insert a floppy image (.st, .msa, .stx) or a program (.prg) in this drive",
            isDisabled: function () { return !app(); },
            onClick: function () { M.openFloppy(slot); },
          })),
          eject: this.add(button("EJECT", {
            w: 44,
            h: 20,
            tooltip: "Take the floppy out of this drive (it stays in the library)",
            isDisabled: function () { return !M.floppyInfo(slot); },
            onClick: function () { M.ejectFloppy(slot); },
          })),
          save: this.add(button("SAVE", {
            w: 40,
            h: 20,
            tooltip: "Download the floppy with the changes the ST made, as a .st file",
            isDisabled: function () { return !M.canSaveFloppy(slot); },
            onClick: function () { M.saveFloppy(slot); },
          })),
        });
      }
    }

    getMinPanelSize() {
      return { w: 260, h: 250 };
    }

    layout() {
      this.romSelect.moveTo(this.x + 34, this.y);
      this.romSelect.w = this.w - 34;
      const bottom = W.flowButtons(this.romTools, this.x + 34, this.y + 28, this.w - 34, 6);
      this.rowsY = bottom + 24;
      this.driveRows.forEach((row, slot) => {
        const ry = this.rowsY + slot * 30;
        row.save.moveTo(this.x + this.w - 40, ry);
        row.eject.moveTo(this.x + this.w - 88, ry);
        row.insert.moveTo(this.x + this.w - 142, ry);
      });
      this.hintY = this.rowsY + M.DRIVE_COUNT * 30 + 6;
    }

    syncRomSelect() {
      const names = M.state.romNames;
      const key = names.join("\n");
      if (key !== this.romKey) {
        this.romKey = key;
        const options = [{ label: M.DEFAULT_ROM_NAME + " (built in)", value: "" }].concat(names.map(function (n) { return { label: n, value: n }; }));
        this.romSelect.options = this.romSelect.normalizeOptions(options);
      }
      if (!this.romSelect.isOpen && this.romSelect.value !== M.state.romChoice) this.romSelect.value = M.state.romChoice;
    }

    drawContent() {
      this.syncRomSelect();
      drawText("ROM", this.x, this.y + 11, { valign: CENTER, color: "muted" });
      drawText("FLOPPY DRIVES", this.x, this.rowsY - 16, { color: "muted" });
      for (let slot = 0; slot < M.DRIVE_COUNT; slot++) {
        const cy = this.rowsY + slot * 30 + 10;
        drawLed(this.x + 5, cy, floppyLed(slot), M.driveName(slot));
        const info = M.floppyInfo(slot);
        const name = info ? info.name + (info.readOnly ? " (read-only)" : info.modified ? " *" : "") : "(empty)";
        drawText(name, this.x + 34, cy, { valign: CENTER, color: info ? "text" : "muted", maxW: this.w - 34 - 146 });
      }
      drawText("* = changed by the ST; the changes go to the library.", this.x, this.hintY, { color: "muted", maxW: this.w });
      drawText("Drop a floppy or a 192K ROM on the screen.", this.x, this.hintY + 14, { color: "muted", maxW: this.w });
    }
  }

  // -------------------------------------------------------------------
  // FLOPPY LIBRARY: the floppies and programs stored in the browser, their folders, the
  // trash, and a read-only view of the FAT12 file system of a floppy.

  class LibraryPanel extends ControlPanel {
    constructor() {
      super();
      this.mode = "files";
      this.folderId = "root";
      this.cutFile = null;
      this.contents = null;
      this.preview = null;
      this.buildFilesMode();
      this.buildTrashMode();
      this.buildContentsMode();
    }

    // FILES mode: the current folder, its subfolders, and its floppies.
    buildFilesMode() {
      this.list = this.add(new W.StList({
        columns: [
          { key: "name", label: "NAME", width: 5 },
          { key: "type", label: "TYPE", width: 1.2 },
          { key: "size", label: "SIZE", width: 1.6, align: "right" },
          { key: "drive", label: "DRIVE", width: 1.2 },
        ],
        emptyText: "This folder is empty. Use ADD, or drop floppy images or programs here.",
        getRowKey: function (row) { return row.kind + ":" + row.id; },
        onActivate: (row) => this.activate(row),
      }));
      this.slotSelect = this.add(new window.DeckSelect(0, 0, 54, 22, [
        { label: "A:", value: 0 },
        { label: "B:", value: 1 },
      ], 0, {}));
      this.nameInput = this.add(new window.DeckTextInput(0, 0, 110, 22, "", { placeholder: "NAME", maxLength: 40 }));
      const file = () => this.selectedOf("file");
      const folder = () => this.selectedOf("folder");
      const name = () => String(this.nameInput.getValue() || "").trim();
      const noFile = function () { return !file(); };
      this.fileTools = [
        this.slotSelect,
        this.add(button("INSERT", {
          w: 50,
          tooltip: "Insert the floppy in the chosen drive (double click does the same)",
          isDisabled: () => !file() || file().mountedSlot >= 0,
          onClick: () => M.mountLibraryFile(file(), this.slotSelect.getValue() | 0),
        })),
        this.add(button("TAKE OUT", {
          w: 62,
          tooltip: "Take the floppy out of its drive",
          isDisabled: function () { return !file() || file().mountedSlot < 0; },
          onClick: function () { M.unmountLibraryFile(file()); },
        })),
        this.add(button("ADD", { w: 40, tooltip: "Add floppy images (.st, .msa, .stx) or programs (.prg) to this folder", onClick: () => M.addLibraryFiles(this.folderId) })),
        this.add(button("NEW FLOPPY", {
          w: 76,
          tooltip: "Create a blank, formatted floppy here (the NAME field, or a free name)",
          onClick: () => {
            M.createBlankFloppy(name(), this.folderId);
            this.nameInput.setValue("");
          },
        })),
        this.add(button("SAVE", { w: 40, isDisabled: noFile, tooltip: "Download the floppy image", onClick: function () { M.downloadLibraryFile(file()); } })),
        this.add(button("CONTENTS", {
          w: 66,
          tooltip: "Show the files on the floppy (FAT12, read only; not for Pasti .stx images)",
          isDisabled: noFile,
          onClick: () => this.openContents(file()),
        })),
        this.add(button("DELETE", {
          w: 52,
          accent: "pink",
          isDisabled: function () { return !file() && !folder(); },
          onClick: function () {
            const info = file();
            if (info) {
              confirmThen("DELETE", "Move " + info.name + " to the library trash?", function () { M.deleteLibraryFile(info); });
              return;
            }
            const dir = folder();
            confirmThen("DELETE", "Delete the empty folder " + dir.name + "?", function () { M.deleteLibraryFolder(dir); });
          },
        })),
        this.nameInput,
        this.add(button("NEW DIR", {
          w: 58,
          isDisabled: function () { return !name(); },
          onClick: () => {
            M.createLibraryFolder(name(), this.folderId);
            this.nameInput.setValue("");
          },
        })),
        // RENAME gives the selected disk or folder (one row is selected) the NAME field.
        this.add(button("RENAME", {
          w: 54,
          tooltip: "Rename the selected disk or folder to the NAME field",
          isDisabled: function () { return !name() || !(file() || (folder() && true)); },
          onClick: () => {
            if (file()) M.renameLibraryFile(file(), name());
            else M.renameLibraryFolder(folder(), name());
            this.nameInput.setValue("");
          },
        })),
        this.add(button("CUT", {
          w: 36,
          tooltip: "Mark the floppy to move it with PASTE",
          isDisabled: noFile,
          onClick: () => { this.cutFile = file(); },
        })),
        this.add(button("PASTE", {
          w: 46,
          tooltip: "Move the marked floppy into this folder",
          isDisabled: () => !this.cutFile || this.cutFile.folderId === this.folderId,
          onClick: () => {
            M.moveLibraryFile(this.cutFile, this.folderId);
            this.cutFile = null;
          },
        })),
        this.add(button("TRASH", { w: 46, onClick: () => this.setMode("trash") })),
        this.add(button("EXPORT", { w: 52, tooltip: "Download the whole library as .pcest", onClick: function () { M.exportLibrary(false); } })),
        this.add(button("WORKSPACE", { w: 72, tooltip: "Download only the floppies in the drives as .pcest", onClick: function () { M.exportLibrary(true); } })),
        this.add(button("IMPORT", { w: 52, tooltip: "Import a .pcest library package", onClick: M.importLibrary })),
      ];
      this.fileControls = this.fileTools.concat([this.list]);
    }

    // TRASH mode: deleted floppies, newest first.
    buildTrashMode() {
      this.trashList = this.add(new W.StList({
        columns: [
          { key: "name", label: "NAME", width: 5 },
          { key: "size", label: "SIZE", width: 1.6, align: "right" },
          { key: "deleted", label: "DELETED", width: 3 },
        ],
        emptyText: "The trash is empty.",
        getRowKey: function (row) { return row.entry.id; },
      }));
      const entry = () => {
        const row = this.trashList.getSelected();
        return row ? row.entry : null;
      };
      const none = function () { return !entry(); };
      this.trashTools = [
        this.add(button("BACK", { w: 44, onClick: () => this.setMode("files") })),
        this.add(button("RESTORE", { w: 60, isDisabled: none, onClick: function () { M.restoreLibraryTrash(entry()); } })),
        this.add(button("PURGE", {
          w: 48,
          accent: "pink",
          isDisabled: none,
          onClick: function () {
            const item = entry();
            confirmThen("PURGE", "Delete " + item.name + " forever?", function () { M.purgeLibraryTrash(item); });
          },
        })),
      ];
      this.trashControls = this.trashTools.concat([this.trashList]);
    }

    // CONTENTS mode: the files of the floppy's FAT12 file system (js/core/st_image.js).
    buildContentsMode() {
      this.contentsList = this.add(new W.StList({
        columns: [
          { key: "name", label: "NAME", width: 4 },
          { key: "size", label: "SIZE", width: 1.6, align: "right" },
          { key: "type", label: "TYPE", width: 1.4 },
        ],
        emptyText: "This folder is empty.",
        getRowKey: function (row) { return row.key; },
        onActivate: (row) => this.openEntry(row.entry),
      }));
      this.previewList = this.add(new W.StList({
        columns: [{ key: "text", label: "", width: 1 }],
        rowH: 13,
        mono: true,
        emptyText: "Select a file and use VIEW.",
        getRowKey: function (row) { return row.index; },
      }));
      const entry = () => {
        const row = this.contentsList.getSelected();
        return row ? row.entry : null;
      };
      const noFile = function () { const e = entry(); return !e || e.isDir; };
      this.contentsTools = [
        this.add(button("BACK", { w: 44, onClick: () => this.setMode("files") })),
        this.add(button("UP", {
          w: 36,
          isDisabled: () => !this.contents || this.contents.stack.length <= 1,
          onClick: () => {
            this.contents.stack.pop();
            this.contentsList.clearSelection();
          },
        })),
        this.add(button("OPEN", { w: 44, isDisabled: function () { return !entry(); }, tooltip: "Open the folder or view the file", onClick: () => this.openEntry(entry()) })),
        this.add(button("SAVE", { w: 44, isDisabled: noFile, tooltip: "Download the file", onClick: () => this.extract(entry()) })),
      ];
      this.contentsControls = this.contentsTools.concat([this.contentsList, this.previewList]);
    }

    activeControls() {
      if (this.mode === "trash") return this.trashControls;
      if (this.mode === "contents") return this.contentsControls;
      return this.fileControls;
    }

    setMode(mode) {
      this.mode = mode;
      if (mode !== "contents") {
        this.contents = null;
        this.preview = null;
      }
      this.layout();
    }

    selectedOf(kind) {
      const row = this.list.getSelected();
      return row && row.kind === kind ? row.item : null;
    }

    activate(row) {
      if (row.kind === "file") {
        M.mountLibraryFile(row.item, this.slotSelect.getValue() | 0);
        return;
      }
      this.folderId = row.kind === "up" ? row.id : row.item.id;
      this.list.clearSelection();
    }

    openContents(info) {
      if (info.format === "stx") {
        M.log("LIBRARY", "A Pasti .stx image is not a plain FAT12 floppy: its files cannot be listed", "error");
        return;
      }
      M.readLibraryBytes(info).then((bytes) => {
        const volume = window.PCE_STImage.openVolume(bytes);
        this.contents = { info: info, bytes: bytes, volume: volume, stack: [{ name: "", cluster: 0 }] };
        this.preview = null;
        this.contentsList.clearSelection();
        this.setMode("contents");
        // An image without a volume shows its first bytes.
        if (!volume) this.setPreview(hexLines(bytes.subarray(0, 2048)));
      }).catch(function (err) {
        M.log("LIBRARY", "Cannot read " + info.name + ": " + (err && err.message ? err.message : err), "error");
      });
    }

    readFile(entry) {
      try {
        return this.contents.volume.read(entry);
      } catch (err) {
        M.log("LIBRARY", "Cannot read " + entry.name + ": " + (err && err.message ? err.message : err), "error");
        return null;
      }
    }

    openEntry(entry) {
      if (!entry || !this.contents) return;
      if (entry.isDir) {
        this.contents.stack.push({ name: entry.name, cluster: entry.cluster });
        this.contentsList.clearSelection();
        return;
      }
      const bytes = this.readFile(entry);
      if (!bytes) return;
      const lines = looksLikeText(bytes) ? textLines(bytes) : hexLines(bytes);
      this.setPreview(lines);
    }

    extract(entry) {
      const bytes = entry ? this.readFile(entry) : null;
      if (!bytes) return;
      M.downloadBytes(bytes, entry.name);
      M.log("LIBRARY", "Downloaded " + entry.name);
    }

    setPreview(lines) {
      this.preview = lines;
      this.previewList.clearSelection();
      this.previewList.setRows(lines.map(function (line, index) { return { index: index, text: line }; }));
      this.layout();
    }

    getMinPanelSize() {
      return { w: 320, h: 200 };
    }

    layout() {
      const tools = this.mode === "trash" ? this.trashTools : this.mode === "contents" ? this.contentsTools : this.fileTools;
      const bottom = W.flowButtons(tools, this.x, this.y, this.w, 6);
      // One text line under the buttons: the folder path or the volume summary.
      this.infoY = bottom + 6;
      const listY = bottom + 22;
      const listH = Math.max(40, this.y + this.h - listY);
      this.list.setBounds(this.x, listY, this.w, listH);
      this.trashList.setBounds(this.x, listY, this.w, listH);
      const split = this.preview ? Math.round(listH * 0.45) : listH;
      this.contentsList.setBounds(this.x, listY, this.w, split);
      this.previewList.setBounds(this.x, listY + split + 6, this.w, Math.max(0, listH - split - 6));
    }

    drawContent() {
      if (this.mode === "trash") return this.drawTrash();
      if (this.mode === "contents") return this.drawContents();
      return this.drawFiles();
    }

    drawFiles() {
      if (!M.getLibrary()) {
        drawText("The library is starting...", this.x, this.infoY, { color: "muted" });
        return;
      }
      // The folder may be gone after a delete, an import or a sync.
      if (!M.getLibraryFolder(this.folderId)) this.folderId = "root";
      const folderId = this.folderId;
      const path = M.getLibraryFolderPath(folderId);
      const rows = [];
      if (path.length > 1) rows.push({ kind: "up", id: path[path.length - 2].id, name: "..", type: "DIR" });
      for (const folder of M.listLibraryFolders(folderId)) {
        rows.push({ kind: "folder", id: folder.id, item: folder, name: "[" + folder.name + "]", type: "DIR", color: "line" });
      }
      for (const info of M.listLibraryFiles(folderId)) {
        rows.push({
          kind: "file",
          id: info.id,
          item: info,
          name: info.name + (info.dirty ? " *" : ""),
          type: String(info.format || "").toUpperCase(),
          size: formatSize(info.size),
          drive: info.mountedSlot >= 0 ? M.driveName(info.mountedSlot) : "",
          color: info.mountedSlot >= 0 ? "amber" : null,
        });
      }
      this.list.setRows(rows);
      const where = path.map(function (p) { return p.name; }).join(" / ");
      drawText(where + (this.cutFile ? "   CUT: " + this.cutFile.name : ""), this.x, this.infoY, { color: "muted", maxW: this.w });
    }

    drawTrash() {
      this.trashList.setRows(M.listLibraryTrash().map(function (entry) {
        return {
          entry: entry,
          name: entry.name,
          size: entry.size ? formatSize(entry.size) : "",
          deleted: entry.deletedAt ? new Date(entry.deletedAt).toLocaleString() : "",
        };
      }));
      drawText("TRASH: deleted floppies stay here until PURGE", this.x, this.infoY, { color: "muted" });
    }

    drawContents() {
      const c = this.contents;
      if (!c) {
        this.setMode("files");
        return;
      }
      if (!c.volume) {
        drawText(c.info.name + ": no FAT12 file system (an unformatted floppy, or a copy-protected one)", this.x, this.infoY, { color: "pink", maxW: this.w });
        this.contentsList.setRows([]);
        return;
      }
      const folders = c.stack.slice(1).map(function (item) { return item.name; });
      drawText(c.info.name + (folders.length ? " / " + folders.join(" / ") : "") + "  |  FAT12" +
        (c.volume.label ? " " + c.volume.label : "") + "  |  read only", this.x, this.infoY, { color: "muted", maxW: this.w });
      const entries = c.volume.list(c.stack[c.stack.length - 1].cluster).slice();
      entries.sort(function (a, b) { return (b.isDir - a.isDir) || a.name.localeCompare(b.name); });
      this.contentsList.setRows(entries.map(function (entry) {
        return {
          key: (entry.isDir ? "d" : "f") + entry.cluster + ":" + entry.name,
          entry: entry,
          name: entry.isDir ? "[" + entry.name + "]" : entry.name,
          size: entry.isDir ? "" : formatSize(entry.size),
          type: entry.isDir ? "FOLDER" : /\.(prg|app|tos|ttp|acc)$/i.test(entry.name) ? "PROGRAM" : "FILE",
          color: entry.isDir ? "line" : null,
        };
      }));
    }
  }

  // Files that are mostly printable show as text.
  function looksLikeText(bytes) {
    const count = Math.min(bytes.length, 4096);
    if (!count) return false;
    let printable = 0;
    for (let i = 0; i < count; i++) {
      const c = bytes[i];
      if (c === 0x09 || c === 0x0a || c === 0x0d || c >= 0x20) printable++;
    }
    return printable / count >= 0.9;
  }

  // The lines of a text file (the first 64 KB; CR LF, CR or LF end a line).
  function textLines(bytes) {
    let text = "";
    const length = Math.min(bytes.length, 65536);
    for (let i = 0; i < length; i++) text += String.fromCharCode(bytes[i]);
    return text.replace(/\r\n?/g, "\n").split("\n");
  }

  function hexLines(bytes) {
    const lines = [];
    const length = Math.min(bytes.length, 4096);
    for (let offset = 0; offset < length; offset += 8) {
      const hex = [];
      let ascii = "";
      for (let i = offset; i < Math.min(offset + 8, length); i++) {
        hex.push(bytes[i].toString(16).padStart(2, "0").toUpperCase());
        ascii += bytes[i] >= 0x20 && bytes[i] <= 0x7e ? String.fromCharCode(bytes[i]) : ".";
      }
      lines.push(offset.toString(16).padStart(4, "0").toUpperCase() + "  " + hex.join(" ").padEnd(24) + "  " + ascii);
    }
    if (bytes.length > length) lines.push("... " + (bytes.length - length) + " more bytes");
    return lines;
  }

  // -------------------------------------------------------------------
  // HARD DISKS: the ACSI units (C: and D:) and the hard-disk library.

  class HardDiskPanel extends ControlPanel {
    constructor() {
      super();
      this.nameInput = this.add(new window.DeckTextInput(0, 0, 110, 22, "Hard disk.img", { placeholder: "NAME", maxLength: 64 }));
      this.sizeSelect = this.add(new window.DeckSelect(0, 0, 70, 22, HD.SIZES_MB.map(function (mb) {
        return { label: mb + " MB", value: mb };
      }), HD.SIZES_MB[HD.SIZES_MB.length - 1], {}));
      const busy = function () { return !!HD.getView().busy; };
      this.createTools = [
        this.nameInput,
        this.sizeSelect,
        this.add(button("CREATE", {
          w: 54,
          tooltip: "Create an empty, formatted hard disk (FAT16)",
          isDisabled: busy,
          onClick: () => HD.create(this.nameInput.getValue(), this.sizeSelect.getValue()),
        })),
        this.add(button("UPLOAD", { w: 56, isDisabled: busy, tooltip: "Add a hard-disk image (raw, 512-byte sectors, up to 32 MB)", onClick: HD.upload })),
      ];
      this.unmountButtons = [0, 1].map((unit) => this.add(button("UNMOUNT", {
        w: 64,
        h: 20,
        // C: stays while D: has a disk: TOS would show the disk in D: as C:.
        isDisabled: function () { const v = HD.getView(); return !!v.busy || !v.units[unit].remembered || (unit === 0 && v.units[1].remembered); },
        onClick: function () { HD.unmount(unit); },
      })));
      this.list = this.add(new W.StList({
        columns: [
          { key: "name", label: "NAME", width: 4 },
          { key: "size", label: "SIZE", width: 1.4, align: "right" },
          { key: "unit", label: "UNIT", width: 1.3 },
        ],
        emptyText: "No hard disks yet. Create a blank one, upload an image, or drop one here.",
        getRowKey: function (row) { return row.id; },
      }));
      const selected = () => this.list.getSelected();
      const free = function () { const s = selected(); return !s || s.disk.unit >= 0 || busy(); };
      this.diskTools = [
        this.add(button("C:", { w: 36, tooltip: "Mount the selected disk in C:", isDisabled: free, onClick: function () { HD.mount(0, selected().id); } })),
        this.add(button("D:", {
          w: 36,
          tooltip: "Mount the selected disk in D: (C: needs a disk first)",
          isDisabled: function () { return free() || !HD.getView().units[0].remembered; },
          onClick: function () { HD.mount(1, selected().id); },
        })),
        this.add(button("DOWNLOAD", {
          w: 70,
          isDisabled: function () { return !selected() || busy(); },
          onClick: function () { HD.download(selected().id); },
        })),
        this.add(button("DELETE", {
          w: 52,
          accent: "pink",
          tooltip: "Delete the selected disk (unmount it first)",
          isDisabled: free,
          onClick: function () {
            const row = selected();
            confirmThen("DELETE", "Delete the hard disk " + row.disk.name + " forever?", function () { HD.remove(row.id); });
          },
        })),
      ];
    }

    getMinPanelSize() {
      return { w: 280, h: 220 };
    }

    layout() {
      const bottom = W.flowButtons(this.createTools, this.x, this.y, this.w, 6);
      this.unitsY = bottom + 10;
      this.unmountButtons.forEach((b, unit) => b.moveTo(this.x + this.w - 64, this.unitsY + unit * 26));
      const toolsY = this.unitsY + 58;
      const toolsBottom = W.flowButtons(this.diskTools, this.x, toolsY, this.w, 6);
      this.statusY = this.y + this.h - 12;
      this.list.setBounds(this.x, toolsBottom + 8, this.w, Math.max(40, this.statusY - toolsBottom - 14));
    }

    drawContent() {
      const view = HD.getView();
      view.units.forEach((u, unit) => {
        const cy = this.unitsY + unit * 26 + 10;
        drawLed(this.x + 5, cy, HD.getActivity(unit) || (u.name ? "on" : "off"), u.letter + ":");
        const parts = [];
        if (u.name) parts.push(u.name + "  " + formatSize(u.size) + (u.modified ? ", unsaved changes" : ""));
        if (u.pending) parts.push(u.pending.indexOf("mount ") === 0 ? u.pending.slice(6) + " after a restart" : "removed after a restart");
        drawText(parts.length ? parts.join("; ") : "Empty", this.x + 44, cy, { valign: CENTER, color: u.name ? "text" : "muted", maxW: this.w - 44 - 70 });
      });
      this.list.setRows(view.disks.map(function (d) {
        return {
          id: d.id,
          disk: d,
          name: d.name,
          size: formatSize(d.size),
          unit: d.unit >= 0 ? HD.UNIT_LETTERS[d.unit] + ":" : "",
          color: d.unit >= 0 ? "amber" : null,
        };
      }));
      drawText(view.busy ? view.busy + "..." : view.status || "TOS looks for hard disks when it boots.", this.x, this.statusY, {
        color: "muted",
        maxW: this.w,
      });
    }
  }

  // -------------------------------------------------------------------
  // SNAPSHOTS: the quick slot shared with classic.html, export and import.

  // The panel is narrow (112 px of content in the left column) and short (122 px at its
  // minimum height): the buttons are in a 2 x 2 grid and the text is in short lines.
  const SNAPSHOT_BUTTON_H = 22;
  const SNAPSHOT_GAP = 5;
  const SNAPSHOT_LINE_H = 13;

  class SnapshotPanel extends ControlPanel {
    constructor() {
      super();
      this.LINE_H = SNAPSHOT_LINE_H;
      const busy = function () { return !!M.state.snapshotBusy || !app() || !app().isReady(); };
      this.tools = [
        this.add(button("SAVE", { h: SNAPSHOT_BUTTON_H, isDisabled: busy, tooltip: "Save the whole machine in the browser's quick slot (not while a hard disk is mounted)", onClick: M.quickSave })),
        this.add(button("LOAD", {
          h: SNAPSHOT_BUTTON_H,
          isDisabled: function () { return busy() || !M.state.quickSnapshot; },
          tooltip: "Restore the machine from the quick slot",
          onClick: M.quickLoad,
        })),
        this.add(button("EXPORT", { h: SNAPSHOT_BUTTON_H, isDisabled: busy, tooltip: "Download a snapshot file", onClick: M.exportSnapshot })),
        this.add(button("IMPORT", { h: SNAPSHOT_BUTTON_H, isDisabled: busy, tooltip: "Restore the machine from a snapshot file (not while a hard disk is mounted)", onClick: M.importSnapshot })),
      ];
    }

    getMinPanelSize() {
      return { w: 120, h: 160 };
    }

    layout() {
      const bw = Math.floor((this.w - SNAPSHOT_GAP) / 2);
      this.tools.forEach((b, i) => {
        b.w = bw;
        b.moveTo(this.x + (i % 2) * (bw + SNAPSHOT_GAP), this.y + Math.floor(i / 2) * (SNAPSHOT_BUTTON_H + SNAPSHOT_GAP));
      });
      this.textY = this.y + 2 * (SNAPSHOT_BUTTON_H + SNAPSHOT_GAP) + 3;
    }

    // At most 4 lines: the state of the slot (or the running action), and the date, the
    // ROM and the machine of the saved snapshot. The hard-disk rule is in the tooltips.
    textLines() {
      const slot = M.state.quickSnapshot;
      const lines = [M.state.snapshotBusy ? M.state.snapshotBusy + "..." : slot ? "Quick slot:" : "Quick slot: empty"];
      if (slot) {
        const meta = slot.meta || {};
        const config = meta.config;
        lines.push(new Date(meta.created).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" }));
        lines.push("ROM " + (meta.romLabel || "?"));
        lines.push((config ? (config.mono ? "mono" : "color") + " " + M.ramLabel(config.ramKB) + ", " : "") + formatSize(slot.size));
      }
      return lines;
    }

    drawContent() {
      const lines = this.textLines();
      const colors = ["muted", "text", "muted", "muted"];
      lines.forEach((value, i) => {
        const color = i === 0 && M.state.snapshotBusy ? "amber" : colors[i];
        drawText(value, this.x, this.textY + i * SNAPSHOT_LINE_H, { color: color, maxW: this.w });
      });
    }
  }

  // -------------------------------------------------------------------
  // Simple wrappers for the keyboard and DATA FEED panels.

  class WidgetPanel extends ControlPanel {
    constructor(widget) {
      super();
      this.widget = this.add(widget);
    }

    fitToPanel(panel) {
      this.panel = panel;
      this.widget.fitToPanel(panel);
    }

    getMinPanelSize() {
      return this.widget.getMinPanelSize ? this.widget.getMinPanelSize() : { w: 200, h: 120 };
    }
  }

  class FeedPanel extends WidgetPanel {
    constructor() {
      super(new window.LogWidget(telemetryLog));
    }

    handleMousePressed(mx, my) {
      return this.widget.box.handleMousePressed(mx, my);
    }

    handleMouseDragged(mx, my) {
      return this.widget.box.handleMouseDragged(mx, my);
    }

    handleMouseReleased() {
      this.widget.box.handleMouseRelease();
    }

    handleWheel(event) {
      if (!W.inside(this.widget.box, mouseX, mouseY)) return true;
      this.widget.box.handleWheel(event);
      return false;
    }
  }

  // -------------------------------------------------------------------
  // REMOTE SYNC: WebDAV workspace or library sync (deck_remote.js).

  const REMOTE_LEDS = { off: "off", busy: "read", pending: "write", on: "on", error: "error" };

  class RemotePanel extends ControlPanel {
    constructor() {
      super();
      const R = window.PCE_STDeckRemote;
      const settings = R.getSettings();
      this.urlInput = this.add(new window.DeckTextInput(0, 0, 200, 22, settings.url, {
        placeholder: "https://server/remote.php/dav/files/USER/pce_ST/",
        maxLength: 300,
      }));
      this.userInput = this.add(new window.DeckTextInput(0, 0, 120, 22, settings.user, { placeholder: "USER", maxLength: 120 }));
      this.passInput = this.add(new W.PasswordInput(0, 0, 120, 22, "", { placeholder: "APP PASSWORD", maxLength: 200 }));
      this.scopeSelect = this.add(new window.DeckSelect(0, 0, 170, 22, [
        { label: "FLOPPIES IN THE DRIVES", value: "workspace" },
        { label: "WHOLE LIBRARY", value: "library" },
      ], settings.scope, {}));
      this.rememberBox = this.add(new window.DeckCheckbox(0, 0, "REMEMBER PASSWORD", settings.remember, { w: 140 }));
      this.autoBox = this.add(new window.DeckCheckbox(0, 0, "AUTO SYNC", settings.auto, { w: 90 }));
      const busy = function () { return R.isRunning(); };
      this.tools = [
        this.add(button("CONNECT", {
          w: 62,
          accent: "pink",
          isDisabled: busy,
          tooltip: "Test the WebDAV folder and start the first sync",
          onClick: () => this.connect(),
        })),
        this.add(button("SYNC", {
          w: 44,
          isDisabled: function () { return !R.isConnected() || busy(); },
          onClick: function () { R.runSync(); },
        })),
        this.add(button("CLEAN UP", {
          w: 62,
          tooltip: "Delete unused remote files older than 7 days (needs DELETE in the server's CORS methods)",
          isDisabled: function () { return !R.canCleanup(); },
          onClick: function () {
            confirmThen("CLEAN UP", "Delete remote files that no library entry references (only files older than 7 days)? The local library is not changed.", R.cleanup);
          },
        })),
        this.add(button("FORGET", {
          w: 54,
          isDisabled: busy,
          tooltip: "Disconnect and remove the stored settings",
          onClick: () => {
            confirmThen("FORGET", "Disconnect and remove the stored remote settings?", () => {
              R.forget();
              this.urlInput.setValue("");
              this.userInput.setValue("");
              this.passInput.setValue("");
            });
          },
        })),
      ];
    }

    connect() {
      window.PCE_STDeckRemote.connect({
        url: this.urlInput.getValue(),
        user: String(this.userInput.getValue() || "").trim(),
        pass: this.passInput.getValue(),
        scope: this.scopeSelect.getValue(),
        auto: this.autoBox.isChecked(),
        remember: this.rememberBox.isChecked(),
      }).then((ok) => {
        if (ok) this.passInput.setValue("");
      });
    }

    getMinPanelSize() {
      return { w: 320, h: 230 };
    }

    layout() {
      const x = this.x;
      const w = this.w;
      this.urlInput.moveTo(x + 40, this.y);
      this.urlInput.w = w - 40;
      const half = Math.floor((w - 46) / 2);
      this.userInput.moveTo(x + 40, this.y + 28);
      this.userInput.w = half;
      this.passInput.moveTo(x + 46 + half, this.y + 28);
      this.passInput.w = w - 46 - half;
      this.scopeSelect.moveTo(x + 40, this.y + 56);
      this.rememberBox.moveTo(x, this.y + 84);
      this.autoBox.moveTo(x + 150, this.y + 84);
      const bottom = W.flowButtons(this.tools, x, this.y + 112, w, 6);
      this.ledY = bottom + 16;
      this.statusY = bottom + 30;
    }

    drawContent() {
      const R = window.PCE_STDeckRemote;
      drawText("URL", this.x, this.y + 11, { valign: CENTER, color: "muted" });
      drawText("LOGIN", this.x, this.y + 39, { valign: CENTER, color: "muted" });
      drawText("SYNC", this.x, this.y + 67, { valign: CENTER, color: "muted" });
      if (!R.isAvailable()) {
        drawText("Remote sync scripts are not loaded.", this.x, this.ledY, { valign: CENTER, color: "pink" });
        return;
      }
      const view = R.describe();
      drawLed(this.x + 5, this.ledY, REMOTE_LEDS[view.led] || "off", "");
      drawText(view.label, this.x + 16, this.ledY, { valign: CENTER, maxW: this.w - 16 });
      drawText(R.getStatus(), this.x, this.statusY, { color: "muted", maxW: this.w });
    }
  }

  // -------------------------------------------------------------------
  // TELEMETRY: live machine values on Neon Deck gauges. Display only.

  // Speed history, 0-200 % of the real clock, with the 100 % line dashed.
  function drawSpeedTrace(history, x, y, w, h, online) {
    const yOf = function (pct) {
      return y + h - 2 - (Math.min(200, Math.max(0, pct)) / 200) * (h - 4);
    };
    push();
    noStroke();
    fill(rgba(UI.field, 235));
    rect(x, y, w, h, 4);
    stroke(rgba(UI.line, 26));
    strokeWeight(1);
    for (let i = 1; i < 12; i++) line(x + (w * i) / 12, y + 2, x + (w * i) / 12, y + h - 2);
    for (let i = 1; i < 4; i++) line(x + 2, y + (h * i) / 4, x + w - 2, y + (h * i) / 4);
    stroke(rgba(UI.amber, 140));
    for (let dx = 2; dx < w - 2; dx += 8) line(x + dx, yOf(100), x + Math.min(w - 2, dx + 4), yOf(100));
    noStroke();
    fill(rgba(UI.muted));
    textSize(9);
    textAlign(LEFT, TOP);
    text("SPEED % / 30 S", x + 4, y + 3);
    if (!online || history.length < 2) {
      if (Math.floor(frameCount / 15) % 2 === 0) {
        fill(rgba(UI.pink));
        textSize(12);
        textAlign(CENTER, CENTER);
        text(online ? "SYNCING" : "NO SIGNAL", x + w / 2, y + h / 2);
      }
      pop();
      return;
    }
    const step = (w - 4) / (window.PCE_STDeckTelemetry.HISTORY - 1);
    const x0 = x + w - 2 - (history.length - 1) * step;
    noStroke();
    fill(rgba(UI.line, 36));
    beginShape();
    vertex(x0, y + h - 2);
    history.forEach(function (pct, i) { vertex(x0 + i * step, yOf(pct)); });
    vertex(x + w - 2, y + h - 2);
    endShape(CLOSE);
    noFill();
    for (const pass of [[6, 50], [1.5, 255]]) {
      stroke(rgba(UI.line, pass[1]));
      strokeWeight(pass[0]);
      beginShape();
      history.forEach(function (pct, i) { vertex(x0 + i * step, yOf(pct)); });
      endShape();
    }
    noStroke();
    fill(rgba(UI.pink));
    circle(x + w - 2, yOf(history[history.length - 1]), 6);
    pop();
  }

  class TelemetryPanel extends ControlPanel {
    constructor() {
      super();
      const Dial = window.DeckNeedleDial;
      const Bar = window.DeckProgressBar;
      // Pink: slow, line: real speed (90-110 %), amber: turbo.
      const speedZones = [{ limit: 0.225, color: "pink" }, { limit: 0.275, color: "line" }, { limit: 1, color: "amber" }];
      this.speedDial = this.add(new Dial(0, 0, 150, 88, 0, { min: 0, max: 400, label: "SPEED %", zones: speedZones }));
      this.clockDial = this.add(new Dial(0, 0, 150, 88, 0, { min: 0, max: 32, decimals: 2, label: "CPU MHZ", zones: speedZones }));
      const usedZones = [{ limit: 0.6, color: "line" }, { limit: 0.85, color: "amber" }, { limit: 1, color: "pink" }];
      const barOpts = { min: 0, max: 1, showValue: false, zones: usedZones };
      this.bars = [
        this.add(new Bar(0, 0, 100, 6, 0, barOpts)),
        this.add(new Bar(0, 0, 100, 6, 0, barOpts)),
        this.add(new Bar(0, 0, 100, 6, 0, barOpts)),
      ];
      this.barText = ["", "", ""];
      const Led = window.DeckLedIndicator;
      this.leds = ["RUN", "TURBO", "AUDIO", "CRT", "FLOPPY", "HARD DISK"].map((label) => {
        return this.add(new Led(0, 0, 12, { label: label, pulse: label === "HARD DISK" }));
      });
    }

    getMinPanelSize() {
      return { w: 300, h: 340 };
    }

    // Fixed rows: dials 88, readout 18, bars 3 x 28, LEDs 34, system lines 40.
    layout() {
      const x = this.x;
      const w = this.w;
      const half = Math.floor(w / 2);
      this.speedDial.moveTo(x, this.y);
      this.speedDial.w = half;
      this.clockDial.moveTo(x + half, this.y);
      this.clockDial.w = w - half;
      this.readoutY = this.y + 92;
      this.traceY = this.y + 110;
      this.traceH = Math.max(32, this.h - 110 - 84 - 34 - 40 - 12);
      const barsY = this.traceY + this.traceH + 8;
      this.barY = this.bars.map((bar, i) => {
        const rowY = barsY + i * 28;
        bar.moveTo(x + 4, rowY + 14);
        bar.w = w - 8;
        return rowY;
      });
      const ledY = barsY + 84;
      const slot = w / this.leds.length;
      this.leds.forEach((led, i) => led.moveTo(Math.round(x + slot * i + slot / 2 - 6), ledY));
      this.regsY = ledY + 34;
    }

    update(data) {
      const a = app();
      this.speedDial.setValue(data.online ? data.speedPct : 0);
      this.clockDial.setValue(data.online ? data.mhz : 0);
      const ratio = function (part, whole) { return whole > 0 ? Math.min(1, part / whole) : 0; };
      const mem = data.mem && data.mem.valid ? data.mem : null;
      if (mem) {
        // TOS keeps the memory below membot; the programs (TPA) get membot to memtop;
        // the screen and the system data are above memtop.
        const tpa = mem.memtop - mem.membot;
        this.bars[0].setValue(ratio(mem.membot, mem.phystop));
        this.barText[0] = "SYSTEM (BELOW MEMBOT)  " + formatSize(mem.membot) + " of " + formatSize(mem.phystop) + " RAM";
        this.bars[1].setValue(ratio(tpa, mem.phystop));
        this.barText[1] = "PROGRAM MEMORY (TPA)  " + formatSize(tpa) + " of " + formatSize(mem.phystop);
      } else {
        this.bars[0].setValue(0);
        this.bars[1].setValue(0);
        this.barText[0] = "SYSTEM  (TOS is not ready)";
        this.barText[1] = "PROGRAM MEMORY  (TOS is not ready)";
      }
      const heap = data.heap;
      this.bars[2].setValue(heap ? ratio(heap.used, heap.limit) : 0);
      this.barText[2] = heap ? "HOST JS HEAP  " + formatSize(heap.used) + " / " + formatSize(heap.limit) : "HOST JS HEAP  N/A";
      const floppies = (M.floppyInfo(0) ? 1 : 0) + (M.floppyInfo(1) ? 1 : 0);
      const hdActive = HD.getActivity(0) || HD.getActivity(1);
      const flags = [
        appFlag("isRunning") ? 1 : 0,
        appFlag("getTurbo") ? 2 : 0,
        appFlag("getAudioEnabled") ? 1 : 0,
        M.state.crtEnabled ? 1 : 0,
        floppies ? 1 : 0,
        hdActive ? (hdActive === "write" ? 3 : 2) : 0,
      ];
      this.leds.forEach((led, i) => led.setValue(a && data.online ? flags[i] : 0));
    }

    // The text lines under the LEDs. Exposed for the browser tests.
    systemLines(data) {
      const mem = data.mem;
      if (!mem) return [];
      const os = data.os;
      const tos = os ? "TOS " + os.version + (os.date ? "  " + os.date : "") + "  " + (os.pal ? "PAL" : "NTSC") : "TOS -";
      if (!mem.valid) return ["PHYSTOP " + hex32(mem.phystop) + "  (TOS is not ready)", tos];
      return [
        "PHYSTOP " + hex32(mem.phystop) + "  MEMBOT " + hex32(mem.membot) + "  MEMTOP " + hex32(mem.memtop),
        "SCREEN " + hex32(mem.vBasAd) + "  " + mem.resolution + "  DRIVES " + (mem.drives || "-"),
        tos,
      ];
    }

    drawContent() {
      const data = window.PCE_STDeckTelemetry.sample();
      this.update(data);
      const readout = data.online
        ? data.fps.toFixed(1) + " FPS  " + data.tickHz.toFixed(1) + " HZ TIMER  DECK " + Math.round(frameRate()) + " FPS"
        : "MACHINE OFFLINE";
      drawText(readout, this.x + this.w / 2, this.readoutY, { align: CENTER, color: data.online ? "line" : "pink", maxW: this.w });
      drawSpeedTrace(data.history, this.x, this.traceY, this.w, this.traceH, data.online);
      this.barY.forEach((rowY, i) => drawText(this.barText[i], this.x, rowY, { color: "muted", maxW: this.w }));
      const lines = this.systemLines(data);
      if (!lines.length) return;
      push();
      textFont("monospace");
      noStroke();
      fill(rgba(UI.amber));
      textSize(10);
      textAlign(LEFT, TOP);
      lines.forEach((value, i) => text(W.fitText(value, this.w), this.x, this.regsY + i * 13));
      pop();
    }
  }

  // -------------------------------------------------------------------
  // Layout presets, like the Emulation and Work layouts of classic.html. Each preset sets
  // the position and the visibility of every panel (js/deck/deck_logic.js).

  const PRESET_STORAGE_KEY = "pce_st_deck_layout_preset";

  function storedPreset() {
    try {
      const value = window.localStorage.getItem(PRESET_STORAGE_KEY);
      return Logic.isPreset(value) ? value : "work";
    } catch (e) {
      return "work";
    }
  }

  function defaultPanels(preset) {
    return Logic.defaultPanels(preset, window.innerWidth, window.innerHeight);
  }

  // The preset in use. Neon Deck calls fitPanels with each new window size (fullscreen on
  // and off, a resized window) until the user moves or resizes a panel.
  let currentPreset = storedPreset();

  function fitPanels(view) {
    return Logic.defaultPanels(currentPreset, view.width, view.height);
  }

  function applyLayoutPreset(name) {
    const d = deck();
    if (!d.layoutManager || !Logic.isPreset(name)) return;
    currentPreset = name;
    d.fitLayout();
    try {
      window.localStorage.setItem(PRESET_STORAGE_KEY, name);
    } catch (e) {
      // The preset still applies without storage.
    }
    M.log("DECK", "Layout preset " + name.toUpperCase());
  }

  // Maps a drop point to the topmost visible panel under it. The screen, the floppy library
  // and the hard disks accept files; the other panels ignore drops.
  function resolveDrop(clientX, clientY) {
    const canvas = document.querySelector("#cnv canvas.p5Canvas");
    const d = deck();
    if (!canvas || !d.layoutManager) return { kind: "screen" };
    const bounds = canvas.getBoundingClientRect();
    const panels = d.layoutManager.getDrawablePanels().map(function (p) {
      return { key: p.key, x: p.x, y: p.y, w: p.w, h: p.h };
    });
    const key = Logic.topPanelAt(panels, clientX - bounds.left, clientY - bounds.top);
    if (key === "screen") return { kind: "screen" };
    if (key === "library") return { kind: "library", folderId: libraryPanel ? libraryPanel.folderId : "root" };
    if (key === "harddisks") return { kind: "harddisks" };
    return null;
  }

  // Panels are created in p5 setup, when the p5 global functions exist.
  function createPanels() {
    screenPanel = new ScreenPanel();
    libraryPanel = new LibraryPanel();
    keyboardWidget = new W.StKeyboardWidget(M);
    joystickWidget = new W.StJoystickWidget(M);
    M.setDropResolver(resolveDrop);
    // The screen keeps its mouse events from p5, so the focus guard does not see a click
    // on it: the screen itself blurs the deck text fields.
    if (M.state.canvas) {
      M.state.canvas.addEventListener("pointerdown", function () {
        for (const control of textControls) control.focused = false;
      });
    }
    M.setConfirm(function (title, message) {
      return window.NeonDeck.confirm({ title: title, message: message, confirmLabel: "OK" });
    });
    // Remote sync needs the floppy library, so it starts after the boot.
    const remoteStart = setInterval(function () {
      if (!M.state.booted && !M.state.bootError) return;
      clearInterval(remoteStart);
      if (window.PCE_STDeckRemote && M.state.booted) {
        window.PCE_STDeckRemote.install(function (message) {
          return window.NeonDeck.confirm({ title: "REMOTE MERGE", message: message, confirmLabel: "MERGE" });
        });
      }
    }, 500);
    const panelsPanel = new PanelsPanel();
    // For the console and the browser tests (tests/browser/deck.test.js).
    window.PCE_STDeckPanels = {
      screen: screenPanel,
      library: libraryPanel,
      snapshots: null,
      keyboard: keyboardWidget,
      joystick: joystickWidget,
      telemetry: null,
      panels: panelsPanel,
      applyLayoutPreset: applyLayoutPreset,
      resolveDrop: resolveDrop,
    };
    const panelWidgets = {
      screen: screenPanel,
      machine: new MachinePanel(),
      panels: panelsPanel,
      media: new MediaPanel(),
      keyboard: new WidgetPanel(keyboardWidget),
      joystick: new WidgetPanel(joystickWidget),
      library: libraryPanel,
      harddisks: new HardDiskPanel(),
      snapshots: new SnapshotPanel(),
      feed: new FeedPanel(),
      telemetry: new TelemetryPanel(),
      remote: new RemotePanel(),
    };
    window.PCE_STDeckPanels.telemetry = panelWidgets.telemetry;
    window.PCE_STDeckPanels.snapshots = panelWidgets.snapshots;
    return Object.keys(panelWidgets).map(function (key) {
      return { key: key, widget: panelWidgets[key] };
    });
  }

  const DECK_FPS = 30;

  deck().configure({
    title: "pce_ST NEON DECK",
    subtitleX: 200,
    minCanvasWidth: Logic.MIN_CANVAS.w,
    minCanvasHeight: Logic.MIN_CANVAS.h,
    canvasMarginX: 44,
    canvasMarginY: 44,
    panels: defaultPanels(storedPreset()),
    fitPanels: fitPanels,
    createPanelWidgets: createPanels,
    // The emulator draws its own canvas, so the deck does not need 60 fps. 30 fps halves
    // the p5 cost and keeps the LEDs and hover feedback smooth.
    onReady: function () {
      frameRate(DECK_FPS);
    },
    createControls: function () {
      return [screenSync, focusGuard, keyboardGuard, joystickGuard];
    },
    getTelemetryLog: function () {
      return telemetryLog;
    },
    onPing: function () {
      const a = app();
      if (!a || !a.isReady()) return;
      Promise.resolve(a.getCounters()).then(function (c) {
        if (c) M.log("MACHINE", "Frames " + c.frames + ", CPU clock " + Math.round(c.clock));
      });
    },
    getDiagnostics: function () {
      return {
        emulator: {
          booted: M.state.booted,
          running: appFlag("isRunning"),
          rom: M.state.romChoice || null,
          ramKB: M.state.ramKB,
          p5FrameRate: Math.round(frameRate()),
        },
      };
    },
  });
})();
