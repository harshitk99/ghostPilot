//! Window flags: capture exclusion, no-activate, click-through (tech doc §10.1).
//!
//! tao rebuilds GWL_EXSTYLE from its own flags on show/hide/always-on-top/click-through, so:
//! - NOACTIVATE is driven through tao itself (`focusable: false` in tauri.conf.json + `set_focusable`);
//! - TOOLWINDOW (tao has no flag for it) is re-added by a window subclass on WM_STYLECHANGING.

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime, Window};

use crate::system;

pub const OVERLAY: &str = "overlay";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StealthStatus {
    pub protected: bool,
    pub windows_build: u32,
    pub supported: bool,
}

#[cfg(windows)]
mod win32 {
    use std::sync::atomic::{AtomicIsize, Ordering};

    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentProcessId, GetCurrentThreadId};
    use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
    use windows::Win32::UI::WindowsAndMessaging::{
        FindWindowW, GetForegroundWindow, GetWindowDisplayAffinity, GetWindowLongPtrW, GetWindowThreadProcessId,
        IsWindow, SetForegroundWindow, SetWindowDisplayAffinity, SetWindowLongPtrW, GWL_EXSTYLE, STYLESTRUCT,
        WDA_EXCLUDEFROMCAPTURE, WM_NCDESTROY, WM_STYLECHANGING, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
    };

    const SUBCLASS_ID: usize = 0x6770_746f; // "gpto"

    /// Foreground window before the overlay took focus for typing (0 = none).
    static PREV_FOREGROUND: AtomicIsize = AtomicIsize::new(0);

    pub fn hwnd<R: tauri::Runtime>(win: &tauri::Window<R>) -> Result<HWND, String> {
        let h = win.hwnd().map_err(|e| e.to_string())?;
        Ok(HWND(h.0))
    }

    unsafe extern "system" fn keep_tool_window(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _id: usize,
        _data: usize,
    ) -> LRESULT {
        if msg == WM_NCDESTROY {
            // SAFETY: removing our own subclass from the window being destroyed.
            let _ = unsafe { RemoveWindowSubclass(hwnd, Some(keep_tool_window), SUBCLASS_ID) };
        } else if msg == WM_STYLECHANGING && wparam.0 as i32 == GWL_EXSTYLE.0 {
            let ss = lparam.0 as *mut STYLESTRUCT;
            if !ss.is_null() {
                // SAFETY: for WM_STYLECHANGING lParam points to a STYLESTRUCT we may modify.
                unsafe { (*ss).styleNew |= WS_EX_TOOLWINDOW.0 };
            }
        }
        // SAFETY: forwarding the message to the next handler in the subclass chain.
        unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
    }

    /// Must run on the window's thread. Idempotent (same proc + id just updates the subclass).
    pub fn install_tool_window(raw: isize) {
        let h = HWND(raw as *mut _);
        // SAFETY: `h` is a live window of this process and we are on its thread.
        unsafe {
            let _ = SetWindowSubclass(h, Some(keep_tool_window), SUBCLASS_ID, 0);
            let ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
            SetWindowLongPtrW(h, GWL_EXSTYLE, ex | WS_EX_TOOLWINDOW.0 as isize);
        }
    }

    pub fn ex_style(h: HWND) -> u32 {
        // SAFETY: reading a style of a valid window.
        unsafe { GetWindowLongPtrW(h, GWL_EXSTYLE) as u32 }
    }

    pub fn has_no_activate(h: HWND) -> bool {
        ex_style(h) & WS_EX_NOACTIVATE.0 != 0
    }

    pub fn has_tool_window(h: HWND) -> bool {
        ex_style(h) & WS_EX_TOOLWINDOW.0 != 0
    }

    pub fn affinity(h: HWND) -> u32 {
        let mut a = 0u32;
        // SAFETY: valid hwnd and out pointer.
        let _ = unsafe { GetWindowDisplayAffinity(h, &mut a) };
        a
    }

    pub fn is_excluded_from_capture(h: HWND) -> bool {
        affinity(h) == WDA_EXCLUDEFROMCAPTURE.0
    }

    fn own_process(h: HWND) -> bool {
        let mut pid = 0u32;
        // SAFETY: valid out pointer; a stale hwnd just yields pid 0.
        unsafe {
            GetWindowThreadProcessId(h, Some(&mut pid));
            pid == GetCurrentProcessId()
        }
    }

    pub fn remember_foreground() {
        // SAFETY: plain query.
        let fg = unsafe { GetForegroundWindow() };
        // Our own window in front (e.g. typing opened twice): nothing to hand focus back to.
        let prev = if !fg.is_invalid() && !own_process(fg) { fg.0 as isize } else { 0 };
        PREV_FOREGROUND.store(prev, Ordering::Relaxed);
    }

    /// Give focus back to the window that had it before typing (the meeting app).
    pub fn restore_foreground() {
        let prev = PREV_FOREGROUND.swap(0, Ordering::Relaxed);
        if prev == 0 {
            return;
        }
        let h = HWND(prev as *mut _);
        // SAFETY: IsWindow guards against a closed window; AttachThreadInput is undone before returning.
        unsafe {
            if !IsWindow(Some(h)).as_bool() {
                return;
            }
            if SetForegroundWindow(h).as_bool() {
                return;
            }
            // Foreground lock: share input state with the target thread for the switch.
            let target = GetWindowThreadProcessId(h, None);
            let me = GetCurrentThreadId();
            let attached = target != me && AttachThreadInput(me, target, true).as_bool();
            let _ = SetForegroundWindow(h);
            if attached {
                let _ = AttachThreadInput(me, target, false);
            }
        }
    }

    /// tauri-plugin-single-instance keeps a 16x16 layered helper window "<id>-siw" (WS_VISIBLE). It draws
    /// nothing, but exclude it from capture anyway so no window of ours is ever captured.
    pub fn protect_single_instance_window(identifier: &str) {
        let wide = |s: String| s.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
        let class = wide(format!("{identifier}-sic"));
        let name = wide(format!("{identifier}-siw"));
        // SAFETY: null-terminated UTF-16 strings that outlive the call.
        unsafe {
            let found = FindWindowW(
                windows::core::PCWSTR(class.as_ptr()),
                windows::core::PCWSTR(name.as_ptr()),
            );
            if let Ok(h) = found {
                if own_process(h) {
                    let _ = SetWindowDisplayAffinity(h, WDA_EXCLUDEFROMCAPTURE);
                }
            }
        }
    }
}

