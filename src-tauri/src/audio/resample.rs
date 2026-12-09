//! Downmix to mono, resample to 16 kHz with rubato, convert f32 -> i16, and cut 20 ms frames.

use rubato::{FftFixedInOut, Resampler};

pub const OUT_RATE: usize = 16_000;
/// 20 ms at 16 kHz.
pub const FRAME_SAMPLES: usize = 320;

/// Per-channel mono weights. 5.1/7.1 (FL FR FC LFE ...): the centre carries the dialogue, so it is kept
/// at full level, fronts at half, surrounds at a quarter, LFE dropped. Output is clamped on conversion.
pub fn downmix_weights(channels: usize) -> Vec<f32> {
    match channels {
        0 | 1 => vec![1.0],
        c if c >= 6 => {
            let mut w = vec![0.25; c];
            w[0] = 0.5;
            w[1] = 0.5;
            w[2] = 1.0;
            w[3] = 0.0;
            w
        }
        c => vec![1.0 / c as f32; c],
    }
}

/// Streaming converter: interleaved f32 at any rate / channel count in, 16 kHz mono i16 out.
pub struct MonoResampler {
    weights: Vec<f32>,
    inner: Option<FftFixedInOut<f32>>,
    pending: Vec<f32>,
}

impl MonoResampler {
    pub fn new(in_rate: u32, channels: u16) -> Result<Self, String> {
        let channels = usize::from(channels.max(1));
        let in_rate = in_rate as usize;
        let inner = if in_rate == OUT_RATE {
            None
        } else {
            // ~10 ms chunks keep latency low.
            Some(FftFixedInOut::new(in_rate, OUT_RATE, (in_rate / 100).max(1), 1).map_err(|e| e.to_string())?)
        };
        Ok(Self { weights: downmix_weights(channels), inner, pending: Vec::new() })
    }

    /// Feed interleaved samples; returns whatever 16 kHz mono output is ready.
    pub fn process(&mut self, interleaved: &[f32]) -> Result<Vec<i16>, String> {
        self.pending
            .extend(interleaved.chunks_exact(self.weights.len()).map(|f| f.iter().zip(&self.weights).map(|(s, w)| s * w).sum::<f32>()));
        let Some(rs) = self.inner.as_mut() else {
            return Ok(self.pending.drain(..).map(to_i16).collect());
        };
        let mut out = Vec::new();
        loop {
            let need = rs.input_frames_next();
            if self.pending.len() < need {
                break;
            }
            let chunk: Vec<f32> = self.pending.drain(..need).collect();
            let res = rs.process(&[chunk], None).map_err(|e| e.to_string())?;
            if let Some(ch) = res.first() {
                out.extend(ch.iter().copied().map(to_i16));
            }
        }
        Ok(out)
    }
}

fn to_i16(s: f32) -> i16 {
    (s.clamp(-1.0, 1.0) * i16::MAX as f32).round() as i16
}

/// One finished 20 ms frame.
#[derive(Debug, PartialEq)]
pub struct RawFrame {
    pub seq: u64,
    pub t_ms: u64,
    pub pcm: Vec<i16>,
}

/// How a live source is kept on the wall clock.
#[derive(Debug, Clone, Copy)]
pub struct Policy {
    /// Pad silence only after the source has delivered nothing for this long.
    pub pad_after_idle_ms: u64,
}

impl Policy {
    /// WASAPI loopback delivers nothing while nothing plays: fill that with silence quickly.
    pub const LOOPBACK: Policy = Policy { pad_after_idle_ms: 100 };
    /// A mic always delivers; short stalls are just scheduling. Only a long stall is filled.
    pub const MIC: Policy = Policy { pad_after_idle_ms: 1000 };
    /// Files/tests: never pad.
    pub const FILE: Policy = Policy { pad_after_idle_ms: u64::MAX };
}

