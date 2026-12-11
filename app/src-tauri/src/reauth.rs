//! "Time until re-authentication" for the tray menu. Same rules as the UI's `src/utils/reauth.ts`.

use crate::time::parse_iso_ms;

/// Below this the countdown is shown with a warning marker.
pub const REAUTH_WARN_MS: i64 = 30 * 60 * 1000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReauthState {
    /// Time left, formatted (e.g. `9h 41m`, `~9h 41m` when estimated).
    Ok(String),
    Warn(String),
    Expired,
    Unknown,
}

/// 9h 41m / 41m / under 1m / 2d 3h. Rounds down so it never overstates the time left.
pub fn format_duration_short(ms: i64) -> String {
    let total_min = ms.div_euclid(60_000);
    if total_min < 1 {
        return "under 1m".to_string();
    }
    let h = total_min / 60;
    let m = total_min % 60;
    if h == 0 {
        format!("{m}m")
    } else if h >= 48 {
        format!("{}d {}h", h / 24, h % 24)
    } else {
        format!("{h}h {m}m")
    }
}

pub fn reauth_state(expires_at: Option<&str>, now_ms: i64, estimated: bool) -> ReauthState {
    let Some(t) = expires_at.and_then(parse_iso_ms) else {
        return ReauthState::Unknown;
    };
    let remaining = t - now_ms;
    if remaining <= 0 {
        return ReauthState::Expired;
    }
    let countdown = format!(
        "{}{}",
        if estimated { "~" } else { "" },
        format_duration_short(remaining)
    );
    if remaining < REAUTH_WARN_MS {
        ReauthState::Warn(countdown)
    } else {
        ReauthState::Ok(countdown)
    }
}

/// Length of a sign-in session: "12 hours", "1 hour", "30 days", "36 hours", "1.5 hours".
pub fn format_session_length(seconds: i64) -> String {
    let hours = seconds as f64 / 3600.0;
    if hours >= 48.0 && (hours / 24.0).fract() == 0.0 {
        let d = hours / 24.0;
        return format!("{d} day{}", if d == 1.0 { "" } else { "s" });
    }
    let h = (hours * 10.0).round() / 10.0;
    format!("{h} hour{}", if h == 1.0 { "" } else { "s" })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::time::iso_from_ms;

    const NOW: i64 = 1_797_019_200_000;

    #[test]
    fn formats_hours_and_minutes_rounding_down() {
        assert_eq!(
            format_duration_short(9 * 3_600_000 + 41 * 60_000 + 59_000),
            "9h 41m"
        );
        assert_eq!(format_duration_short(29 * 60_000), "29m");
        assert_eq!(format_duration_short(30_000), "under 1m");
        assert_eq!(format_duration_short(50 * 3_600_000), "2d 2h");
    }

    #[test]
    fn formats_session_lengths() {
        assert_eq!(format_session_length(12 * 3600), "12 hours");
        assert_eq!(format_session_length(3600), "1 hour");
        assert_eq!(format_session_length(5400), "1.5 hours");
        assert_eq!(format_session_length(36 * 3600), "36 hours");
        assert_eq!(format_session_length(48 * 3600), "2 days");
        assert_eq!(format_session_length(90 * 86400), "90 days");
    }

    #[test]
    fn reports_ok_warn_expired_unknown() {
        let at = |ms: i64| iso_from_ms(NOW + ms);
        assert_eq!(
            reauth_state(Some(&at(9 * 3_600_000 + 41 * 60_000)), NOW, false),
            ReauthState::Ok("9h 41m".into())
        );
        assert_eq!(
            reauth_state(Some(&at(3 * 3_600_000)), NOW, true),
            ReauthState::Ok("~3h 0m".into())
        );
        assert_eq!(
            reauth_state(Some(&at(29 * 60_000)), NOW, false),
            ReauthState::Warn("29m".into())
        );
        assert!(matches!(
            reauth_state(Some(&at(30 * 60_000)), NOW, false),
            ReauthState::Ok(_)
        ));
        assert_eq!(
            reauth_state(Some(&at(-1)), NOW, false),
            ReauthState::Expired
        );
        assert_eq!(reauth_state(None, NOW, false), ReauthState::Unknown);
        assert_eq!(
            reauth_state(Some("garbage"), NOW, false),
            ReauthState::Unknown
        );
    }
}
