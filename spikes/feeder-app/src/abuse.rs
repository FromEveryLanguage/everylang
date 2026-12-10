//! Abuse `publisher::run` against a real local livekit-server. The verdict always comes from an
//! independent listener measuring tone energy, never from the publisher's own status.
use std::{
    process::Stdio,
    sync::{Arc, atomic::{AtomicU64, Ordering}},
    time::{Duration, Instant},
};

use anyhow::{Context, Result, bail};
use futures_util::StreamExt;
use livekit::{
    prelude::*,
    webrtc::{
        audio_frame::AudioFrame,
        audio_source::{AudioSourceOptions, native::NativeAudioSource},
        audio_stream::native::NativeAudioStream,
    },
};
use livekit_api::{
    access_token::{AccessToken, VideoGrants},
    services::room::RoomClient,
};
use tokio::{process::{Child, Command}, sync::watch, task::JoinHandle, time::sleep};

use crate::publisher::{self, Join, Status};

const KEY: &str = "devkey";
const SECRET: &str = "spike-secret-spike-secret-spike-secret";
const PORT: u16 = 17880;
const RATE: u32 = 48_000;
const ORGANIZER: &str = "organizer-host";

fn ws() -> String { format!("ws://127.0.0.1:{PORT}") }

fn token(room: &str, identity: &str, ttl: Duration) -> Result<String> {
    Ok(AccessToken::with_api_key(KEY, SECRET)
        .with_identity(identity)
        .with_ttl(ttl)
        .with_grants(VideoGrants { room_join: true, room: room.into(), can_publish: Some(true), can_subscribe: Some(true), ..Default::default() })
        .to_jwt()?)
}

async fn start_server() -> Result<Child> {
    // Media address. Elsewhere loopback works and keeps the test server off the network. On
    // Windows it can't: the client doesn't gather loopback candidates, and a socket bound to a
    // real address can't reach 127.0.0.1. So use this machine's own address there.
    let (ip, rtc) = if cfg!(windows) {
        let probe = std::net::UdpSocket::bind("0.0.0.0:0")?;
        probe.connect("192.0.2.1:9")?; // sends nothing; just asks which address would be used
        (probe.local_addr()?.ip().to_string(), "")
    } else {
        ("127.0.0.1".into(), "  enable_loopback_candidate: true\n  interfaces:\n    includes: ['lo0', 'lo']\n")
    };
    let bind = if ip == "127.0.0.1" { "['127.0.0.1']".into() } else { format!("['127.0.0.1', '{ip}']") };
    let config = format!(
        "port: {PORT}\nbind_addresses: {bind}\nrtc:\n  tcp_port: {}\n  udp_port: {}\n  node_ip: {ip}\n  use_external_ip: false\n{rtc}keys:\n  {KEY}: {SECRET}\nlogging:\n  level: {}\n",
        PORT + 1, PORT + 2, std::env::var("LK_SERVER_LOG").unwrap_or("warn".into()));
    let child = Command::new("livekit-server")
        .args(["--config-body", &config])
        .stdout(Stdio::null()).stderr(Stdio::inherit()).kill_on_drop(true)
        .spawn().context("livekit-server must be on PATH")?;
    for _ in 0..50 {
        if tokio::net::TcpStream::connect(("127.0.0.1", PORT)).await.is_ok() { return Ok(child); }
        sleep(Duration::from_millis(100)).await;
    }
    bail!("livekit-server did not come up")
}

async fn signal(child: &Child, sig: &str) {
    let pid = child.id().expect("running").to_string();
    Command::new("kill").args([sig, &pid]).status().await.unwrap();
}

/// Feed a 440 Hz tone forever in 10 ms frames, like a capture callback would.
fn tone(source: NativeAudioSource) -> JoinHandle<()> {
    tokio::spawn(async move {
        let n = RATE / 100;
        let mut t = 0u64;
        let mut tick = tokio::time::interval(Duration::from_millis(10));
        loop {
            tick.tick().await;
            let data: Vec<i16> = (0..n as u64)
                .map(|i| ((((t + i) as f64) * 440.0 * std::f64::consts::TAU / RATE as f64).sin() * 8000.0) as i16)
                .collect();
            t += n as u64;
            let _ = source.capture_frame(&AudioFrame { data: data.into(), sample_rate: RATE, num_channels: 1, samples_per_channel: n }).await;
        }
    })
}

/// A listener that rejoins forever and records when it last heard something loud.
struct Ear { last_heard_ms: Arc<AtomicU64>, epoch: Instant, task: JoinHandle<()> }

