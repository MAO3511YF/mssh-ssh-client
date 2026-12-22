pub mod commands;
pub mod fs_local;
pub mod model;
pub mod monitor;
pub mod process_watch;
pub mod secrets;
pub mod sftp;
pub mod ssh;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::PermissionResponse;
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindowBuilder};

fn navigation_allowed(url: &Url) -> bool {
    if url.scheme() == "about" {
        return url.as_str() == "about:blank";
    }
    if url.scheme() == "tauri" {
        return url.host_str() == Some("localhost")
            && url.port().is_none()
            && url.username().is_empty()
            && url.password().is_none();
    }
    if matches!(url.scheme(), "http" | "https") && url.host_str() == Some("tauri.localhost") {
        return url.port().is_none() && url.username().is_empty() && url.password().is_none();
    }
    cfg!(debug_assertions)
        && matches!(url.scheme(), "http" | "https")
        && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
}

/// 前端标题栏没有 data-tauri-drag-region（前端代码保持不变）。
/// 由后端注入脚本给 .topbar 打上拖拽标记，这样无边框窗口仍可拖动，
/// 而按钮、输入框等子元素保持可交互。
const DRAG_REGION_SCRIPT: &str = r#"
(function () {
  try {
    var clipboard = navigator.clipboard;
    if (clipboard) {
      var denied = function () { return Promise.reject(new Error('Clipboard access requires native confirmation')); };
      var targets = [clipboard, Object.getPrototypeOf(clipboard)];
      for (var i = 0; i < targets.length; i += 1) {
        if (!targets[i]) continue;
        try {
          Object.defineProperty(targets[i], 'readText', { value: denied, writable: false, configurable: false });
          Object.defineProperty(targets[i], 'read', { value: denied, writable: false, configurable: false });
        } catch (_) {}
      }
    }
  } catch (_) {}
  function mark() {
    var bar = document.querySelector('.topbar');
    if (!bar) return false;
    bar.setAttribute('data-tauri-drag-region', '');
    var brand = bar.querySelector('.brand');
    if (brand) brand.setAttribute('data-tauri-drag-region', '');
    return true;
  }
  function observe() {
    if (mark()) return;
    var obs = new MutationObserver(function () { if (mark()) obs.disconnect(); });
    obs.observe(document.documentElement || document, { childList: true, subtree: true });
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', observe);
  } else {
    observe();
  }
})();
"#;

/// 托盘图标：编译期直接内嵌 PNG，不依赖 default_window_icon()
/// （本项目窗口是运行时创建的、tauri.conf 里 windows 为空，用内嵌字节最稳）。
const TRAY_ICON_PNG: &[u8] = include_bytes!("../icons/32x32.png");

