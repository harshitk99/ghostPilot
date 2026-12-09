//! WASAPI capture through cpal: mic (B) and loopback of the default render device (A), one thread each.
//! cpal opens an input stream on an output device as WASAPI loopback.
//!
//! Each source keeps one FrameChunker for its whole life, so seq/tMs stay continuous when the stream is
//! reopened on a new default device; gaps are filled with silence by `FrameChunker::tick`.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, SampleFormat, SizedSample, StreamError};

use super::resample::{FrameChunker, MonoResampler, Policy};
use super::{AudioDevice, AudioDevices, AudioMode, Ctx, Speaker};

const DEVICE_POLL: Duration = Duration::from_secs(2);
/// Reopen attempts (500 ms apart) after a default device disappears before giving up.
const MAX_REOPEN: u32 = 10;
/// A drop burst is over after this long without drops; its total is then logged.
const DROP_BURST_END: Duration = Duration::from_secs(1);
/// A mic that delivers exact digital zeros this long is reported once (wrong or virtual default device).
const MIC_SILENCE_WARN: Duration = Duration::from_secs(5);

fn device_name(d: &cpal::Device) -> String {
    d.name().unwrap_or_else(|_| "Unknown device".into())
}

pub fn list_devices() -> Result<AudioDevices, String> {
    let host = cpal::default_host();
    let mics = host
        .input_devices()
        .map_err(|e| e.to_string())?
        .map(|d| {
            let name = device_name(&d);
            // cpal 0.15 has no stable device id; the name is unique per endpoint on WASAPI.
            AudioDevice { id: name.clone(), name }
        })
        .collect();
    let default_output = host.default_output_device().map(|d| device_name(&d)).unwrap_or_default();
    Ok(AudioDevices { mics, default_output })
}

/// Which device a source captures from.
#[derive(Clone)]
enum Source {
    /// Loopback of the default output device (A). Follows default changes.
    Loopback,
    /// Default microphone (B). Follows default changes.
    DefaultMic,
    /// A microphone picked by name (B). Does not follow default changes.
    NamedMic(String),
}

impl Source {
    fn follows_default(&self) -> bool {
        !matches!(self, Source::NamedMic(_))
    }

    fn open(&self) -> Result<cpal::Device, String> {
        let host = cpal::default_host();
        match self {
            Source::Loopback => host.default_output_device().ok_or_else(|| "no default output device".into()),
            Source::DefaultMic => host.default_input_device().ok_or_else(|| "no default microphone".into()),
            Source::NamedMic(id) => host
                .input_devices()
                .map_err(|e| e.to_string())?
                .find(|d| device_name(d) == *id)
                .ok_or_else(|| format!("microphone not found: {id}")),
        }
    }
}

pub fn spawn(ctx: &Ctx, mode: AudioMode, mic_id: Option<&str>) -> Result<Vec<JoinHandle<()>>, String> {
    let mut sources = Vec::new();
    if matches!(mode, AudioMode::Dual | AudioMode::System) {
        sources.push((Speaker::A, Source::Loopback));
    }
    if matches!(mode, AudioMode::Dual | AudioMode::Mic) {
        sources.push((Speaker::B, mic_id.map_or(Source::DefaultMic, |id| Source::NamedMic(id.to_string()))));
    }
    // Fail fast in audio_start when a device is missing.
    for (_, src) in &sources {
        src.open()?;
    }
    let mut threads = Vec::new();
    for (speaker, src) in sources {
        let ctx = ctx.clone();
        let t = thread::Builder::new()
            .name(format!("audio-{speaker:?}"))
            .spawn(move || {
                if let Err(e) = run_source(&ctx, speaker, &src) {
                    ctx.error(Some(speaker), e);
                    ctx.finish("error");
                }
            })
            .map_err(|e| e.to_string())?;
        threads.push(t);
    }
    let watch_ctx = ctx.clone();
    threads.push(
        thread::Builder::new()
            .name("audio-devices".into())
            .spawn(move || watch_devices(&watch_ctx))
            .map_err(|e| e.to_string())?,
    );
    Ok(threads)
}

