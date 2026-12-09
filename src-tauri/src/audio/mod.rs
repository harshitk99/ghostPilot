//! Audio capture -> 16 kHz mono 20 ms frames over a Tauri Channel (tech doc §9).
//! A = other people (system loopback), B = the user (mic).

pub mod capture;
#[cfg(debug_assertions)]
pub mod fixture;
pub mod resample;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Instant;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use resample::RawFrame;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Speaker {
    A,
    B,
}

impl Speaker {
    fn index(self) -> usize {
        match self {
            Speaker::A => 0,
            Speaker::B => 1,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AudioMode {
    Dual,
    Mic,
    System,
    Fixture,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioFrame {
    pub speaker: Speaker,
    pub seq: u64,
    pub t_ms: u64,
    pub pcm: Vec<i16>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDevice {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDevices {
    pub mics: Vec<AudioDevice>,
    pub default_output: String,
}

/// Where frames and events go: the Tauri Channel + app events in the app, a recorder in tests.
pub trait Sink: Send + Sync {
    /// false when the receiver is gone.
    fn frame(&self, frame: AudioFrame) -> bool;
    fn emit(&self, event: &str, payload: Value);
}

/// Shared by every thread of one `audio_start`.
#[derive(Clone)]
pub struct Ctx {
    sink: Arc<dyn Sink>,
    stop: Arc<AtomicBool>,
    /// Set by the device watcher: index 0 = default output changed (A), 1 = default input changed (B).
    restart: Arc<[AtomicBool; 2]>,
    start: Instant,
}

impl Ctx {
    fn new(sink: Arc<dyn Sink>) -> Self {
        Self {
            sink,
            stop: Arc::new(AtomicBool::new(false)),
            restart: Arc::new([AtomicBool::new(false), AtomicBool::new(false)]),
            start: Instant::now(),
        }
    }

    pub fn stopped(&self) -> bool {
        self.stop.load(Ordering::Relaxed)
    }

    pub fn elapsed_ms(&self) -> u64 {
        self.start.elapsed().as_millis() as u64
    }

    /// Send frames; a closed channel (webview gone) stops the capture.
    pub fn send(&self, speaker: Speaker, frames: Vec<RawFrame>) {
        for f in frames {
            if !self.sink.frame(AudioFrame { speaker, seq: f.seq, t_ms: f.t_ms, pcm: f.pcm }) {
                self.stop.store(true, Ordering::Relaxed);
                return;
            }
        }
    }

    pub fn error(&self, speaker: Option<Speaker>, message: impl Into<String>) {
        self.sink.emit("audio:error", json!({ "speaker": speaker, "message": message.into() }));
    }

    /// Stop every thread of this capture and tell the UI why (once).
    pub fn finish(&self, reason: &'static str) {
        if !self.stop.swap(true, Ordering::Relaxed) {
            self.sink.emit("audio:stopped", json!({ "reason": reason }));
        }
    }

    /// Emit `audio:device-changed` and ask the matching source to reopen on the new default device.
    pub fn device_changed(&self, speaker: Speaker) {
        let kind = if speaker == Speaker::A { "output" } else { "input" };
        self.restart[speaker.index()].store(true, Ordering::Relaxed);
        self.sink.emit("audio:device-changed", json!({ "kind": kind }));
    }

    pub fn take_restart(&self, speaker: Speaker) -> bool {
        self.restart[speaker.index()].swap(false, Ordering::Relaxed)
    }
}

pub struct StartArgs {
    pub mode: AudioMode,
    pub mic_device_id: Option<String>,
    pub fixture_a: Option<String>,
    pub fixture_b: Option<String>,
}

struct Capture {
    ctx: Ctx,
    threads: Vec<JoinHandle<()>>,
}

impl Capture {
    fn shutdown(self) {
        self.ctx.stop.store(true, Ordering::Relaxed);
        for t in self.threads {
            let _ = t.join();
        }
    }
}

#[derive(Default)]
pub struct AudioState(Mutex<Option<Capture>>);

impl AudioState {
    /// The lock is held across stop -> spawn -> store, so concurrent starts cannot leak threads.
    pub fn start(&self, args: StartArgs, sink: Arc<dyn Sink>) -> Result<(), String> {
        let mut guard = self.0.lock().map_err(|_| "audio state poisoned".to_string())?;
        // Starting twice stops the previous capture first.
        if let Some(prev) = guard.take() {
            prev.shutdown();
        }
        let ctx = Ctx::new(sink);
        let threads = match args.mode {
            AudioMode::Dual | AudioMode::Mic | AudioMode::System => {
                capture::spawn(&ctx, args.mode, args.mic_device_id.as_deref())?
            }
            #[cfg(debug_assertions)]
            AudioMode::Fixture => vec![fixture::spawn(&ctx, args.fixture_a, args.fixture_b)?],
            #[cfg(not(debug_assertions))]
            AudioMode::Fixture => {
                let _ = (args.fixture_a, args.fixture_b);
                return Err("fixture mode is only available in dev builds".into());
            }
        };
        *guard = Some(Capture { ctx, threads });
        Ok(())
    }

    pub fn stop(&self, reason: &'static str) {
        let Ok(mut guard) = self.0.lock() else { return };
        if let Some(c) = guard.take() {
            c.ctx.finish(reason);
            c.shutdown();
        }
    }

    #[cfg(test)]
    fn running(&self) -> bool {
        self.0.lock().map(|g| g.as_ref().is_some_and(|c| !c.ctx.stopped())).unwrap_or(false)
    }
}

/// Production sink: frames over the Tauri Channel, events through the app handle.
pub struct TauriSink {
    pub app: tauri::AppHandle,
    pub channel: tauri::ipc::Channel<AudioFrame>,
}

impl Sink for TauriSink {
    fn frame(&self, frame: AudioFrame) -> bool {
        self.channel.send(frame).is_ok()
    }

    fn emit(&self, event: &str, payload: Value) {
        use tauri::Emitter;
        let _ = self.app.emit(event, payload);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[derive(Default)]
    struct Recorder {
        frames: Mutex<Vec<AudioFrame>>,
        events: Mutex<Vec<(String, Value)>>,
    }

    impl Sink for Recorder {
        fn frame(&self, frame: AudioFrame) -> bool {
            self.frames.lock().map(|mut f| f.push(frame)).is_ok()
        }
        fn emit(&self, event: &str, payload: Value) {
            if let Ok(mut e) = self.events.lock() {
                e.push((event.to_string(), payload));
            }
        }
    }

    fn write_wav(path: &std::path::Path, seconds: f32) {
        let spec = hound::WavSpec { channels: 2, sample_rate: 48_000, bits_per_sample: 16, sample_format: hound::SampleFormat::Int };
        let mut w = hound::WavWriter::create(path, spec).expect("create wav");
        for _ in 0..(48_000.0 * seconds) as usize * 2 {
            w.write_sample(1000i16).expect("write");
        }
        w.finalize().expect("finalize");
    }

    fn fixture_args(a: &std::path::Path) -> StartArgs {
        StartArgs { mode: AudioMode::Fixture, mic_device_id: None, fixture_a: a.to_str().map(String::from), fixture_b: None }
    }

    #[test]
    fn fixture_runs_restarts_and_stops_cleanly() {
        let dir = std::env::temp_dir().join(format!("gp-audio-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("tmp dir");
        let long = dir.join("long.wav");
        let short = dir.join("short.wav");
        write_wav(&long, 5.0);
        write_wav(&short, 0.2);
        let state = AudioState::default();

        // Start a long fixture, then start again: the first capture is stopped and joined.
        let first = Arc::new(Recorder::default());
        state.start(fixture_args(&long), first.clone()).expect("start 1");
        std::thread::sleep(Duration::from_millis(100));
        let second = Arc::new(Recorder::default());
        state.start(fixture_args(&short), second.clone()).expect("start 2");
        let first_count = first.frames.lock().map(|f| f.len()).unwrap_or(0);
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(first.frames.lock().map(|f| f.len()).unwrap_or(0), first_count, "first capture is dead");

        // The short fixture ends by itself with exact 320-sample frames and a fixture-ended event.
        std::thread::sleep(Duration::from_millis(600));
        assert!(!state.running());
        let frames = second.frames.lock().expect("frames");
        assert!(frames.len() >= 10);
        assert!(frames.iter().all(|f| f.pcm.len() == 320 && f.speaker == Speaker::A));
        assert!(frames.iter().enumerate().all(|(i, f)| f.seq == i as u64 && f.t_ms == 20 * i as u64));
        let events = second.events.lock().expect("events");
        assert!(events.iter().any(|(e, p)| e == "audio:stopped" && p["reason"] == "fixture-ended"));
        drop((frames, events));

        // Stop is idempotent and a stopped state can start again.
        state.stop("user");
        state.stop("user");
        state.start(fixture_args(&long), Arc::new(Recorder::default())).expect("start 3");
        assert!(state.running());
        state.stop("user");
        assert!(!state.running());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
