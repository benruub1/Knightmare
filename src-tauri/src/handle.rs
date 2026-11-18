// Owned handles to the application state.
//
// Tauri's `State<'_, T>` is a lifetime-bound borrow of a value the runtime
// keeps in its state manager, and it cannot be built outside the IPC layer.
// The web bridge (see `web.rs`) calls the very same command functions from a
// plain HTTP thread, so it needs a handle it can construct itself.
//
// These newtypes own an `Arc` instead: the `CommandArg` implementation clones
// the managed `Arc` out of the state manager, and the web bridge clones the
// same `Arc` it was handed. No `unsafe`, no behaviour change — the commands
// keep working exactly as before, they just receive an owned handle instead
// of a borrowed one.

use std::ops::Deref;
use std::sync::Arc;

use tauri::ipc::{CommandArg, CommandItem, InvokeError};
use tauri::{Manager, Runtime};

use crate::db::DbState;
use crate::engine::EngineState;

fn missing_state(name: &str) -> InvokeError {
    InvokeError(serde_json::Value::String(format!(
        "{name} state is not managed by the application"
    )))
}

/// Owned handle to the library database.
#[derive(Clone)]
pub struct DbHandle(Arc<DbState>);

impl DbHandle {
    pub fn new(state: Arc<DbState>) -> Self {
        DbHandle(state)
    }
}

impl Deref for DbHandle {
    type Target = DbState;

    fn deref(&self) -> &DbState {
        &self.0
    }
}

impl<'de, R: Runtime> CommandArg<'de, R> for DbHandle {
    fn from_command(command: CommandItem<'de, R>) -> Result<Self, InvokeError> {
        let state = command
            .message
            .webview_ref()
            .try_state::<Arc<DbState>>()
            .ok_or_else(|| missing_state("database"))?;
        Ok(DbHandle(Arc::clone(state.inner())))
    }
}

/// Owned handle to the engine process manager.
#[derive(Clone)]
pub struct EngineHandle(Arc<EngineState>);

impl EngineHandle {
    pub fn new(state: Arc<EngineState>) -> Self {
        EngineHandle(state)
    }
}

impl Deref for EngineHandle {
    type Target = EngineState;

    fn deref(&self) -> &EngineState {
        &self.0
    }
}

impl<'de, R: Runtime> CommandArg<'de, R> for EngineHandle {
    fn from_command(command: CommandItem<'de, R>) -> Result<Self, InvokeError> {
        let state = command
            .message
            .webview_ref()
            .try_state::<Arc<EngineState>>()
            .ok_or_else(|| missing_state("engine"))?;
        Ok(EngineHandle(Arc::clone(state.inner())))
    }
}