/// Apply stealth to one window: TOOLWINDOW (hidden from Alt-Tab, kept by a subclass) and content
/// protection. NOACTIVATE comes from `focusable: false` on the overlay (tao keeps it).
/// The settings window stays focusable because it needs keyboard input.
pub fn apply_stealth<R: Runtime>(win: &Window<R>) -> Result<(), String> {
    let supported = system::stealth_supported(system::windows_build());
    #[cfg(windows)]
    {
        let raw = win32::hwnd(win)?.0 as isize;
        win.run_on_main_thread(move || win32::install_tool_window(raw)).map_err(|e| e.to_string())?;
        if supported {
            win32::protect_single_instance_window(&win.app_handle().config().identifier);
        }
    }
    // Below 19041 WDA_EXCLUDEFROMCAPTURE is not available: keep stealth off and let the UI show a banner.
    win.set_content_protected(supported).map_err(|e| e.to_string())
}

fn all_windows<R: Runtime>(app: &AppHandle<R>) -> Vec<Window<R>> {
    app.webview_windows().values().map(|w| w.as_ref().window()).collect()
}

pub fn status<R: Runtime>(app: &AppHandle<R>) -> StealthStatus {
    let windows_build = system::windows_build();
    let windows = all_windows(app);
    #[cfg(windows)]
    let protected = !windows.is_empty()
        && windows.iter().all(|w| win32::hwnd(w).map(win32::is_excluded_from_capture).unwrap_or(false));
    #[cfg(not(windows))]
    let protected = {
        let _ = windows;
        false
    };
    StealthStatus { protected, windows_build, supported: system::stealth_supported(windows_build) }
}