/// Padding stops this far behind now, leaving room for audio already in flight.
const PAD_MARGIN_MS: u64 = 20;
/// Drift below this is normal capture latency and is left alone.
pub const DRIFT_DEAD_BAND_MS: f64 = 150.0;
/// Larger drift is corrected by moving tMs at most this fast; samples are never dropped.
pub const SLEW_MS_PER_S: f64 = 5.0;

/// Cuts a 16 kHz stream into exactly 320-sample frames, carrying the remainder to the next push.
/// `t_ms` of a frame = base + drift offset + samples emitted before it / 16.
pub struct FrameChunker {
    buf: Vec<i16>,
    seq: u64,
    emitted: u64,
    base_ms: u64,
    offset_ms: f64,
    policy: Policy,
    last_data_ms: u64,
    last_tick_ms: u64,
    padded: u64,
}

impl FrameChunker {
    pub fn new(base_ms: u64, policy: Policy) -> Self {
        Self {
            buf: Vec::with_capacity(FRAME_SAMPLES * 4),
            seq: 0,
            emitted: 0,
            base_ms,
            offset_ms: 0.0,
            policy,
            last_data_ms: base_ms,
            last_tick_ms: base_ms,
            padded: 0,
        }
    }

    fn timeline_ms(&self) -> f64 {
        self.base_ms as f64 + self.offset_ms + (self.emitted + self.buf.len() as u64) as f64 * 1000.0 / OUT_RATE as f64
    }

    /// End of the audio pushed so far on this source's timeline, in ms.
    #[cfg(test)]
    pub fn produced_ms(&self) -> u64 {
        self.timeline_ms().max(0.0).round() as u64
    }

    #[cfg(debug_assertions)]
    pub fn padded_samples(&self) -> u64 {
        self.padded
    }

    /// Real audio that arrived at `now_ms`.
    pub fn push_at(&mut self, samples: &[i16], now_ms: u64) -> Vec<RawFrame> {
        self.last_data_ms = now_ms;
        let frames = self.push(samples);
        self.slew(now_ms);
        frames
    }

    /// Called when no audio arrived: pads silence once the source has been idle long enough.
    pub fn tick(&mut self, now_ms: u64) -> Vec<RawFrame> {
        // No slew here: while a source is idle the apparent drift is not clock skew.
        let mut frames = Vec::new();
        if now_ms.saturating_sub(self.last_data_ms) > self.policy.pad_after_idle_ms {
            let behind = now_ms.saturating_sub(PAD_MARGIN_MS) as f64 - self.timeline_ms();
            if behind >= 1.0 {
                let n = (behind * OUT_RATE as f64 / 1000.0) as usize;
                self.padded += n as u64;
                frames = self.push(&vec![0i16; n]);
            }
        }
        self.last_tick_ms = now_ms;
        frames
    }

    /// Move tMs slowly toward the wall clock when drift leaves the dead band (device clock skew).
    fn slew(&mut self, now_ms: u64) {
        let dt = now_ms.saturating_sub(self.last_tick_ms) as f64 / 1000.0;
        self.last_tick_ms = now_ms;
        let drift = now_ms as f64 - self.timeline_ms(); // > 0: behind the wall clock
        let excess = drift.abs() - DRIFT_DEAD_BAND_MS;
        if excess > 0.0 {
            self.offset_ms += (SLEW_MS_PER_S * dt).min(excess) * drift.signum();
        }
    }

