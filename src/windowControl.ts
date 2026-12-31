/**
 * 窗口控制：Tauri 环境走原生 API；浏览器预览（Mock）下走可见的模拟效果，
 * 方便直接在 localhost 里看到最小化 / 最大化 / 关闭 / 隐藏后台的反馈。
 */

import { invoke } from "@tauri-apps/api/core";

export type WindowState = "normal" | "minimized" | "hidden" | "quit";

export function isTauri(): boolean {
  return "__TAURI_INTERNALS__" in window;
}

async function native(): Promise<import("@tauri-apps/api/window").Window | null> {
  if (!isTauri()) return null;
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    return getCurrentWindow();
  } catch {
    return null;
  }
}

export async function minimizeWindow(): Promise<boolean> {
  const win = await native();
  if (!win) return false;
  await win.minimize();
  return true;
}

export async function toggleMaximize(): Promise<boolean> {
  const win = await native();
  if (!win) {
    // 浏览器预览：用全屏模拟最大化
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
      return true;
    } catch {
      return false;
    }
  }
  await win.toggleMaximize();
  return true;
}

/** 查询窗口当前是否最大化；浏览器预览下用全屏状态代替 */
export async function isWindowMaximized(): Promise<boolean> {
  const win = await native();
  if (!win) return Boolean(document.fullscreenElement);
  try {
    return await win.isMaximized();
  } catch {
    return false;
  }
}

/** 由前端顶栏显式发起原生拖动，不依赖注入的 data-tauri-drag-region */
export async function startWindowDrag(): Promise<boolean> {
  const win = await native();
  if (!win) return false;
  try {
    await win.startDragging();
    return true;
  } catch {
    return false;
  }
}

/**
 * 监听原生窗口的尺寸变化并同步最大化状态。
 * 无边框窗口被系统贴靠 / 双击标题栏 / Win+方向键最大化时，
 * 前端本地状态不会自动更新，按钮图标和圆角就会停留在旧状态。
 */
export async function onWindowMaximizedChange(handler: (maximized: boolean) => void): Promise<() => void> {
  const win = await native();
  if (!win) return () => {};
  let disposed = false;
  let frame = 0;
  const sync = () => {
    if (disposed) return;
    if (frame) cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      frame = 0;
      void win.isMaximized()
        .then((value) => { if (!disposed) handler(value); })
        .catch(() => {});
    });
  };
  let unlisten: (() => void) | undefined;
  try {
    unlisten = await win.onResized(sync);
  } catch {
    // 某些平台不提供 resize 事件时仍至少同步一次当前状态
  }
  sync();
  return () => {
    disposed = true;
    if (frame) cancelAnimationFrame(frame);
    unlisten?.();
  };
}

/**
 * 窗口被拖到任务栏下方或屏幕边缘太远时，把顶栏拉回可见区域。
 * 拖动过程中不干预，停手约 180ms 后才校正，避免和系统拖动打架。
 */
export async function keepWindowReachable(): Promise<() => void> {
  const win = await native();
  if (!win) return () => {};
  const [{ PhysicalPosition }, { currentMonitor }] = await Promise.all([
    import("@tauri-apps/api/dpi"),
    import("@tauri-apps/api/window"),
  ]);
  let disposed = false;
  let timer: number | null = null;
  const clamp = async () => {
    if (disposed) return;
    try {
      if (await win.isMaximized() || await win.isFullscreen()) return;
      const [pos, size, monitor] = await Promise.all([
        win.outerPosition(),
        win.outerSize(),
        currentMonitor(),
      ]);
      if (!monitor) return;
      const area = monitor.workArea;
      const minVisibleX = Math.round(180 * monitor.scaleFactor);
      const titleBand = Math.round(56 * monitor.scaleFactor);
      const x = Math.min(
        area.position.x + area.size.width - minVisibleX,
        Math.max(area.position.x - size.width + minVisibleX, pos.x),
      );
      const y = Math.min(
        area.position.y + area.size.height - titleBand,
        Math.max(area.position.y, pos.y),
      );
      if (x !== pos.x || y !== pos.y) await win.setPosition(new PhysicalPosition(x, y));
    } catch {
      // 取不到显示器信息时保持原位置，不影响正常使用
    }
  };
  let unlisten: (() => void) | undefined;
  try {
    unlisten = await win.onMoved(() => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        void clamp();
      }, 180);
    });
  } catch {
    // 监听不可用时跳过自动兜底
  }
  const initial = window.setTimeout(() => void clamp(), 400);
  return () => {
    disposed = true;
    if (timer !== null) window.clearTimeout(timer);
    window.clearTimeout(initial);
    unlisten?.();
  };
}

export async function hideWindow(): Promise<boolean> {
  const win = await native();
  if (!win) return false;
  await win.hide();
  return true;
}

export async function quitWindow(): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    await invoke<void>("quit_app");
    return true;
  } catch {
    const win = await native();
    if (!win) return false;
    await win.destroy();
    return true;
  }
}

/**
 * 拦截系统级关闭（Alt+F4、任务栏「关闭窗口」、系统关机前的关闭请求），
 * 统一交给应用自己的关闭流程（询问 / 退出 / 隐藏到后台）。
 * 否则系统关闭会直接销毁窗口，前端来不及提示，SSH 会话也被硬生生掐断。
 * 注意：quitWindow 通过后端 app.exit 退出，不会触发 closeRequested，不会死循环。
 */
export async function onNativeCloseRequested(handler: () => void): Promise<() => void> {
  const win = await native();
  if (!win) return () => {};
  try {
    return await win.onCloseRequested((event) => {
      event.preventDefault();
      handler();
    });
  } catch {
    return () => {};
  }
}