impl Ear {
    fn new(room: &str) -> Self {
        let (last, epoch) = (Arc::new(AtomicU64::new(0)), Instant::now());
        let (l, room) = (last.clone(), room.to_string());
        let task = tokio::spawn(async move {
            loop {
                let jwt = token(&room, "ear", Duration::from_secs(3600)).unwrap();
                if let Ok((_room, mut events)) = Room::connect(&ws(), &jwt, RoomOptions::default()).await {
                    while let Some(ev) = events.recv().await {
                        match ev {
                            RoomEvent::TrackSubscribed { track: RemoteTrack::Audio(t), .. } => {
                                let l = l.clone();
                                tokio::spawn(async move {
                                    let mut s = NativeAudioStream::new(t.rtc_track(), RATE as i32, 1);
                                    while let Some(f) = s.next().await {
                                        let rms = (f.data.iter().map(|&x| (x as f64).powi(2)).sum::<f64>() / f.data.len().max(1) as f64).sqrt();
                                        if rms > 1000.0 { l.store(epoch.elapsed().as_millis() as u64, Ordering::Relaxed); }
                                    }
                                });
                            }
                            RoomEvent::Disconnected { .. } => break,
                            _ => {}
                        }
                    }
                }
                sleep(Duration::from_millis(500)).await;
            }
        });
        Ear { last_heard_ms: last, epoch, task }
    }
    fn hearing(&self) -> bool {
        let last = self.last_heard_ms.load(Ordering::Relaxed);
        last > 0 && self.epoch.elapsed().as_millis() as u64 - last < 400
    }
    /// Seconds until `hearing() == want`, or None at the deadline.
    async fn wait(&self, want: bool, limit: u64) -> Option<f32> {
        let t = Instant::now();
        while t.elapsed() < Duration::from_secs(limit) {
            if self.hearing() == want { return Some(t.elapsed().as_secs_f32()); }
            sleep(Duration::from_millis(50)).await;
        }
        None
    }
}

pub async fn run(only: Option<String>) -> Result<()> {
    let all = ["dropped-room", "evicted", "removed", "room-deleted", "restart-graceful", "killed-5s", "killed-90s", "frozen-10s", "frozen-60s", "token-expired"];
    // No SIGTERM/SIGSTOP on Windows.
    let unix_only = |n: &str| n == "restart-graceful" || n.starts_with("frozen");
    let mut failed = 0;
    for name in all.into_iter().filter(|n| !(cfg!(windows) && unix_only(n))).filter(|n| only.as_deref().is_none_or(|o| o == *n)) {
        println!("\n=== {name}");
        if name == "dropped-room" { dropped_room().await?; continue; }
        match scenario(name).await {
            Ok(v) => { println!("    => {v}"); failed += v.starts_with("FAIL") as u32; }
            Err(e) => { println!("    => FAIL {e:#}"); failed += 1; }
        }
    }
    anyhow::ensure!(failed == 0, "{failed} scenario(s) failed");
    Ok(())
}

/// Does dropping a `Room` (as aborting its task does) leave the room?
async fn dropped_room() -> Result<()> {
    let mut server = start_server().await?;
    let api = RoomClient::with_api_key(&format!("http://127.0.0.1:{PORT}"), KEY, SECRET);
    let there = async |room: &str| api.list_participants(room).await.map(|p| p.len()).unwrap_or(0);
    for explicit in [false, true] {
        let name = format!("doc-spike-drop-{explicit}");
        let (room, events) = Room::connect(&ws(), &token(&name, ORGANIZER, Duration::from_secs(600))?, RoomOptions::default()).await?;
        if explicit { room.close().await?; }
        drop((room, events));
        for s in [1, 5, 30] {
            sleep(Duration::from_secs(s)).await;
            println!("    close()={explicit}: +{s}s, participants in room: {}", there(&name).await);
        }
    }
    // And the publisher's guard: aborting its task mid-publish must release organizer-host.
    let (tx, mut rx) = watch::channel(Status::Connecting);
    let source = NativeAudioSource::new(AudioSourceOptions::default(), RATE, 1, 0);
    let task = tokio::spawn(publisher::run(
        || async { Ok(Join { url: ws(), token: token("doc-spike-guard", ORGANIZER, Duration::from_secs(600))? }) }, source, tx));
    tokio::time::timeout(Duration::from_secs(20), rx.wait_for(|s| *s == Status::Publishing)).await??;
    sleep(Duration::from_secs(1)).await;
    let before = there("doc-spike-guard").await;
    task.abort();
    sleep(Duration::from_secs(1)).await;
    println!("    publisher aborted: participants {before} -> {}", there("doc-spike-guard").await);
    server.kill().await?;
    Ok(())
}

/// The whole audio path: a tone on one channel of a loopback device, captured, published, heard.
pub async fn end_to_end(device: &str) -> Result<()> {
    let mut server = start_server().await?;
    for (play, capture) in [(1, 1), (0, 1)] {
        let room = format!("doc-spike-e2e-{play}");
        let mut cap = crate::audio::open(device, capture)?;
        let _tone = crate::audio::play_tone(device, play)?;
        let source = NativeAudioSource::new(AudioSourceOptions::default(), cap.rate, 1, 0);
        let (tx, _rx) = watch::channel(Status::Connecting);
        let (r, s) = (room.clone(), source.clone());
        let publisher = tokio::spawn(publisher::run(
            move || { let r = r.clone(); async move { Ok(Join { url: ws(), token: token(&r, ORGANIZER, Duration::from_secs(600))? }) } }, s, tx));
        let ear = Ear::new(&room);
        let heard = tokio::select! {
            h = ear.wait(true, 8) => h,
            why = cap.pump(Some(&source), |_| {}) => bail!("capture died: {why}"),
        };
        println!("tone on ch {}, publishing ch {}: heard after {heard:?}", play + 1, capture + 1);
        publisher.abort(); ear.task.abort();
    }
    server.kill().await?;
    Ok(())
}

