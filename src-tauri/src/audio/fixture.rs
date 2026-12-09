//! Dev-only fixture mode (tech doc §11.2): stream A.wav and B.wav through the same Channel in real time.

use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use super::resample::{FrameChunker, MonoResampler, Policy, RawFrame, FRAME_SAMPLES};
use super::{Ctx, Speaker};

fn read_wav(path: &str) -> Result<Vec<RawFrame>, String> {
    let mut reader = hound::WavReader::open(path).map_err(|e| format!("{path}: {e}"))?;
    let spec = reader.spec();
    let samples: Vec<f32> = match spec.sample_format {
        hound::SampleFormat::Float => reader.samples::<f32>().collect::<Result<_, _>>(),
        hound::SampleFormat::Int => {
            let scale = 1.0 / (1i64 << (spec.bits_per_sample.saturating_sub(1))) as f32;
            reader.samples::<i32>().map(|s| s.map(|v| v as f32 * scale)).collect::<Result<_, _>>()
        }
    }
    .map_err(|e| format!("{path}: {e}"))?;
    let mut rs = MonoResampler::new(spec.sample_rate, spec.channels)?;
    let mut pcm = rs.process(&samples)?;
    // Flush the resampler tail with a little silence.
    pcm.extend(rs.process(&vec![0.0; spec.sample_rate as usize / 10 * usize::from(spec.channels)])?);
    let mut chunker = FrameChunker::new(0, Policy::FILE);
    let mut frames = chunker.push(&pcm);
    let rest = pcm.len() % FRAME_SAMPLES;
    if rest > 0 {
        frames.extend(chunker.push(&vec![0; FRAME_SAMPLES - rest]));
    }
    Ok(frames)
}

pub fn spawn(ctx: &Ctx, a: Option<String>, b: Option<String>) -> Result<JoinHandle<()>, String> {
    if a.is_none() && b.is_none() {
        return Err("fixture mode needs fixtureA and/or fixtureB".into());
    }
    let load = |p: Option<String>| p.map(|p| read_wav(&p)).transpose().map(Option::unwrap_or_default);
    let (fa, fb) = (load(a)?, load(b)?);
    let ctx = ctx.clone();
    thread::Builder::new()
        .name("audio-fixture".into())
        .spawn(move || {
            let start = Instant::now();
            let (mut ia, mut ib) = (fa.into_iter(), fb.into_iter());
            for i in 0u32.. {
                if ctx.stopped() {
                    return;
                }
                let (fa, fb) = (ia.next(), ib.next());
                if fa.is_none() && fb.is_none() {
                    break;
                }
                // 20 ms pacing against the start time so drift does not accumulate.
                let due = start + Duration::from_millis(20 * u64::from(i));
                if let Some(wait) = due.checked_duration_since(Instant::now()) {
                    thread::sleep(wait);
                }
                ctx.send(Speaker::A, fa.into_iter().collect());
                ctx.send(Speaker::B, fb.into_iter().collect());
            }
            ctx.finish("fixture-ended");
        })
        .map_err(|e| e.to_string())
}