    /// Append samples without touching the clock (files, padding).
    pub fn push(&mut self, samples: &[i16]) -> Vec<RawFrame> {
        self.buf.extend_from_slice(samples);
        let n = self.buf.len() / FRAME_SAMPLES;
        let mut frames = Vec::with_capacity(n);
        for chunk in self.buf.as_chunks::<FRAME_SAMPLES>().0 {
            let t = self.base_ms as f64 + self.offset_ms + self.emitted as f64 * 1000.0 / OUT_RATE as f64;
            frames.push(RawFrame { seq: self.seq, t_ms: t.max(0.0).round() as u64, pcm: chunk.to_vec() });
            self.seq += 1;
            self.emitted += FRAME_SAMPLES as u64;
        }
        self.buf.drain(..n * FRAME_SAMPLES);
        frames
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resamples_48k_stereo_f32_to_16k_mono_i16() {
        let mut rs = MonoResampler::new(48_000, 2).expect("resampler");
        // 1 s of a 440 Hz tone, same on both channels, fed in 10 ms blocks like a capture callback.
        let tone: Vec<f32> = (0..48_000)
            .flat_map(|i| {
                let v = 0.5 * (2.0 * std::f32::consts::PI * 440.0 * i as f32 / 48_000.0).sin();
                [v, v]
            })
            .collect();
        let mut out: Vec<i16> = Vec::new();
        for block in tone.chunks(960) {
            out.extend(rs.process(block).expect("process"));
        }
        assert_eq!(out.len(), 16_000, "1 s in -> 16000 mono samples out");
        let peak = out.iter().map(|s| s.unsigned_abs()).max().unwrap_or(0);
        assert!(peak > 14_000 && peak < 18_000, "amplitude kept near 0.5 full scale, got {peak}");
    }

    #[test]
    fn passthrough_at_16k_downmixes_and_converts() {
        let mut rs = MonoResampler::new(16_000, 2).expect("resampler");
        let out = rs.process(&[1.0, 0.0, -2.0, -2.0]).expect("process");
        assert_eq!(out, vec![16_384, -32_767]);
    }

    #[test]
    fn resamples_44k1_stereo() {
        let mut rs = MonoResampler::new(44_100, 2).expect("resampler");
        let mut out = Vec::new();
        for block in vec![0.25f32; 44_100 * 2].chunks(882) {
            out.extend(rs.process(block).expect("process"));
        }
        assert_eq!(out.len(), 16_000);
    }

    #[test]
    fn surround_downmix_keeps_centre_and_drops_lfe() {
        // 5.1 frame: only centre (index 2) and LFE (index 3) carry signal.
        let mut rs = MonoResampler::new(16_000, 6).expect("resampler");
        let out = rs.process(&[0.0, 0.0, 0.5, 0.9, 0.0, 0.0]).expect("process");
        assert_eq!(out, vec![16_384]);
        assert_eq!(downmix_weights(8).len(), 8);
        let quad = MonoResampler::new(16_000, 4).expect("resampler").process(&[1.0; 4]).expect("process");
        assert_eq!(quad, vec![i16::MAX]);
    }

    /// Feed 10 ms blocks (160 samples) of value `v` arriving at `at` ms; ticks every 10 ms when idle.
    fn run(c: &mut FrameChunker, from: u64, to: u64, data: bool, v: i16) -> Vec<RawFrame> {
        let mut out = Vec::new();
        let mut t = from;
        while t < to {
            t += 10;
            out.extend(if data { c.push_at(&[v; 160], t) } else { c.tick(t) });
        }
        out
    }

    #[test]
    fn loopback_does_not_pad_while_audio_flows() {
        let mut c = FrameChunker::new(0, Policy::LOOPBACK);
        let f = run(&mut c, 0, 4000, true, 5);
        assert_eq!(f.len(), 200, "4 s of real audio = 200 frames, no padding");
        assert_eq!(c.padded_samples(), 0);
    }

    #[test]
    fn loopback_stall_then_burst_keeps_every_sample() {
        let mut c = FrameChunker::new(0, Policy::LOOPBACK);
        let mut f = run(&mut c, 0, 500, true, 5);
        f.extend(run(&mut c, 500, 800, false, 0)); // nothing plays: padded with silence
        assert!(c.padded_samples() > 0);
        let padded = c.padded_samples();
        // A late 300 ms burst arrives at once: nothing is dropped, the timeline is ahead and slews back.
        f.extend(c.push_at(&[7; 4800], 810));
        let real7 = f.iter().flat_map(|x| x.pcm.iter()).filter(|&&s| s == 7).count();
        let buffered = c.produced_ms() - f.len() as u64 * 20;
        assert_eq!(real7 as u64 + buffered * 16, 4800, "every burst sample kept");
        assert_eq!(f.len() as u64 * 320 + buffered * 16, 8000 + padded + 4800);
        assert!(f.windows(2).all(|w| w[1].seq == w[0].seq + 1 && w[1].t_ms > w[0].t_ms));
        let before = c.produced_ms();
        run(&mut c, 810, 60_810, true, 5);
        let drift_after = c.produced_ms() as i64 - 60_810;
        assert!(before > 810 + 150 && drift_after.abs() <= 151, "drift slewed back into the dead band: {drift_after}");
    }

    #[test]
    fn mic_short_stall_then_burst_is_not_padded_or_trimmed() {
        let mut c = FrameChunker::new(0, Policy::MIC);
        let mut f = run(&mut c, 0, 1000, true, 3);
        f.extend(run(&mut c, 1000, 1300, false, 0)); // 300 ms scheduling stall
        assert_eq!(c.padded_samples(), 0, "no padding on a short mic stall");
        f.extend(c.push_at(&[3; 4800], 1310)); // the delayed audio arrives in one go
        f.extend(run(&mut c, 1310, 2000, true, 3));
        assert!(f.iter().all(|x| x.pcm.iter().all(|&s| s == 3)), "all real audio, no silence");
        assert_eq!(f.len(), (16_000 + 4800 + 69 * 160) / 320);
        assert!(f.windows(2).all(|w| w[1].t_ms - w[0].t_ms == 20), "tMs continuous within the dead band");
    }

    #[test]
    fn mic_long_stall_is_padded() {
        let mut c = FrameChunker::new(0, Policy::MIC);
        run(&mut c, 0, 500, true, 3);
        run(&mut c, 500, 2500, false, 0);
        assert!(c.padded_samples() > 0);
        assert!(c.produced_ms() >= 2400);
    }

    #[test]
    fn slow_device_clock_is_slewed_not_dropped() {
        // Device clock 0.0625 % slow: 1599 samples per 100 ms instead of 1600 (375 ms over 10 min uncorrected).
        let mut c = FrameChunker::new(0, Policy::MIC);
        let mut total = 0u64;
        let mut t = 0;
        while t < 600_000 {
            t += 100;
            c.push_at(&[1; 1599], t);
            total += 1599;
        }
        assert_eq!(c.padded_samples(), 0);
        let drift = 600_000i64 - c.produced_ms() as i64;
        assert!(drift.abs() < 200, "10 min with a skewed clock stays within ~dead band: {drift}");
        assert_eq!((c.produced_ms() as f64 - c.offset_ms).round() as u64, total * 1000 / 16_000);
    }

    #[test]
    fn chunker_emits_exact_frames_and_carries_remainder() {
        let mut c = FrameChunker::new(100, Policy::FILE);
        assert!(c.push(&[1; 300]).is_empty());
        let f = c.push(&[2; 500]); // 800 buffered -> 2 frames, 160 left
        assert_eq!(f.len(), 2);
        assert!(f.iter().all(|fr| fr.pcm.len() == FRAME_SAMPLES));
        assert_eq!((f[0].seq, f[0].t_ms), (0, 100));
        assert_eq!((f[1].seq, f[1].t_ms), (1, 120));
        assert_eq!(&f[0].pcm[298..302], &[1, 1, 2, 2]);
        let f = c.push(&[3; 160]); // remainder 160 + 160 = 1 frame
        assert_eq!(f.len(), 1);
        assert_eq!((f[0].seq, f[0].t_ms), (2, 140));
        assert_eq!(f[0].pcm[0], 2);
        assert_eq!(f[0].pcm[319], 3);
        assert_eq!(c.produced_ms(), 160);
    }
}
