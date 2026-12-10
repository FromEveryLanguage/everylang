//! Port of AudioFeederCore/DisconnectPolicy.swift, against the Rust SDK's reasons.
use livekit::DisconnectReason;

#[derive(Debug, PartialEq)]
pub enum Response {
    Retry,
    StandDown(&'static str),
}

/// Retry unless a second actor deliberately took our place. See the Swift file for why.
pub fn response(reason: DisconnectReason) -> Response {
    match reason {
        DisconnectReason::DuplicateIdentity => Response::StandDown("Taken over by the broadcast page"),
        DisconnectReason::ParticipantRemoved => Response::StandDown("Removed from the room"),
        _ => Response::Retry,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_deliberate_takeover_stands_down() {
        assert!(matches!(response(DisconnectReason::DuplicateIdentity), Response::StandDown(_)));
        assert!(matches!(response(DisconnectReason::ParticipantRemoved), Response::StandDown(_)));
        for r in [
            DisconnectReason::UnknownReason,
            DisconnectReason::ServerShutdown,
            DisconnectReason::RoomDeleted,
            DisconnectReason::SignalClose,
            DisconnectReason::ConnectionTimeout,
            DisconnectReason::JoinFailure,
        ] {
            assert_eq!(response(r), Response::Retry);
        }
    }
}