/// Why one stream run ended.
enum End {
    Stopped,
    /// Default device changed: reopen.
    Restart,
    /// Device disappeared.
    Lost,
}

fn run_source(ctx: &Ctx, speaker: Speaker, src: &Source) -> Result<(), String> {
    let policy = if matches!(src, Source::Loopback) { Policy::LOOPBACK } else { Policy::MIC };
    let mut chunker = FrameChunker::new(ctx.elapsed_ms(), policy);
    let mut failures = 0u32;
    while !ctx.stopped() {
        let run = src.open().and_then(|device| stream_until(ctx, speaker, src, &device, &mut chunker));
        match run {
            Ok(End::Stopped) => break,
            Ok(End::Restart) => failures = 0,
            Ok(End::Lost) | Err(_) if src.follows_default() && failures < MAX_REOPEN => {
                // Wait for Windows to settle on a new default device, keeping tMs on the wall clock.
                failures += 1;
                thread::sleep(Duration::from_millis(500));
                ctx.send(speaker, chunker.tick(ctx.elapsed_ms()));
            }
            Ok(End::Lost) => {
                ctx.error(Some(speaker), "audio device was disconnected");
                ctx.finish("device-lost");
                break;
            }
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

fn build_stream<T>(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    tx: mpsc::SyncSender<Vec<f32>>,
    pool: mpsc::Receiver<Vec<f32>>,
    dropped: Arc<AtomicU64>,
    etx: mpsc::Sender<StreamError>,
) -> Result<cpal::Stream, String>
where
    T: SizedSample,
    f32: FromSample<T>,
{
    device
        .build_input_stream(
            config,
            move |data: &[T], _: &cpal::InputCallbackInfo| {
                // Reuse a buffer handed back by the worker; never block the audio callback.
                let mut buf = pool.try_recv().unwrap_or_default();
                buf.clear();
                buf.extend(data.iter().map(|&s| <f32 as FromSample<T>>::from_sample_(s)));
                if tx.try_send(buf).is_err() {
                    dropped.fetch_add(1, Ordering::Relaxed);
                }
            },
            move |e| {
                let _ = etx.send(e);
            },
            None,
        )
        .map_err(|e| e.to_string())
}

fn stream_until(
    ctx: &Ctx,
    speaker: Speaker,
    src: &Source,
    device: &cpal::Device,
    chunker: &mut FrameChunker,
) -> Result<End, String> {
    let loopback = matches!(src, Source::Loopback);
    let supported =
        if loopback { device.default_output_config() } else { device.default_input_config() }.map_err(|e| e.to_string())?;
    let config = supported.config();
    let (tx, rx) = mpsc::sync_channel::<Vec<f32>>(64);
    let (pool_tx, pool_rx) = mpsc::channel::<Vec<f32>>();
    let (etx, erx) = mpsc::channel::<StreamError>();
    let dropped = Arc::new(AtomicU64::new(0));
    let d = dropped.clone();
    let stream = match supported.sample_format() {
        SampleFormat::F32 => build_stream::<f32>(device, &config, tx, pool_rx, d, etx),
        SampleFormat::I16 => build_stream::<i16>(device, &config, tx, pool_rx, d, etx),
        SampleFormat::U16 => build_stream::<u16>(device, &config, tx, pool_rx, d, etx),
        SampleFormat::I32 => build_stream::<i32>(device, &config, tx, pool_rx, d, etx),
        other => Err(format!("unsupported sample format {other}")),
    }?;
    stream.play().map_err(|e| e.to_string())?;
    // A restart request raised before this stream opened is already satisfied.
    ctx.take_restart(speaker);

    let mut resampler = MonoResampler::new(config.sample_rate.0, config.channels)?;
    let mut burst: Option<(u64, Instant)> = None; // (dropped in this burst, last drop)
    let mut zeros_since: Option<Instant> = None;
    let mut warned_zeros = loopback;
    let end = loop {
        if ctx.stopped() {
            break End::Stopped;
        }
        if src.follows_default() && ctx.take_restart(speaker) {
            break End::Restart;
        }
        match erx.try_recv() {
            Ok(StreamError::DeviceNotAvailable) => break End::Lost,
            Ok(e) => return Err(e.to_string()),
            Err(_) => {}
        }
        // Dropped blocks: one audio:error per burst, the total is logged when the burst ends.
        let n = dropped.swap(0, Ordering::Relaxed);
        if n > 0 {
            match burst.as_mut() {
                Some((total, last)) => {
                    *total += n;
                    *last = Instant::now();
                }
                None => {
                    ctx.error(Some(speaker), "audio processing fell behind; some audio was dropped");
                    burst = Some((n, Instant::now()));
                }
            }
        } else if let Some((total, last)) = burst {
            if last.elapsed() > DROP_BURST_END {
                eprintln!("[audio] {speaker:?}: dropped {total} capture blocks");
                burst = None;
            }
        }
        match rx.recv_timeout(Duration::from_millis(50)) {
            Ok(block) => {
                if !warned_zeros {
                    if block.iter().any(|&x| x != 0.0) {
                        zeros_since = None;
                    } else if zeros_since.get_or_insert_with(Instant::now).elapsed() > MIC_SILENCE_WARN {
                        warned_zeros = true;
                        let name = device_name(device);
                        ctx.error(Some(speaker), format!("Microphone \"{name}\" is muted or sending digital silence. Unmute it, or pick another mic in settings."));
                    }
                }
                let pcm = resampler.process(&block)?;
                let _ = pool_tx.send(block);
                ctx.send(speaker, chunker.push_at(&pcm, ctx.elapsed_ms()));
            }
            // Loopback silence (nothing playing) is padded; a mic is only padded after a long stall.
            Err(RecvTimeoutError::Timeout) => ctx.send(speaker, chunker.tick(ctx.elapsed_ms())),
            Err(RecvTimeoutError::Disconnected) => break End::Lost,
        }
    };
    drop(stream);
    Ok(end)
}

/// Poll the default devices every 2 s; on a change tell the UI and reopen the affected source.
fn watch_devices(ctx: &Ctx) {
    let host = cpal::default_host();
    let current = |h: &cpal::Host| {
        (h.default_input_device().map(|d| device_name(&d)), h.default_output_device().map(|d| device_name(&d)))
    };
    let (mut last_in, mut last_out) = current(&host);
    let tick = Duration::from_millis(100);
    let mut waited = Duration::ZERO;
    while !ctx.stopped() {
        thread::sleep(tick);
        waited += tick;
        if waited < DEVICE_POLL {
            continue;
        }
        waited = Duration::ZERO;
        let (now_in, now_out) = current(&host);
        if now_in != last_in {
            ctx.device_changed(Speaker::B);
            last_in = now_in;
        }
        if now_out != last_out {
            ctx.device_changed(Speaker::A);
            last_out = now_out;
        }
    }
}

/// Raw mic stats for diagnosis (dev-only `debug_audio_probe`), measured before resampling and padding.
#[cfg(debug_assertions)]
#[derive(Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeStats {
    pub device: String,
    pub sample_format: String,
    pub sample_rate: u32,
    pub channels: u16,
    pub callbacks: u64,
    pub total_samples: u64,
    pub raw_peak: f32,
    /// Peak per channel, to spot a mic array whose signal sits on some channels only.
    pub channel_peaks: Vec<f32>,
    /// Output of the real B pipeline (resample + chunker) over the same audio.
    pub frames: u64,
    pub out_peak: i16,
    pub padded_samples: u64,
    /// Windows endpoint mute / input level (0..1) of the probed device, if found.
    pub endpoint_muted: Option<bool>,
    pub endpoint_level: Option<f32>,
}

#[cfg(debug_assertions)]
pub fn probe(mic_id: Option<&str>, seconds: f32) -> Result<ProbeStats, String> {
    let src = mic_id.map_or(Source::DefaultMic, |id| Source::NamedMic(id.to_string()));
    let device = src.open()?;
    let supported = device.default_input_config().map_err(|e| e.to_string())?;
    let config = supported.config();
    let (tx, rx) = mpsc::sync_channel::<Vec<f32>>(1024);
    let (_pool_tx, pool_rx) = mpsc::channel::<Vec<f32>>();
    let (etx, erx) = mpsc::channel::<StreamError>();
    let dropped = Arc::new(AtomicU64::new(0));
    let d = dropped.clone();
    let stream = match supported.sample_format() {
        SampleFormat::F32 => build_stream::<f32>(&device, &config, tx, pool_rx, d, etx),
        SampleFormat::I16 => build_stream::<i16>(&device, &config, tx, pool_rx, d, etx),
        SampleFormat::U16 => build_stream::<u16>(&device, &config, tx, pool_rx, d, etx),
        SampleFormat::I32 => build_stream::<i32>(&device, &config, tx, pool_rx, d, etx),
        other => Err(format!("unsupported sample format {other}")),
    }?;
    stream.play().map_err(|e| e.to_string())?;
    let ch = usize::from(config.channels.max(1));
    let mut s = ProbeStats {
        device: device_name(&device),
        sample_format: supported.sample_format().to_string(),
        sample_rate: config.sample_rate.0,
        channels: config.channels,
        channel_peaks: vec![0.0; ch],
        ..Default::default()
    };
    let mut resampler = MonoResampler::new(config.sample_rate.0, config.channels)?;
    let start = Instant::now();
    let mut chunker = FrameChunker::new(0, Policy::MIC);
    let until = start + Duration::from_secs_f32(seconds);
    while Instant::now() < until {
        if let Ok(e) = erx.try_recv() {
            return Err(e.to_string());
        }
        let now = start.elapsed().as_millis() as u64;
        match rx.recv_timeout(Duration::from_millis(50)) {
            Ok(block) => {
                s.callbacks += 1;
                s.total_samples += block.len() as u64;
                for (i, v) in block.iter().enumerate() {
                    let a = v.abs();
                    s.raw_peak = s.raw_peak.max(a);
                    s.channel_peaks[i % ch] = s.channel_peaks[i % ch].max(a);
                }
                let pcm = resampler.process(&block)?;
                let frames = chunker.push_at(&pcm, now);
                s.frames += frames.len() as u64;
                s.out_peak = frames.iter().flat_map(|f| f.pcm.iter()).fold(s.out_peak, |m, &x| m.max(x.saturating_abs()));
            }
            Err(_) => {
                s.frames += chunker.tick(now).len() as u64;
            }
        }
    }
    s.padded_samples = chunker.padded_samples();
    #[cfg(windows)]
    if let Some((muted, level)) = endpoint_volume(&s.device) {
        s.endpoint_muted = Some(muted);
        s.endpoint_level = Some(level);
    }
    drop(stream);
    Ok(s)
}

/// Mute state and level of the active capture endpoint with this friendly name.
#[cfg(all(windows, debug_assertions))]
fn endpoint_volume(name: &str) -> Option<(bool, f32)> {
    use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
    use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
    use windows::Win32::Media::Audio::{eCapture, IMMDeviceEnumerator, MMDeviceEnumerator, DEVICE_STATE_ACTIVE};
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_ALL, COINIT_MULTITHREADED, STGM_READ};
    // SAFETY: plain COM calls on this thread; every interface is released on drop.
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let en: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ok()?;
        let list = en.EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE).ok()?;
        for i in 0..list.GetCount().ok()? {
            let dev = list.Item(i).ok()?;
            let props = dev.OpenPropertyStore(STGM_READ).ok()?;
            if props.GetValue(&PKEY_Device_FriendlyName).ok()?.to_string() == name {
                let vol: IAudioEndpointVolume = dev.Activate(CLSCTX_ALL, None).ok()?;
                return Some((vol.GetMute().ok()?.as_bool(), vol.GetMasterVolumeLevelScalar().ok()?));
            }
        }
        None
    }
}

#[cfg(all(test, debug_assertions))]
mod tests {
    /// Real-hardware probe: cargo test probe_default_mic -- --ignored --nocapture
    #[test]
    #[ignore]
    fn probe_default_mic() {
        let id = std::env::var("GP_MIC").ok();
        println!("{:#?}", super::probe(id.as_deref(), 3.0));
    }
}
