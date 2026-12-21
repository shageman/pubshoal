//! Bounds on what anonymous senders of `POST /webmention` can make the
//! service do: a global token bucket on submissions, and a cap on the
//! verification jobs waiting in the database. Neither touches stored
//! history: verified mentions, interactions and removal records never count.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub const DEFAULT_RATE_PER_MINUTE: u32 = 300;
pub const DEFAULT_QUEUE_LIMIT: usize = 1000;
/// Upper bounds for the settings: past these a value is a typo, not a choice.
pub const MAX_RATE_PER_MINUTE: u32 = 1_000_000;
pub const MAX_QUEUE_LIMIT: usize = 1_000_000;
/// What a sender is told to wait when the verification queue is full. The
/// worker checks up to 20 sources every 5 seconds; most of a full queue is
/// usually waiting out retry backoff, so a few minutes is realistic.
pub const QUEUE_FULL_RETRY_AFTER: Duration = Duration::from_secs(300);
/// At most one log line per kind of refusal in this period.
const LOG_EVERY: Duration = Duration::from_secs(60);

/// A token bucket shared by every caller: `burst` tokens, refilled at
/// `per_minute`. Its state is two numbers, whatever the traffic.
pub struct RateLimiter {
    capacity: f64,
    per_sec: f64,
    state: Mutex<(f64, Instant)>,
}

impl RateLimiter {
    /// A full bucket holding one minute's allowance, so a sender (or a site
    /// build) may send that many at once and then `per_minute` a minute.
    pub fn per_minute(per_minute: u32) -> RateLimiter {
        RateLimiter::new(per_minute, per_minute, Instant::now())
    }

    /// `per_minute` and `burst` must be at least 1.
    pub fn new(per_minute: u32, burst: u32, now: Instant) -> RateLimiter {
        assert!(per_minute >= 1 && burst >= 1, "rate and burst must be at least 1");
        RateLimiter {
            capacity: burst as f64,
            per_sec: per_minute as f64 / 60.0,
            state: Mutex::new((burst as f64, now)),
        }
    }

    /// Take a token, or say how long until one is free.
    pub fn try_acquire(&self) -> Result<(), Duration> {
        self.try_acquire_at(Instant::now())
    }

    /// As `try_acquire`, at a given time (for tests). A time earlier than the
    /// last one seen adds nothing.
    pub fn try_acquire_at(&self, now: Instant) -> Result<(), Duration> {
        let mut state = self.state.lock().unwrap();
        let (tokens, last) = *state;
        let elapsed = now.saturating_duration_since(last).as_secs_f64();
        let tokens = (tokens + elapsed * self.per_sec).min(self.capacity);
        let last = last.max(now);
        if tokens >= 1.0 {
            *state = (tokens - 1.0, last);
            Ok(())
        } else {
            *state = (tokens, last);
            Err(Duration::from_secs_f64((1.0 - tokens) / self.per_sec))
        }
    }
}

/// Counts refusals and lets one log line through per `LOG_EVERY`, carrying
/// how many were refused since the last line. None means stay quiet.
pub struct LogThrottle {
    refused: AtomicU64,
    last: Mutex<Option<Instant>>,
}

impl LogThrottle {
    pub fn new() -> LogThrottle {
        LogThrottle { refused: AtomicU64::new(0), last: Mutex::new(None) }
    }

    pub fn refused_at(&self, now: Instant) -> Option<u64> {
        self.refused.fetch_add(1, Ordering::SeqCst);
        let mut last = self.last.lock().unwrap();
        if last.is_some_and(|at| now.saturating_duration_since(at) < LOG_EVERY) {
            return None;
        }
        *last = Some(now);
        Some(self.refused.swap(0, Ordering::SeqCst))
    }
}

impl Default for LogThrottle {
    fn default() -> Self {
        LogThrottle::new()
    }
}

/// The limits on `POST /webmention`, shared by every request.
pub struct Limits {
    pub rate: RateLimiter,
    /// Most rows that may wait for verification (`queued = 1`) at once.
    pub queue_limit: usize,
    pub rate_log: LogThrottle,
    pub queue_log: LogThrottle,
}

impl Limits {
    pub fn new(rate_per_minute: u32, queue_limit: usize) -> Limits {
        Limits::with_rate(RateLimiter::per_minute(rate_per_minute), queue_limit)
    }

