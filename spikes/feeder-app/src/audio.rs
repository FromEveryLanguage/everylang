//! One channel of one chosen device -> 10 ms mono frames -> a LiveKit source.
//! cpal rather than the SDK's `PlatformAudio`, which cannot pick a channel.
use std::{str::FromStr, time::{Duration, Instant}};

use anyhow::{Context, Result, bail};
use cpal::{DeviceId, SampleFormat, traits::{DeviceTrait, HostTrait, StreamTrait}};
use livekit::webrtc::{audio_frame::AudioFrame, audio_source::native::NativeAudioSource};
use tokio::sync::mpsc;

pub fn list() -> Result<()> {
    for d in cpal::default_host().input_devices()? {
        let c = d.default_input_config();
        println!("{}\n    id {}\n    {}", d.description()?.name(), d.id()?,
            c.map(|c| format!("{} ch, {} Hz, {:?}", c.channels(), c.sample_rate(), c.sample_format())).unwrap_or_else(|e| e.to_string()));
    }
    Ok(())
}

pub struct Capture { _stream: cpal::Stream, pub rate: u32, samples: rtrb::Consumer<f32>, errors: mpsc::UnboundedReceiver<cpal::Error> }

/// Open `id` and pull `channel` (0-based). Never falls back to another device or channel:
/// publishing the wrong microphone is worse than publishing nothing.
pub fn open(id: &str, channel: usize) -> Result<Capture> {
    let device = cpal::default_host().device_by_id(&DeviceId::from_str(id)?).context("device not connected")?;
    let config = device.default_input_config()?;
    let (channels, rate) = (config.channels() as usize, config.sample_rate());
    if channel >= channels { bail!("channel {} requested but the device has only {channels}", channel + 1); }

    // The callback runs on the OS audio thread: no allocation, no locks, just a ring.
    let (mut tx, samples) = rtrb::RingBuffer::<f32>::new(rate as usize);
    let (err_tx, errors) = mpsc::unbounded_channel();
    macro_rules! build { ($t:ty) => { device.build_input_stream(config.config(),
        move |data: &[$t], _: &_| for f in data.chunks_exact(channels) { let _ = tx.push(cpal::Sample::to_sample::<f32>(f[channel])); },
        move |e| { let _ = err_tx.send(e); }, None)? } }
    let stream = match config.sample_format() {
        SampleFormat::F32 => build!(f32),
        SampleFormat::I16 => build!(i16),
        SampleFormat::I32 => build!(i32),
        other => bail!("unhandled sample format {other:?}"),
    };
    stream.play()?;
    Ok(Capture { _stream: stream, rate, samples, errors })
}

impl Capture {
    /// Pump until capture dies, and say why. `level` gets an RMS about ten times a second.
    /// The stall check is the point: a device can stop calling back without reporting an error.
    pub async fn pump(&mut self, sink: Option<&NativeAudioSource>, mut level: impl FnMut(f32)) -> String {
        let n = (self.rate / 100) as usize;
        let mut tick = tokio::time::interval(Duration::from_millis(5));
        let (mut last, mut acc, mut count) = (Instant::now(), 0f32, 0);
        loop {
            tokio::select! {
                Some(e) = self.errors.recv() => match e.kind() {
                    cpal::ErrorKind::Xrun | cpal::ErrorKind::RealtimeDenied => log::warn!("capture: {e}"),
                    kind => return format!("{kind:?}: {e}"),
                },
                _ = tick.tick() => {}
            }
            while self.samples.slots() >= n {
                last = Instant::now();
                let data: Vec<i16> = self.samples.read_chunk(n).unwrap().into_iter()
                    .map(|s| { acc += s * s; (s.clamp(-1.0, 1.0) * i16::MAX as f32) as i16 }).collect();
                count += n;
                if let Some(s) = sink {
                    let _ = s.capture_frame(&AudioFrame { data: data.into(), sample_rate: self.rate, num_channels: 1, samples_per_channel: n as u32 }).await;
                }
                if count >= n * 10 { level((acc / count as f32).sqrt()); (acc, count) = (0.0, 0); }
            }
            if last.elapsed() > Duration::from_secs(2) { return "stalled: no samples for 2s".into(); }
        }
    }
}

/// Capture with reopen, printing what happens. For unplug tests.
pub async fn watch(id: &str, channel: usize) -> Result<()> {
    let t0 = Instant::now();
    let mut last_error = String::new();
    loop {
        let why = match open(id, channel) {
            Ok(mut c) => {
                println!("{:6.1}s open at {} Hz", t0.elapsed().as_secs_f32(), c.rate);
                last_error.clear();
                let mut k = 0;
                c.pump(None, |rms| { k += 1; if k % 10 == 0 { println!("{:6.1}s rms {rms:.4}", t0.elapsed().as_secs_f32()); } }).await
            }
            Err(e) => format!("{e:#}"),
        };
        if why != last_error { println!("{:6.1}s capture down: {why}", t0.elapsed().as_secs_f32()); last_error = why; }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

/// Play a tone on ONE channel of a loopback device (BlackHole, VB-CABLE).
pub fn play_tone(id: &str, channel: usize) -> Result<cpal::Stream> {
    let device = cpal::default_host().device_by_id(&DeviceId::from_str(id)?).context("no such device")?;
    let config = device.default_output_config()?;
    let (channels, rate) = (config.channels() as usize, config.sample_rate() as f32);
    let mut t = 0f32;
    let out = device.build_output_stream(config.config(), move |data: &mut [f32], _: &_| {
        for f in data.chunks_exact_mut(channels) {
            f.fill(0.0);
            f[channel] = (t * 440.0 * std::f32::consts::TAU / rate).sin() * 0.25;
            t = (t + 1.0) % rate;
        }
    }, |e| eprintln!("output: {e}"), None)?;
    out.play()?;
    Ok(out)
}