async fn scenario(name: &str) -> Result<String> {
    let mut server = start_server().await?;
    let room = format!("doc-spike-{name}");
    let source = NativeAudioSource::new(AudioSourceOptions::default(), RATE, 1, 0);
    let tone = tone(source.clone());
    let ttl = Duration::from_secs(if name == "token-expired" { 5 } else { 3600 });

    let (tx, mut rx) = watch::channel(Status::Connecting);
    let r = room.clone();
    let publisher = tokio::spawn(publisher::run(
        move || { let r = r.clone(); async move { Ok(Join { url: ws(), token: token(&r, ORGANIZER, ttl)? }) } },
        source, tx));
    let started = Instant::now();
    let mut log_rx = rx.clone();
    let logger = tokio::spawn(async move {
        loop {
            println!("    {:6.1}s publisher: {:?}", started.elapsed().as_secs_f32(), log_rx.borrow_and_update().clone());
            if log_rx.changed().await.is_err() { break }
        }
    });
    let ear = Ear::new(&room);
    let t = ear.wait(true, 20).await.context("baseline: listener never heard the tone")?;
    println!("    {:6.1}s ear: hears the tone (after {t:.1}s)", started.elapsed().as_secs_f32());

    let api = RoomClient::with_api_key(&format!("http://127.0.0.1:{PORT}"), KEY, SECRET);
    let mark = |what: &str| println!("    {:6.1}s >>> {what}", started.elapsed().as_secs_f32());
    let mut usurper = None;
    let expect_standdown = matches!(name, "evicted" | "removed");
    match name {
        "evicted" => { mark("second organizer-host joins"); usurper = Some(Room::connect(&ws(), &token(&room, ORGANIZER, ttl)?, RoomOptions::default()).await?); }
        "removed" => { mark("RemoveParticipant"); api.remove_participant(&room, ORGANIZER).await?; }
        "room-deleted" => { mark("DeleteRoom"); api.delete_room(&room).await?; }
        "restart-graceful" => { mark("SIGTERM"); signal(&server, "-TERM").await;
            if tokio::time::timeout(Duration::from_secs(10), server.wait()).await.is_err() { mark("still draining after 10s; SIGKILL, like docker stop"); server.kill().await?; } sleep(Duration::from_secs(3)).await; mark("server back"); server = start_server().await?; }
        "killed-5s" | "killed-90s" => {
            mark("SIGKILL"); server.kill().await?;
            sleep(Duration::from_secs(if name == "killed-5s" { 5 } else { 90 })).await;
            mark("server back"); server = start_server().await?;
        }
        "frozen-10s" | "frozen-60s" => {
            mark("SIGSTOP (server black-holed)"); signal(&server, "-STOP").await;
            sleep(Duration::from_secs(if name == "frozen-10s" { 10 } else { 60 })).await;
            mark("SIGCONT"); signal(&server, "-CONT").await;
        }
        "token-expired" => { mark("waiting past the 5s TTL, then SIGKILL"); sleep(Duration::from_secs(8)).await;
            mark(&format!("still hearing after expiry: {}", ear.hearing()));
            server.kill().await?; sleep(Duration::from_secs(2)).await; mark("server back"); server = start_server().await?; }
        _ => unreachable!(),
    }

    let verdict = if expect_standdown {
        let down = tokio::time::timeout(Duration::from_secs(15), rx.wait_for(|s| matches!(s, Status::StoodDown(_)))).await;
        let state = match down { Ok(Ok(s)) => format!("PASS {:?}", *s), _ => "FAIL never stood down".into() };
        sleep(Duration::from_secs(5)).await;
        format!("{state}; tone after 5s: {}", ear.hearing())
    } else {
        // Let a stale "hearing" from before the fault drain before asking about recovery.
        sleep(Duration::from_millis(600)).await;
        match ear.wait(true, 120).await {
            Some(t) => {
                sleep(Duration::from_secs(10)).await; // and it stays up
                if ear.hearing() { format!("PASS audible again {t:.1}s after the fault cleared, still audible 10s later") }
                else { format!("FAIL came back after {t:.1}s, then went silent; status {:?}", *rx.borrow()) }
            }
            None => format!("FAIL silent for 120s; status {:?}", *rx.borrow()),
        }
    };
    drop(usurper);
    for h in [publisher, logger, ear.task, tone] { h.abort(); }
    let _ = server.kill().await;
    Ok(verdict)
}
