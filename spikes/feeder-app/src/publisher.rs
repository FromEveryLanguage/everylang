//! The outer loop around the LiveKit SDK: token -> connect -> publish -> watch -> policy.
//! The SDK handles short blips itself and gives up after about a minute; this handles the rest.
use std::{future::Future, time::Duration};

use anyhow::{Context, Result};
use livekit::{
    DisconnectReason, // the prelude exports a different enum of the same name
    options::TrackPublishOptions,
    prelude::*,
    webrtc::{audio_source::{RtcAudioSource, native::NativeAudioSource}},
};
use tokio::sync::watch;

use crate::policy::{self, Response};

#[derive(Debug, Clone, PartialEq)]
pub enum Status {
    Connecting,
    Publishing,
    /// The SDK is trying to get an established connection back.
    Reconnecting,
    /// We are between attempts.
    Waiting(String),
    /// Terminal until a person acts.
    StoodDown(&'static str),
}

pub struct Join {
    pub url: String,
    pub token: String,
}

/// Publish `source` until stood down. `join` is called for every attempt, so every reconnect
/// gets a fresh token (which is what makes a token TTL survivable).
pub async fn run<F, Fut>(join: F, source: NativeAudioSource, status: watch::Sender<Status>)
where
    F: Fn() -> Fut,
    Fut: Future<Output = Result<Join>>,
{
    let mut backoff = 1;
    loop {
        status.send_replace(Status::Connecting);
        let why = match session(&join, &source, &status).await {
            Ok(reason) => {
                log::warn!("room dropped: {reason:?}");
                if let Response::StandDown(why) = policy::response(reason) {
                    status.send_replace(Status::StoodDown(why));
                    return;
                }
                backoff = 1; // it had been up
                format!("{reason:?}")
            }
            Err(e) => {
                log::warn!("connect failed: {e:#}");
                format!("{e:#}")
            }
        };
        status.send_replace(Status::Waiting(why));
        tokio::time::sleep(Duration::from_secs(backoff)).await;
        backoff = (backoff * 2).min(30);
    }
}

/// Dropping a `Room` does NOT leave it: the engine lives on, reconnects by itself, and keeps
/// holding our identity. So every exit, including this task being aborted, has to close.
struct Leave(Option<Room>);

impl Drop for Leave {
    fn drop(&mut self) {
        if let Some(room) = self.0.take() {
            tokio::spawn(async move { _ = room.close().await });
        }
    }
}

/// One connection, from token to the SDK's final `Disconnected`.
async fn session<F, Fut>(
    join: &F,
    source: &NativeAudioSource,
    status: &watch::Sender<Status>,
) -> Result<DisconnectReason>
where
    F: Fn() -> Fut,
    Fut: Future<Output = Result<Join>>,
{
    let Join { url, token } = join().await.context("token")?;
    let (room, mut events) =
        Room::connect(&url, &token, RoomOptions::default()).await.context("connect")?;

    let participant = room.local_participant();
    let _leave = Leave(Some(room));

    // A fresh track per session: the source outlives rooms, the track does not.
    let track = LocalAudioTrack::create_audio_track("board", RtcAudioSource::Native(source.clone()));
    let options = TrackPublishOptions { source: TrackSource::Microphone, ..Default::default() };
    participant.publish_track(LocalTrack::Audio(track), options).await.context("publish")?;
    status.send_replace(Status::Publishing);

    while let Some(event) = events.recv().await {
        match event {
            RoomEvent::Reconnecting => _ = status.send_replace(Status::Reconnecting),
            RoomEvent::Reconnected => _ = status.send_replace(Status::Publishing),
            RoomEvent::Disconnected { reason } => return Ok(reason),
            _ => {}
        }
    }
    Ok(DisconnectReason::UnknownReason) // event stream ended without saying why
}
