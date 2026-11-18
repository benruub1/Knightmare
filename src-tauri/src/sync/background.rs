// Dedicated execution for long-running synchronisation work.
//
// Tauri's command handlers share the main loop (and async commands share the
// async runtime). A 100,000-game import performs streaming, PGN parsing,
// normalisation and database writes for minutes; running any of that on either
// loop makes the window composite pointer movement but stop dispatching clicks
// and IPC commands.
//
// This module deliberately uses plain OS threads, not the Tauri/tokio worker
// pool. The retrieval service already has its own bounded runtime for HTTP
// downloads; `spawn_sync_task` is the seat for the rest of the run: verification,
// stream/queue orchestration, parsing and batch commits. The command awaits a
// oneshot without blocking, so its existing report contract stays intact while
// the UI remains free to navigate and issue other commands.

use std::future::Future;

use tokio::sync::oneshot;

/// Run blocking synchronisation work on a named, dedicated thread.
///
/// The returned future resolves when the thread finishes. Dropping the future
/// (for example because the view that started the run was closed) does not
/// cancel the work; cancellation remains an explicit action through the cancel
/// registry.
#[allow(dead_code)] // retained as the low-level seam for report-only callers
pub fn spawn_sync_task<T, F>(name: &str, task: F) -> impl Future<Output = T>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    let (sender, receiver) = oneshot::channel();
    std::thread::Builder::new()
        .name(name.to_string())
        .spawn(move || {
            let result = task();
            // A dropped receiver only means nobody is waiting for the report
            // any more. The work itself has already completed.
            if sender.send(result).is_err() {
                eprintln!("[knightmare] sync: worker result was not awaited");
            }
        })
        .expect("spawn synchronisation worker");

    async move {
        receiver
            .await
            .expect("synchronisation worker exited without a result")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn work_runs_on_a_dedicated_thread() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime");
        let name = runtime.block_on(spawn_sync_task("knightmare-sync-test", || {
            std::thread::current()
                .name()
                .unwrap_or_default()
                .to_string()
        }));
        assert_eq!(name, "knightmare-sync-test");
    }

    #[test]
    fn dropping_the_receiver_does_not_stop_the_worker() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;

        let finished = Arc::new(AtomicBool::new(false));
        let worker_finished = Arc::clone(&finished);
        let future = spawn_sync_task("knightmare-sync-drop", move || {
            worker_finished.store(true, Ordering::SeqCst);
        });
        drop(future);

        // The worker is detached; wait briefly for it to record completion.
        // This is a unit test of the seam, not a timing assertion about the
        // retrieval runtime.
        for _ in 0..50 {
            if finished.load(Ordering::SeqCst) {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        panic!("worker did not finish after its receiver was dropped");
    }
}
