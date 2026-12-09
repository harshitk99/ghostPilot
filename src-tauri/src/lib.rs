//! GhostPilot native layer: plugins, commands, window setup. Everything else lives in TypeScript.

mod audio;
mod secrets;
mod system;
mod window;

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager, RunEvent, State};

use std::sync::Arc;

use audio::{AudioDevices, AudioFrame, AudioMode, AudioState, StartArgs, TauriSink};
use window::StealthStatus;

const DB_URL: &str = "sqlite:ghostpilot.db";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AudioStartResult {
    sample_rate: u32,
}

#[tauri::command]
fn ping(msg: String) -> String {
    format!("pong: {msg}")
}

#[tauri::command]
async fn channel_test(count: u32, on_value: Channel<u32>) -> Result<(), String> {
    for i in 0..count {
        on_value.send(i).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
async fn audio_start(
    app: AppHandle,
    state: State<'_, AudioState>,
    mode: AudioMode,
    mic_device_id: Option<String>,
    fixture_a: Option<String>,
    fixture_b: Option<String>,
    on_frame: Channel<AudioFrame>,
) -> Result<AudioStartResult, String> {
    let args = StartArgs { mode, mic_device_id, fixture_a, fixture_b };
    state.start(args, Arc::new(TauriSink { app, channel: on_frame }))?;
    Ok(AudioStartResult { sample_rate: audio::resample::OUT_RATE as u32 })
}

#[tauri::command]
async fn audio_stop(state: State<'_, AudioState>) -> Result<(), String> {
    state.stop("user");
    Ok(())
}

#[tauri::command]
async fn audio_list_devices() -> Result<AudioDevices, String> {
    audio::capture::list_devices()
}

#[tauri::command]
fn window_set_click_through(window: tauri::Window, enabled: bool) -> Result<(), String> {
    window::set_click_through(&window, enabled)
}

#[tauri::command]
fn window_set_focusable(window: tauri::Window, enabled: bool) -> Result<(), String> {
    window::set_focusable(&window, enabled)
}

#[tauri::command]
fn stealth_status(app: AppHandle) -> StealthStatus {
    window::status(&app)
}

#[tauri::command]
async fn secret_set(provider: String, value: String) -> Result<(), String> {
    secrets::set(&provider, &value)
}

#[tauri::command]
async fn secret_get(provider: String) -> Result<Option<String>, String> {
    secrets::get(&provider)
}

/// Presence check only: never returns the key to the webview.
#[tauri::command]
async fn secret_exists(provider: String) -> Result<bool, String> {
    Ok(secrets::get(&provider)?.is_some())
}

/// Dev-only: toggles hide/show, click-through and always-on-top on the overlay and reports
/// NOACTIVATE / TOOLWINDOW / display affinity after each step.
#[tauri::command]
async fn debug_window_self_test(app: AppHandle) -> Result<serde_json::Value, String> {
    #[cfg(all(windows, debug_assertions))]
    {
        let steps = window::self_test(&app).await?;
        serde_json::to_value(steps).map_err(|e| e.to_string())
    }
    #[cfg(not(all(windows, debug_assertions)))]
    {
        let _ = app;
        Err("debug_window_self_test is only available in Windows dev builds".into())
    }
}

/// Dev-only: raw mic callback stats (format, rate, channels, peak) plus what the B pipeline makes of them.
#[tauri::command]
async fn debug_audio_probe(mic_device_id: Option<String>, seconds: Option<f32>) -> Result<serde_json::Value, String> {
    #[cfg(debug_assertions)]
    {
        let secs = seconds.unwrap_or(3.0).clamp(0.5, 30.0);
        let stats = tauri::async_runtime::spawn_blocking(move || audio::capture::probe(mic_device_id.as_deref(), secs))
            .await
            .map_err(|e| e.to_string())??;
        serde_json::to_value(stats).map_err(|e| e.to_string())
    }
    #[cfg(not(debug_assertions))]
    {
        let _ = (mic_device_id, seconds);
        Err("debug_audio_probe is only available in dev builds".into())
    }
}

#[tauri::command]
async fn secret_delete(provider: String) -> Result<(), String> {
    secrets::delete(&provider)
}

fn migrations() -> Vec<tauri_plugin_sql::Migration> {
    vec![tauri_plugin_sql::Migration {
        version: 1,
        description: "init",
        sql: include_str!("../migrations/0001_init.sql"),
        kind: tauri_plugin_sql::MigrationKind::Up,
    }]
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Updater is not registered yet: it needs a signing pubkey and endpoints in tauri.conf.json (M5).
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            let _ = window::show_overlay(app);
        }))
        .plugin(tauri_plugin_sql::Builder::default().add_migrations(DB_URL, migrations()).build())
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_fs::init())
        // Must come after fs: restores the fs scope (files the user picked) across restarts.
        .plugin(tauri_plugin_persisted_scope::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(AudioState::default())
        .setup(|app| {
            for win in app.webview_windows().values().map(|w| w.as_ref().window()) {
                if let Err(e) = window::apply_stealth(&win) {
                    eprintln!("[window] stealth setup failed for {}: {e}", win.label());
                }
            }
            window::show_overlay(app.handle())?;
            window::emit_status(app.handle());
            Ok(())
        })
        // Re-apply to every page load: covers settings/history windows created at runtime from TypeScript.
        .on_page_load(|webview, payload| {
            if payload.event() == PageLoadEvent::Finished {
                let win = webview.window();
                if let Err(e) = window::apply_stealth(&win) {
                    eprintln!("[window] stealth setup failed for {}: {e}", win.label());
                }
                window::emit_status(webview.app_handle());
            }
        })
        .invoke_handler(tauri::generate_handler![
            ping,
            channel_test,
            audio_start,
            audio_stop,
            audio_list_devices,
            window_set_click_through,
            window_set_focusable,
            stealth_status,
            secret_set,
            secret_get,
            secret_delete,
            secret_exists,
            debug_window_self_test,
            debug_audio_probe,
        ])
        .build(tauri::generate_context!());

    match app {
        Ok(app) => app.run(|handle, event| {
            if let RunEvent::Exit = event {
                handle.state::<AudioState>().stop("user");
            }
        }),
        Err(e) => eprintln!("GhostPilot failed to start: {e}"),
    }
}