    pub fn with_rate(rate: RateLimiter, queue_limit: usize) -> Limits {
        Limits { rate, queue_limit, rate_log: LogThrottle::new(), queue_log: LogThrottle::new() }
    }
}

impl Default for Limits {
    fn default() -> Self {
        Limits::new(DEFAULT_RATE_PER_MINUTE, DEFAULT_QUEUE_LIMIT)
    }
}

/// Whole seconds for a `Retry-After` header: rounded up, at least 1.
pub fn retry_after_secs(wait: Duration) -> u64 {
    let secs = wait.as_secs() + u64::from(wait.subsec_nanos() > 0);
    secs.max(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_the_burst_then_refuses() {
        let t0 = Instant::now();
        let r = RateLimiter::new(60, 3, t0);
        for _ in 0..3 {
            assert!(r.try_acquire_at(t0).is_ok());
        }
        let wait = r.try_acquire_at(t0).unwrap_err();
        assert_eq!(retry_after_secs(wait), 1, "one token a second");
    }

    #[test]
    fn refills_at_the_rate_and_never_past_the_burst() {
        let t0 = Instant::now();
        let r = RateLimiter::new(60, 2, t0);
        assert!(r.try_acquire_at(t0).is_ok());
        assert!(r.try_acquire_at(t0).is_ok());
        assert!(r.try_acquire_at(t0).is_err());
        // Half a second refills half a token: still refused, half a second to go.
        let wait = r.try_acquire_at(t0 + Duration::from_millis(500)).unwrap_err();
        assert!((wait.as_secs_f64() - 0.5).abs() < 1e-6, "{wait:?}");
        assert!(r.try_acquire_at(t0 + Duration::from_secs(1)).is_ok());
        assert!(r.try_acquire_at(t0 + Duration::from_secs(1)).is_err());
        // A long pause refills only up to the burst.
        let later = t0 + Duration::from_secs(3600);
        assert!(r.try_acquire_at(later).is_ok());
        assert!(r.try_acquire_at(later).is_ok());
        assert!(r.try_acquire_at(later).is_err());
    }

    #[test]
    fn a_slow_rate_asks_for_a_long_wait() {
        let t0 = Instant::now();
        let r = RateLimiter::new(1, 1, t0);
        assert!(r.try_acquire_at(t0).is_ok());
        assert_eq!(retry_after_secs(r.try_acquire_at(t0).unwrap_err()), 60);
        assert_eq!(retry_after_secs(r.try_acquire_at(t0 + Duration::from_secs(45)).unwrap_err()), 15);
    }

    #[test]
    fn time_going_backwards_adds_nothing() {
        let t0 = Instant::now() + Duration::from_secs(10);
        let r = RateLimiter::new(60, 1, t0);
        assert!(r.try_acquire_at(t0).is_ok());
        assert!(r.try_acquire_at(t0 - Duration::from_secs(5)).is_err());
        assert!(r.try_acquire_at(t0 + Duration::from_secs(1)).is_ok());
    }

    #[test]
    fn concurrent_callers_never_get_more_than_the_burst() {
        let t0 = Instant::now();
        let r = std::sync::Arc::new(RateLimiter::new(1, 50, t0));
        let handles: Vec<_> = (0..8)
            .map(|_| {
                let r = r.clone();
                std::thread::spawn(move || (0..20).filter(|_| r.try_acquire_at(t0).is_ok()).count())
            })
            .collect();
        let granted: usize = handles.into_iter().map(|h| h.join().unwrap()).sum();
        assert_eq!(granted, 50);
    }

    #[test]
    fn retry_after_rounds_up_to_whole_seconds() {
        assert_eq!(retry_after_secs(Duration::ZERO), 1);
        assert_eq!(retry_after_secs(Duration::from_millis(1)), 1);
        assert_eq!(retry_after_secs(Duration::from_millis(1001)), 2);
        assert_eq!(retry_after_secs(Duration::from_secs(300)), 300);
    }

    #[test]
    fn the_log_throttle_lets_one_line_through_a_minute_with_the_count() {
        let t0 = Instant::now();
        let l = LogThrottle::new();
        assert_eq!(l.refused_at(t0), Some(1));
        assert_eq!(l.refused_at(t0 + Duration::from_secs(1)), None);
        assert_eq!(l.refused_at(t0 + Duration::from_secs(59)), None);
        assert_eq!(l.refused_at(t0 + Duration::from_secs(60)), Some(3));
    }
}