/// Our visible windows that a screen capture would show (none when capture exclusion works).
#[cfg(windows)]
pub fn capturable_windows<R: Runtime>(app: &AppHandle<R>) -> Vec<isize> {
    all_windows(app)
        .iter()
        .filter(|w| w.is_visible().unwrap_or(false))
        .filter_map(|w| win32::hwnd(w).ok())
        .filter(|h| !win32::is_excluded_from_capture(*h))
        .map(|h| h.0 as isize)
        .collect()
}

pub fn emit_status<R: Runtime>(app: &AppHandle<R>) {
    let _ = app.emit("stealth:changed", status(app));
}

/// Place the overlay at the top-right of its monitor and show it.
pub fn show_overlay<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let Some(win) = app.get_webview_window(OVERLAY) else { return Ok(()) };
    if let (Ok(Some(mon)), Ok(size)) = (win.current_monitor(), win.outer_size()) {
        let margin = (16.0 * mon.scale_factor()) as i32;
        let x = mon.position().x + mon.size().width as i32 - size.width as i32 - margin;
        let y = mon.position().y + margin;
        let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
    }
    win.show().map_err(|e| e.to_string())
}

pub fn set_click_through<R: Runtime>(win: &Window<R>, enabled: bool) -> Result<(), String> {
    win.set_ignore_cursor_events(enabled).map_err(|e| e.to_string())
}

/// Turned on only while the user types a question: the overlay becomes focusable and takes focus.
/// Turned off: NOACTIVATE again and focus goes back to the window that had it (the meeting app).
pub fn set_focusable<R: Runtime>(win: &Window<R>, enabled: bool) -> Result<(), String> {
    if win.label() != OVERLAY {
        return if enabled { win.set_focus().map_err(|e| e.to_string()) } else { Ok(()) };
    }
    if enabled {
        #[cfg(windows)]
        win32::remember_foreground();
        win.set_focusable(true).map_err(|e| e.to_string())?;
        win.set_focus().map_err(|e| e.to_string())
    } else {
        win.set_focusable(false).map_err(|e| e.to_string())?;
        #[cfg(windows)]
        win32::restore_foreground();
        Ok(())
    }
}

#[cfg(all(windows, debug_assertions))]
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FlagsCheck {
    pub step: String,
    pub no_activate: bool,
    pub tool_window: bool,
    pub affinity: u32,
}

/// Dev self-test: toggle hide/show and click-through on the overlay and report the flags after each step.
#[cfg(all(windows, debug_assertions))]
pub async fn self_test<R: Runtime>(app: &AppHandle<R>) -> Result<Vec<FlagsCheck>, String> {
    use std::time::Duration;
    let win = app.get_webview_window(OVERLAY).ok_or("no overlay window")?.as_ref().window();
    let h = win32::hwnd(&win)?.0 as isize;
    let read = |step: &str| {
        let h = windows::Win32::Foundation::HWND(h as *mut _);
        FlagsCheck {
            step: step.into(),
            no_activate: win32::has_no_activate(h),
            tool_window: win32::has_tool_window(h),
            affinity: win32::affinity(h),
        }
    };
    let pause = || tokio_sleep(Duration::from_millis(150));
    let mut out = vec![read("initial")];
    win.hide().map_err(|e| e.to_string())?;
    pause().await;
    out.push(read("hidden"));
    win.show().map_err(|e| e.to_string())?;
    pause().await;
    out.push(read("shown"));
    set_click_through(&win, true)?;
    pause().await;
    out.push(read("click-through on"));
    set_click_through(&win, false)?;
    pause().await;
    out.push(read("click-through off"));
    win.set_always_on_top(true).map_err(|e| e.to_string())?;
    pause().await;
    out.push(read("always-on-top"));
    Ok(out)
}

#[cfg(all(windows, debug_assertions))]
async fn tokio_sleep(d: std::time::Duration) {
    // Tauri's async runtime is tokio; a blocking sleep on a spawned blocking task keeps it simple.
    let _ = tauri::async_runtime::spawn_blocking(move || std::thread::sleep(d)).await;
}
