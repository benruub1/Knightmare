// Cancellation for long-running synchronisations.
//
// A sync is a network loop that can run for minutes on a large history. The
// UI (or another command) needs a way to stop it without killing the app.
// Each run registers a token under its account id; cancelling sets an atomic
// flag that the retrieval loops check between chunks and batches. The token
// never rolls back committed batches: the checkpoint written after each batch
// is the resume point for the next run.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

#[derive(Clone, Default)]
pub struct CancelToken {
    flag: Arc<AtomicBool>,
}

impl CancelToken {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        self.flag.store(true, Ordering::SeqCst);
    }

    pub fn is_cancelled(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
    }
}

/// Live tokens, keyed by account id. Registering a new run replaces an old
/// token, so a stale cancel request cannot stop a later run of the same
/// account.
#[derive(Default)]
pub struct CancelRegistry {
    tokens: Mutex<HashMap<String, CancelToken>>,
}

impl CancelRegistry {
    pub fn begin(&self, key: &str) -> CancelToken {
        let token = CancelToken::new();
        self.tokens
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(key.to_string(), token.clone());
        token
    }

    /// Returns true when a live run was found and asked to stop.
    pub fn cancel(&self, key: &str) -> bool {
        self.tokens
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(key)
            .map(|token| {
                token.cancel();
                true
            })
            .unwrap_or(false)
    }

    pub fn end(&self, key: &str) {
        self.tokens
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(key);
    }

    /// Ask every live run to stop. Used during shutdown; committed batches
    /// keep their checkpoints, so the next launch resumes safely.
    pub fn cancel_all(&self) -> usize {
        let tokens = self
            .tokens
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let count = tokens.len();
        for token in tokens.values() {
            token.cancel();
        }
        count
    }
}

pub fn registry() -> &'static CancelRegistry {
    static REGISTRY: OnceLock<CancelRegistry> = OnceLock::new();
    REGISTRY.get_or_init(CancelRegistry::default)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cancelled_token_stays_cancelled_for_its_clones() {
        let token = CancelToken::new();
        let clone = token.clone();
        assert!(!clone.is_cancelled());
        token.cancel();
        assert!(clone.is_cancelled());
    }

    #[test]
    fn the_registry_only_cancels_live_runs() {
        let registry = CancelRegistry::default();
        assert!(!registry.cancel("acc"));
        let first = registry.begin("acc");
        let second = registry.begin("acc");
        assert!(!first.is_cancelled());
        assert!(registry.cancel("acc"));
        assert!(second.is_cancelled());
        registry.end("acc");
        assert!(!registry.cancel("acc"));
    }
}