/// 把主窗口从「隐藏到后台 / 最小化」状态拉回前台。
/// 托盘点击、托盘菜单「显示主窗口」、第二个实例启动都会走这里。
fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        // 顺序不能反：隐藏的窗口要先 show 才会响应 unminimize / set_focus
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // 单实例插件必须是第一个注册的插件。
        // 第二个实例启动时只回调这里（把已有窗口唤到前台），然后自身立刻退出。
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            show_main_window(app);
        }))
        // 剪贴板走原生 IPC，不再用 navigator.clipboard（会触发 WebView2 权限弹窗）
        .plugin(tauri_plugin_clipboard_manager::init())
        // 原生文件夹选择器：仅开放 open（选择目录）权限
        .plugin(tauri_plugin_dialog::init())
        // 系统通知：进程监控结束时由 Rust 直接发 toast，无需前端权限弹窗
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![
            commands::ssh_connect,
            commands::ssh_test,
            commands::hostkey_respond,
            commands::ssh_write,
            commands::ssh_resize,
            commands::ssh_disconnect,
            commands::sftp_canonicalize,
            commands::sftp_list,
            commands::sftp_read,
            commands::sftp_read_transfer,
            commands::sftp_write,
            commands::sftp_write_new,
            commands::sftp_rename,
            commands::sftp_remove,
            commands::sftp_create,
            commands::monitor_collect,
            commands::process_watch_add,
            commands::process_watch_remove,
            commands::process_watch_list,
            commands::draft_dir_default,
            commands::draft_load,
            commands::draft_save,
            commands::fs_home,
            commands::fs_desktop,
            commands::fs_clear_local_denial,
            commands::fs_exists,
            commands::fs_list,
            commands::fs_read,
            commands::fs_validate_upload,
            commands::fs_write,
            commands::fs_rename,
            commands::fs_remove,
            commands::fs_create,
            commands::quit_app,
            commands::clipboard_read_text,
            commands::secret_set,
            commands::secret_remove,
            commands::secret_has,
        ])
        .setup(|app| {
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("MSSH")
                .inner_size(1280.0, 800.0)
                .min_inner_size(960.0, 640.0)
                .decorations(false)
                .initialization_script(DRAG_REGION_SCRIPT)
                .on_navigation(navigation_allowed)
                .on_permission_request(|_, _| PermissionResponse::Deny)
                .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
                .build()?;

            // ---- 系统托盘（右下角）----
            // 前端「隐藏到后台」只是 win.hide()，窗口会从任务栏消失，
            // 必须有托盘图标才能再把它找回来。
            let show_item = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
            let hide_item = MenuItem::with_id(app, "hide", "隐藏到后台", true, None::<&str>)?;
            let separator = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出 MSSH", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &hide_item, &separator, &quit_item])?;

            let mut tray = TrayIconBuilder::with_id("mssh-tray")
                .tooltip("MSSH - SSH 客户端")
                .menu(&menu)
                // 左键单击直接显示窗口，右键才弹菜单（更符合 Windows 习惯）
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => show_main_window(app),
                    "hide" => {
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.hide();
                        }
                    }
                    // 托盘退出：先发标准 SSH disconnect 再退出进程，
                    // 否则服务器侧要等 TCP 超时才回收连接
                    "quit" => {
                        let app = app.clone();
                        tauri::async_runtime::spawn(async move {
                            crate::ssh::disconnect_all().await;
                            app.exit(0);
                        });
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| match event {
                    // 左键单击 / 双击都唤起主窗口
                    TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    }
                    | TrayIconEvent::DoubleClick {
                        button: MouseButton::Left,
                        ..
                    } => show_main_window(tray.app_handle()),
                    _ => {}
                });

            if let Ok(icon) = tauri::image::Image::from_bytes(TRAY_ICON_PNG) {
                tray = tray.icon(icon);
            }
            tray.build(app)?;

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while building tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn navigation_is_limited_to_the_bundled_app_and_loopback_dev_server() {
        assert!(navigation_allowed(
            &"tauri://localhost/index.html".parse().unwrap()
        ));
        assert!(navigation_allowed(
            &"http://tauri.localhost/index.html".parse().unwrap()
        ));
        assert!(navigation_allowed(
            &"https://tauri.localhost/index.html".parse().unwrap()
        ));
        assert!(navigation_allowed(&"about:blank".parse().unwrap()));
        assert!(!navigation_allowed(&"https://example.com".parse().unwrap()));
        assert!(!navigation_allowed(
            &"file:///C:/Windows/System32/calc.exe".parse().unwrap()
        ));
        assert!(!navigation_allowed(
            &"data:text/html,<h1>untrusted</h1>".parse().unwrap()
        ));
        assert!(!navigation_allowed(
            &"tauri://example.com/index.html".parse().unwrap()
        ));
        assert!(!navigation_allowed(
            &"http://tauri.localhost:8080/index.html".parse().unwrap()
        ));
        assert!(!navigation_allowed(
            &"http://user@tauri.localhost/index.html".parse().unwrap()
        ));
        assert_eq!(
            navigation_allowed(&"http://127.0.0.1:1420".parse().unwrap()),
            cfg!(debug_assertions)
        );
    }
}
