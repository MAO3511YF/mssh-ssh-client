import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { driver } from "./drivers";
import { useAppStore } from "./store";
import { TERMINAL_FONT_STACK } from "./constants";
import { buildTerminalTheme } from "./theme";
import { clipboardReadText, clipboardWriteText } from "./clipboard";
import { noteRemoteCommand, noteRemotePaste, remoteSessionGeneration } from "./runtime";

export interface TerminalHandle {
  terminal: Terminal;
  dispose: () => void;
}

export function createTerminal(container: HTMLElement, sessionId: string): TerminalHandle {
  const prefs = useAppStore.getState().preferences;
  const terminal = new Terminal({
    fontFamily: prefs.terminalFont || TERMINAL_FONT_STACK,
    fontSize: prefs.terminalFontSize || 12.5,
    lineHeight: 1.45,
    letterSpacing: 0.3,
    cursorBlink: true,
    cursorStyle: "bar",
    // xterm 默认在失焦时把光标画成空心方框；改成竖杠，失焦时不闪烁，聚焦后沿用 cursorBlink 闪烁
    cursorInactiveStyle: "bar",
    scrollback: prefs.terminalScrollback,
    theme: buildTerminalTheme(),
  });
  const fit = new FitAddon();
  terminal.loadAddon(fit);
  terminal.open(container);
  requestAnimationFrame(() => {
    try { fit.fit(); } catch { /* not laid out yet */ }
  });

  // xterm 的 onData 是逐字符的原始按键流，得自己维护行缓冲。关键点是「拿不准就放弃」：
  // 一旦出现方向键/Home/End/Tab/Ctrl+W 等会移动光标或改写整行的按键，本行就不再解析。
  let lineBuf: string[] = [];
  let lineCursor = 0;
  let lineUnknown = false;
  let previousWasCr = false;
  let pasting = false;
  let pasteBoundaryOpen = false;
  let pasteSawText = false;
  let pasteSubmitted = false;
  const resetLine = () => { lineBuf = []; lineCursor = 0; lineUnknown = false; };
  const resetPasteBoundary = () => {
    pasteBoundaryOpen = false;
    pasteSawText = false;
    pasteSubmitted = false;
  };

  const finishPaste = () => {
    // A multi-line paste is one unknown submission, never one guessed command
    // per physical line. Its next trusted prompt/OSC boundary may resynchronize.
    if (pasteSawText && pasteSubmitted) noteRemotePaste(sessionId);
    if (pasteSubmitted) resetLine();
    else if (pasteSawText) lineUnknown = true;
    resetPasteBoundary();
  };

  const trackPasteInput = (data: string) => {
    let text = data;
    if (!pasteBoundaryOpen) {
      const start = text.indexOf("\x1b[200~");
      if (start >= 0) {
        pasteBoundaryOpen = true;
        text = text.slice(start + 6);
      }
    }
    if (pasteBoundaryOpen) {
      const end = text.indexOf("\x1b[201~");
      if (end >= 0) text = text.slice(0, end);
    }
    if (terminal.hasSelection()) lineUnknown = true;
    if (text) {
      pasteSawText = true;
      lineUnknown = true;
    }
    for (const ch of text) {
      if (ch === "\r" || ch === "\n") {
        pasteSubmitted = true;
        previousWasCr = false;
      } else if (ch === "\x7f" || ch === "\b" || ch < " " || ch === "\x7f") {
        lineUnknown = true;
      } else {
        lineBuf.splice(lineCursor, 0, ch);
        lineCursor += 1;
      }
    }
    if (pasteBoundaryOpen && data.includes("\x1b[201~")) finishPaste();
  };

  const sendData = (data: string) => {
    if (pasting) {
      trackPasteInput(data);
      driver.write(sessionId, data);
      return;
    }
    const submitted: { line: string | null; acceptPrompt: boolean }[] = [];
    for (const ch of data) {
      if (ch === "\n" && previousWasCr) { previousWasCr = false; continue; }
      if (ch === "\r" || ch === "\n") {
        const normalBuffer = terminal.buffer.active.type === "normal";
        submitted.push({ line: normalBuffer && !lineUnknown ? lineBuf.join("") : null, acceptPrompt: normalBuffer });
        resetLine();
        previousWasCr = ch === "\r";
        continue;
      }
      previousWasCr = false;
      if (ch === "\x1b") { lineUnknown = true; continue; }
      if (ch === "\x7f" || ch === "\b") {
        if (lineCursor > 0) { lineBuf.splice(lineCursor - 1, 1); lineCursor -= 1; }
        continue;
      }
      if (ch === "\x03" || ch === "\x15") { resetLine(); continue; }
      if (ch < " ") { lineUnknown = true; continue; }
      lineBuf.splice(lineCursor, 0, ch);
      lineCursor += 1;
    }
    for (const command of submitted) noteRemoteCommand(sessionId, command.line, command.acceptPrompt);
    driver.write(sessionId, data);
  };

  let disposed = false;
  const pasteClipboard = () => {
    if (!useAppStore.getState().preferences.terminalCtrlVPaste) {
      useAppStore.getState().showToast("系统剪贴板粘贴已关闭", "info");
      return;
    }
    const generation = remoteSessionGeneration(sessionId);
    void clipboardReadText().then((text) => {
      if (!text || disposed || remoteSessionGeneration(sessionId) !== generation) return;
      pasting = true;
      resetPasteBoundary();
      try { terminal.paste(text); } finally {
        finishPaste();
        pasting = false;
      }
    }).catch(() => { /* clipboard unavailable */ });
  };

  const dataSub = terminal.onData(sendData);

  terminal.attachCustomKeyEventHandler((event) => {
    const isPasteShortcut = (event.ctrlKey || event.metaKey)
      && !event.altKey
      && event.key.toLowerCase() === "v";
    const isShiftInsert = event.key === "Insert"
      && event.shiftKey
      && !event.ctrlKey
      && !event.metaKey
      && !event.altKey;
    if (!isPasteShortcut && !isShiftInsert) return true;
    event.preventDefault();
    pasteClipboard();
    return false;
  });

  const selectionSub = terminal.onSelectionChange(() => {
    if (!useAppStore.getState().preferences.terminalCopyOnSelect) return;
    const text = terminal.getSelection();
    if (text) void clipboardWriteText(text).catch(() => { /* ignore */ });
  });

  const onPaste = (event: ClipboardEvent) => {
    event.preventDefault();
    event.stopImmediatePropagation();
    pasteClipboard();
  };

  const onMouseDown = (event: MouseEvent) => {
    if (event.button === 1 && useAppStore.getState().preferences.terminalMiddleClick === "paste") {
      event.preventDefault();
      pasteClipboard();
    }
  };
  const onContextMenu = (event: MouseEvent) => {
    if (!useAppStore.getState().preferences.terminalRightPaste) return;
    event.preventDefault();
    pasteClipboard();
  };
  container.addEventListener("mousedown", onMouseDown);
  container.addEventListener("contextmenu", onContextMenu);
  container.addEventListener("paste", onPaste, true);

  // 点终端以外的地方（侧栏、分隔条、文件面板…）就清掉残留的选中：选中底色是半透明品红，
  // 拖拽后残留的一条横带很容易被误认为“多出来的分割色块”
  const onDocPointerDown = (event: PointerEvent) => {
    const target = event.target as Node | null;
    if (target && container.contains(target)) return;
    if (terminal.hasSelection()) terminal.clearSelection();
  };
  document.addEventListener("pointerdown", onDocPointerDown, true);

  let resizeFrame = 0;
  const scheduleResize = () => {
    if (resizeFrame) return;
    resizeFrame = requestAnimationFrame(() => {
      resizeFrame = 0;
      try {
        fit.fit();
        const dims = fit.proposeDimensions();
        if (dims) driver.resize(sessionId, dims.cols, dims.rows);
      } catch { /* 未布局完成时忽略 */ }
    });
  };
  const resizeObserver = new ResizeObserver(scheduleResize);
  resizeObserver.observe(container);

  const onTheme = () => { terminal.options.theme = buildTerminalTheme(); };
  const onPrefs = () => {
    const p = useAppStore.getState().preferences;
    terminal.options.scrollback = p.terminalScrollback;
    terminal.options.fontFamily = p.terminalFont || TERMINAL_FONT_STACK;
    terminal.options.fontSize = p.terminalFontSize || 12.5;
    // 字号/字体变了，行列数跟着变：必须重新 fit 并把这个尺寸告诉服务器，
    // 否则远端仍按旧列宽排版，长命令会错行（或右侧被裁掉）。
    try {
      scheduleResize();
    } catch { /* 未布局完成时忽略 */ }
  };
  window.addEventListener("mssh:themechange", onTheme);
  window.addEventListener("mssh:prefs-changed", onPrefs);

  return {
    terminal,
    dispose: () => {
      disposed = true;
      if (resizeFrame) cancelAnimationFrame(resizeFrame);
      dataSub.dispose();
      selectionSub.dispose();
      container.removeEventListener("mousedown", onMouseDown);
      container.removeEventListener("contextmenu", onContextMenu);
      container.removeEventListener("paste", onPaste, true);
      document.removeEventListener("pointerdown", onDocPointerDown, true);
      resizeObserver.disconnect();
      window.removeEventListener("mssh:themechange", onTheme);
      window.removeEventListener("mssh:prefs-changed", onPrefs);
      terminal.dispose();
    },
  };
}
