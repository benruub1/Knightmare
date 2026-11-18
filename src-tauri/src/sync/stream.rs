// Incremental retrieval: bytes in, complete games out.
//
// OpeningTree's Lichess reader does not wait for the export to finish. It
// watches response chunks, keeps the tail of an unfinished game in a buffer,
// and hands each complete PGN document to the parser as soon as its trailing
// blank line arrives. This module is an independent Rust implementation of
// that idea; no code is copied from the GPL-3.0 reference.
//
// The contract is deliberately narrow:
//
//   • `PgnFrameReader` is pure (no I/O, no database). It turns arbitrary byte
//     chunks into whole PGN documents, tolerating UTF-8 sequences, CRLF line
//     endings and a game split across any number of chunks.
//   • `consume_lichess_stream` drives a `futures_util::Stream` of byte chunks,
//     parses each document with the application's existing PGN parser, and
//     calls back with fixed-size batches. The caller commits a batch (and its
//     checkpoint) before more games are requested from the stream.
//
// Keeping the reader independent makes the awkward cases testable without a
// network: a test can feed one byte at a time, split a multi-byte name, or end
// the stream in the middle of a game.

use std::time::{Duration, Instant};

use bytes::Bytes;
use futures_util::Stream;
use futures_util::StreamExt;
use tokio::sync::mpsc;

use super::cancel::CancelToken;
use super::http::HttpBodyFailure;
use super::lichess;
use super::{AccountIdentity, PlatformError, PlatformErrorKind};
use crate::db::OnlineGameInput;

/// The Lichess PGN export separates documents with an empty line. After line
/// ending normalisation a game ends with the movetext, three LF bytes, then
/// the next `[Event …]` header.
const FRAME_SEPARATOR: &str = "\n\n\n";

/// Buffer for incomplete PGN data between HTTP chunks.
#[derive(Default)]
pub struct PgnFrameReader {
    /// Normalised text not yet emitted as a complete document.
    text: String,
    /// UTF-8 bytes of a multi-byte character cut in half by a chunk boundary.
    pending: Vec<u8>,
    /// A CR at the end of a chunk: the LF may arrive in the next one.
    pending_cr: bool,
    /// Whether a byte-order mark has been consumed from the start.
    started: bool,
}

impl PgnFrameReader {
    pub fn new() -> Self {
        Self::default()
    }

    /// Bytes currently held while waiting for the rest of a record. This is
    /// the memory bound reported to the frontend; it never includes games
    /// already committed in a batch.
    #[allow(dead_code)] // retained for the PGN fallback tests
    pub fn buffered_bytes(&self) -> usize {
        self.text.len() + self.pending.len()
    }

    /// Add one chunk and return every document that is now complete.
    pub fn push(&mut self, chunk: &[u8]) -> Vec<String> {
        let decoded = self.decode(chunk);
        let mut normalised = String::with_capacity(decoded.len());
        self.normalise(&decoded, &mut normalised);
        self.text.push_str(&normalised);

        if !self.started {
            // The BOM can be split across chunks, so it is stripped only once
            // enough bytes have arrived to recognise it.
            if self.text.starts_with('\u{feff}') {
                self.text.drain(..'\u{feff}'.len_utf8());
            }
            self.started = !self.text.trim().is_empty();
        }
        self.extract()
    }

    /// Finish the stream. A trailing record without the final separator is
    /// emitted only when it has both headers and movetext; a truncated final
    /// game is treated as incomplete data, not as a parse error for the run.
    pub fn finish(mut self) -> Vec<String> {
        if self.pending_cr {
            self.text.push('\n');
        }
        if !self.pending.is_empty() {
            let tail = String::from_utf8_lossy(&self.pending).into_owned();
            let mut normalised = String::new();
            self.normalise(&tail, &mut normalised);
            self.text.push_str(&normalised);
        }
        let trimmed = self.text.trim();
        let terminated = ["1-0", "0-1", "1/2-1/2", "*"]
            .iter()
            .any(|result| trimmed.ends_with(result));
        if !terminated || !trimmed.starts_with('[') || !trimmed.contains("\n\n") {
            return Vec::new();
        }
        vec![trimmed.to_string()]
    }

    /// Decode a chunk, keeping an incomplete trailing UTF-8 sequence for the
    /// next one and skipping genuinely invalid bytes.
    fn decode(&mut self, chunk: &[u8]) -> String {
        decode_chunk(&mut self.pending, chunk)
    }

    /// Normalise CRLF and lone CR to LF, carrying a trailing CR across chunks.
    fn normalise(&mut self, text: &str, out: &mut String) {
        normalise_line_endings(text, &mut self.pending_cr, out);
    }

    fn extract(&mut self) -> Vec<String> {
        let mut frames = Vec::new();
        loop {
            let Some(index) = self.text.find(FRAME_SEPARATOR) else {
                break;
            };
            let raw: String = self.text.drain(..index + FRAME_SEPARATOR.len()).collect();
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                frames.push(trimmed.to_string());
            }
            // Extra blank lines between documents are not part of a game.
            let leading = self.text.len() - self.text.trim_start_matches('\n').len();
            if leading > 0 {
                self.text.drain(..leading);
            }
        }
        frames
    }
}

/// Decode one chunk, carrying an incomplete trailing UTF-8 sequence over to
/// the next one. Invalid bytes are dropped; a valid multi-byte character split
/// across chunks is preserved.
fn decode_chunk(pending: &mut Vec<u8>, chunk: &[u8]) -> String {
    let mut all = std::mem::take(pending);
    all.extend_from_slice(chunk);
    let mut out = String::with_capacity(all.len());
    let mut rest = all.as_slice();
    while !rest.is_empty() {
        match std::str::from_utf8(rest) {
            Ok(text) => {
                out.push_str(text);
                break;
            }
            Err(error) => {
                let valid = error.valid_up_to();
                out.push_str(std::str::from_utf8(&rest[..valid]).unwrap_or_default());
                match error.error_len() {
                    Some(length) => rest = &rest[valid + length..],
                    None => {
                        *pending = rest[valid..].to_vec();
                        break;
                    }
                }
            }
        }
    }
    out
}

/// Normalise CRLF and lone CR to LF. A CR at the end of a chunk is held until
/// the next chunk decides whether it was CRLF or a standalone line ending.
fn normalise_line_endings(text: &str, pending_cr: &mut bool, out: &mut String) {
    for character in text.chars() {
        match character {
            '\r' => {
                if *pending_cr {
                    out.push('\n');
                }
                *pending_cr = true;
            }
            '\n' => {
                *pending_cr = false;
                out.push('\n');
            }
            other => {
                if *pending_cr {
                    out.push('\n');
                    *pending_cr = false;
                }
                out.push(other);
            }
        }
    }
}

/// Incremental NDJSON reader. Each complete line is one JSON object; a line
/// may be split across any number of chunks, and a chunk may hold many lines.
/// Empty lines are ignored and the final line is emitted even without a
/// trailing newline.
#[derive(Default)]
pub struct NdjsonLineReader {
    text: String,
    pending: Vec<u8>,
    pending_cr: bool,
    started: bool,
}

impl NdjsonLineReader {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn buffered_bytes(&self) -> usize {
        self.text.len() + self.pending.len()
    }

    pub fn push(&mut self, chunk: &[u8]) -> Vec<String> {
        let decoded = decode_chunk(&mut self.pending, chunk);
        let mut normalised = String::with_capacity(decoded.len());
        normalise_line_endings(&decoded, &mut self.pending_cr, &mut normalised);
        self.text.push_str(&normalised);

        if !self.started {
            if self.text.starts_with('\u{feff}') {
                self.text.drain(..'\u{feff}'.len_utf8());
            }
            self.started = !self.text.trim().is_empty();
        }

        let mut lines = Vec::new();
        while let Some(index) = self.text.find('\n') {
            let raw: String = self.text.drain(..index + 1).collect();
            let line = raw.trim_end_matches('\n');
            if !line.trim().is_empty() {
                lines.push(line.to_string());
            }
        }
        lines
    }

    /// Emit a final line that did not end with a newline. A partial UTF-8 tail
    /// is decoded with replacement characters so the caller can report it as
    /// malformed JSON rather than silently losing it.
    pub fn finish(mut self) -> Vec<String> {
        if !self.pending.is_empty() {
            let tail = String::from_utf8_lossy(&self.pending).into_owned();
            let mut normalised = String::new();
            normalise_line_endings(&tail, &mut self.pending_cr, &mut normalised);
            self.text.push_str(&normalised);
        }
        if self.pending_cr {
            self.text.push('\n');
        }
        let line = self.text.trim_end_matches('\n');
        if line.trim().is_empty() {
            Vec::new()
        } else {
            vec![line.to_string()]
        }
    }
}

/// Counts what the streaming reader saw, independently of the database.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct StreamStats {
    pub received: usize,
    pub parsed: usize,
    pub rejected: usize,
    /// Games intentionally not imported (in-progress or without a PGN).
    pub skipped: usize,
    /// Bytes successfully pulled from the HTTP body so far.
    pub bytes_received: u64,
    /// Complete NDJSON lines handed to the parser.
    pub lines: usize,
}

pub(crate) fn cancelled() -> PlatformError {
    PlatformError::new(
        PlatformErrorKind::Provider,
        "synchronisation cancelled by the user",
    )
}

/// Await the next chunk, but wake often enough to notice cancellation even
/// when the provider stops sending data. Dropping the returned stream on an
/// error closes the network response immediately.
async fn next_chunk<S, E>(
    stream: &mut S,
    cancel: &CancelToken,
) -> Result<Option<Result<Bytes, E>>, PlatformError>
where
    S: Stream<Item = Result<Bytes, E>> + Unpin,
{
    loop {
        if cancel.is_cancelled() {
            return Err(cancelled());
        }
        let item = tokio::select! {
            item = stream.next() => item,
            _ = tokio::time::sleep(Duration::from_millis(200)) => continue,
        };
        return Ok(item);
    }
}

/// Consume a byte stream, parse each complete game, and hand fixed-size
/// batches to `on_batch`. The final call has `finished = true` even when the
/// batch is empty, so the caller always gets a chance to close the checkpoint
/// cleanly after a successful stream end.
#[allow(dead_code)] // retained for the callback-based stream contract tests
pub async fn consume_lichess_stream<S, B, R>(
    mut stream: S,
    identity: &AccountIdentity,
    batch_size: usize,
    cancel: &CancelToken,
    mut on_batch: B,
    mut on_progress: R,
) -> Result<StreamStats, PlatformError>
where
    S: Stream<Item = Result<Bytes, String>> + Unpin,
    B: FnMut(Vec<OnlineGameInput>, bool) -> Result<(), String>,
    R: FnMut(usize),
{
    let batch_size = batch_size.max(1);
    let mut reader = PgnFrameReader::new();
    let mut batch = Vec::with_capacity(batch_size);
    let mut stats = StreamStats::default();

    let accept = |frame: &str,
                  batch: &mut Vec<OnlineGameInput>,
                  stats: &mut StreamStats|
     -> Result<(), PlatformError> {
        stats.received += 1;
        match lichess::parse_pgn_game(frame, identity) {
            Ok(game) => {
                stats.parsed += 1;
                batch.push(game);
            }
            Err(_) => {
                // One malformed record must not lose the rest of a large
                // history; it is counted and the stream continues.
                stats.rejected += 1;
            }
        }
        Ok(())
    };

    while let Some(chunk) = next_chunk(&mut stream, cancel).await? {
        let chunk = chunk.map_err(|error| PlatformError::new(PlatformErrorKind::Network, error))?;
        for frame in reader.push(&chunk) {
            accept(&frame, &mut batch, &mut stats)?;
            if batch.len() >= batch_size {
                let games = std::mem::replace(&mut batch, Vec::with_capacity(batch_size));
                on_batch(games, false)
                    .map_err(|error| PlatformError::new(PlatformErrorKind::Provider, error))?;
            }
            on_progress(stats.received);
        }
    }
    if cancel.is_cancelled() {
        return Err(cancelled());
    }
    for frame in reader.finish() {
        accept(&frame, &mut batch, &mut stats)?;
    }
    on_progress(stats.received);
    on_batch(batch, true)
        .map_err(|error| PlatformError::new(PlatformErrorKind::Provider, error))?;
    Ok(stats)
}

/// Attach the counters known at the moment the body failed. Reqwest's own
/// classification and source chain are preserved verbatim; these numbers make
/// it possible to tell a failure after 6,000 games from one on the first byte.
fn body_failure(failure: HttpBodyFailure, stats: &StreamStats) -> PlatformError {
    PlatformError::new(
        PlatformErrorKind::Network,
        format!(
            "{failure}; bytes_received={}; complete_lines={}; games_parsed={}; \
             games_rejected={}; games_skipped={}",
            stats.bytes_received, stats.lines, stats.parsed, stats.rejected, stats.skipped
        ),
    )
}

/// Streaming consumer for Lichess's NDJSON export. Lines are assembled from
/// arbitrary byte chunks and parsed one at a time; batches are sent to the
/// caller for storage. A body failure keeps the counters reached so far and
/// closes the stream, leaving every already committed batch intact.
pub async fn consume_lichess_ndjson_stream_channel<S>(
    mut stream: S,
    identity: &AccountIdentity,
    batch_size: usize,
    cancel: &CancelToken,
    started: Instant,
    tx: mpsc::Sender<StreamEvent>,
) -> Result<StreamStats, PlatformError>
where
    S: Stream<Item = Result<Bytes, HttpBodyFailure>> + Unpin,
{
    let batch_size = batch_size.max(1);
    let download_started = Instant::now();
    let mut reader = NdjsonLineReader::new();
    let mut batch = Vec::with_capacity(batch_size);
    let mut stats = StreamStats::default();
    let mut parse_ms = 0u64;
    let mut first_game_ms = None;
    let mut peak_buffer = 0usize;

    loop {
        let Some(chunk) = next_chunk(&mut stream, cancel).await? else {
            break;
        };
        let chunk = chunk.map_err(|failure| body_failure(failure, &stats))?;
        stats.bytes_received += chunk.len() as u64;

        for line in reader.push(&chunk) {
            stats.lines += 1;
            stats.received += 1;
            let parse_started = Instant::now();
            match lichess::parse_game_json(&line, identity) {
                Ok(Some(game)) => {
                    stats.parsed += 1;
                    if first_game_ms.is_none() {
                        first_game_ms = Some(started.elapsed().as_millis() as u64);
                    }
                    batch.push(game);
                }
                Ok(None) => stats.skipped += 1,
                Err(_) => stats.rejected += 1,
            }
            parse_ms += parse_started.elapsed().as_millis() as u64;
            peak_buffer = peak_buffer.max(reader.buffered_bytes());

            if batch.len() >= batch_size {
                let games = std::mem::replace(&mut batch, Vec::with_capacity(batch_size));
                let newest = games.iter().filter_map(|game| game.played_at).max();
                send_event(
                    &tx,
                    StreamEvent::Batch {
                        games,
                        finished: false,
                        newest,
                        stats,
                        buffered_bytes: reader.buffered_bytes(),
                        first_game_ms,
                        parse_ms,
                    },
                )
                .await?;
            } else if stats.received == 1 || stats.received % 100 == 0 {
                send_event(
                    &tx,
                    StreamEvent::Receiving {
                        stats,
                        buffered_bytes: reader.buffered_bytes(),
                        first_game_ms,
                    },
                )
                .await?;
            }
        }
    }

    if cancel.is_cancelled() {
        return Err(cancelled());
    }

    let final_buffer = reader.buffered_bytes();
    for line in reader.finish() {
        stats.lines += 1;
        stats.received += 1;
        let parse_started = Instant::now();
        match lichess::parse_game_json(&line, identity) {
            Ok(Some(game)) => {
                stats.parsed += 1;
                if first_game_ms.is_none() {
                    first_game_ms = Some(started.elapsed().as_millis() as u64);
                }
                batch.push(game);
            }
            Ok(None) => stats.skipped += 1,
            Err(_) => stats.rejected += 1,
        }
        parse_ms += parse_started.elapsed().as_millis() as u64;
    }

    let newest = batch.iter().filter_map(|game| game.played_at).max();
    send_event(
        &tx,
        StreamEvent::Batch {
            games: batch,
            finished: true,
            newest,
            stats,
            buffered_bytes: final_buffer,
            first_game_ms,
            parse_ms,
        },
    )
    .await?;
    send_event(
        &tx,
        StreamEvent::Ended {
            stats,
            parse_ms,
            buffered_bytes: peak_buffer.max(final_buffer),
            download_ms: download_started.elapsed().as_millis() as u64,
        },
    )
    .await?;
    Ok(stats)
}

/// Messages sent from the retrieval runtime to the caller that owns the
/// database connection. Keeping database writes off the runtime is what keeps
/// a multi-minute stream from tying up the worker threads.
#[derive(Debug)]
pub enum StreamEvent {
    /// The HTTP response headers arrived.
    Connected { connect_ms: u64 },
    /// A periodic parse/receive update; deliberately much less frequent than
    /// one event per game.
    Receiving {
        stats: StreamStats,
        buffered_bytes: usize,
        first_game_ms: Option<u64>,
    },
    /// A fixed-size batch is ready to be stored. `finished` is true only for
    /// the batch emitted at a clean end of stream.
    Batch {
        games: Vec<OnlineGameInput>,
        finished: bool,
        newest: Option<i64>,
        stats: StreamStats,
        buffered_bytes: usize,
        first_game_ms: Option<u64>,
        parse_ms: u64,
    },
    /// The network or parser stopped. A previous `Batch` is already safe.
    Failed(PlatformError),
    /// The response body ended cleanly; this follows the final batch.
    /// `download_ms` measures body streaming time after response headers.
    Ended {
        stats: StreamStats,
        parse_ms: u64,
        buffered_bytes: usize,
        download_ms: u64,
    },
}

async fn send_event(
    tx: &mpsc::Sender<StreamEvent>,
    event: StreamEvent,
) -> Result<(), PlatformError> {
    tx.send(event).await.map_err(|_| cancelled())
}

/// PGN fallback consumer. It sends complete batches to the caller rather than
/// storing them itself, and always ends with a final batch so the caller can
/// close the checkpoint on a clean stream.
#[allow(dead_code)] // retained for the PGN fallback contract tests
pub async fn consume_lichess_stream_channel<S>(
    mut stream: S,
    identity: &AccountIdentity,
    batch_size: usize,
    cancel: &CancelToken,
    started: Instant,
    tx: mpsc::Sender<StreamEvent>,
) -> Result<StreamStats, PlatformError>
where
    S: Stream<Item = Result<Bytes, String>> + Unpin,
{
    let batch_size = batch_size.max(1);
    let download_started = Instant::now();
    let mut reader = PgnFrameReader::new();
    let mut batch = Vec::with_capacity(batch_size);
    let mut stats = StreamStats::default();
    let mut parse_ms = 0u64;
    let mut first_game_ms = None;
    let mut peak_buffer = 0usize;

    loop {
        let Some(chunk) = next_chunk(&mut stream, cancel).await? else {
            break;
        };
        let chunk = chunk.map_err(|error| PlatformError::new(PlatformErrorKind::Network, error))?;
        for frame in reader.push(&chunk) {
            stats.received += 1;
            let parse_started = Instant::now();
            if let Ok(game) = lichess::parse_pgn_game(&frame, identity) {
                stats.parsed += 1;
                if first_game_ms.is_none() {
                    first_game_ms = Some(started.elapsed().as_millis() as u64);
                }
                batch.push(game);
            } else {
                // One malformed record must not lose the rest of a large
                // history; it is counted and the stream continues.
                stats.rejected += 1;
            }
            parse_ms += parse_started.elapsed().as_millis() as u64;
            peak_buffer = peak_buffer.max(reader.buffered_bytes());

            if batch.len() >= batch_size {
                let games = std::mem::replace(&mut batch, Vec::with_capacity(batch_size));
                let newest = games.iter().filter_map(|game| game.played_at).max();
                send_event(
                    &tx,
                    StreamEvent::Batch {
                        games,
                        finished: false,
                        newest,
                        stats,
                        buffered_bytes: reader.buffered_bytes(),
                        first_game_ms,
                        parse_ms,
                    },
                )
                .await?;
            } else if stats.received == 1 || stats.received % 100 == 0 {
                send_event(
                    &tx,
                    StreamEvent::Receiving {
                        stats,
                        buffered_bytes: reader.buffered_bytes(),
                        first_game_ms,
                    },
                )
                .await?;
            }
        }
    }

    let final_buffer = reader.buffered_bytes();
    for frame in reader.finish() {
        stats.received += 1;
        let parse_started = Instant::now();
        if let Ok(game) = lichess::parse_pgn_game(&frame, identity) {
            stats.parsed += 1;
            if first_game_ms.is_none() {
                first_game_ms = Some(started.elapsed().as_millis() as u64);
            }
            batch.push(game);
        } else {
            stats.rejected += 1;
        }
        parse_ms += parse_started.elapsed().as_millis() as u64;
        peak_buffer = peak_buffer.max(final_buffer);
    }

    let newest = batch.iter().filter_map(|game| game.played_at).max();
    send_event(
        &tx,
        StreamEvent::Batch {
            games: batch,
            finished: true,
            newest,
            stats,
            buffered_bytes: final_buffer,
            first_game_ms,
            parse_ms,
        },
    )
    .await?;
    send_event(
        &tx,
        StreamEvent::Ended {
            stats,
            parse_ms,
            buffered_bytes: peak_buffer.max(final_buffer),
            download_ms: download_started.elapsed().as_millis() as u64,
        },
    )
    .await?;
    Ok(stats)
}

#[cfg(test)]
mod tests {
    use super::*;

    const GAME: &str = "[Event \"Test\"]\n[Site \"https://lichess.org/abcd1234\"]\n[White \"José\"]\n[Black \"Opponent\"]\n\n1. e4 e5 1-0";

    fn identity() -> AccountIdentity {
        AccountIdentity {
            platform: super::super::Platform::Lichess,
            username: "José".into(),
            platform_user_id: "jose".into(),
        }
    }

    fn ndjson_line(id: &str) -> String {
        serde_json::json!({
            "id": id,
            "status": "mate",
            "createdAt": 1_788_000_123_000i64,
            "pgn": format!(
                "[Event \"Test\"]\n[Site \"https://lichess.org/{id}\"]\n\
                 [White \"José\"]\n[Black \"Opponent\"]\n\n1. e4 e5 1-0"
            ),
            "players": {
                "white": { "user": { "id": "jose", "name": "José" } },
                "black": { "user": { "id": "opp", "name": "Opponent" } },
            },
        })
        .to_string()
    }

    fn body_failure(timeout: bool) -> HttpBodyFailure {
        HttpBodyFailure {
            message: "error decoding response body".into(),
            chain: if timeout {
                "error decoding response body: request or response body error: operation timed out"
                    .into()
            } else {
                "error decoding response body: hyper legacy error: connection reset by peer".into()
            },
            is_timeout: timeout,
            is_connect: false,
            is_body: true,
            is_decode: true,
            status: 200,
            content_type: Some("application/x-ndjson".into()),
            content_encoding: None,
            content_length: None,
        }
    }

    #[test]
    fn a_game_split_one_byte_at_a_time_is_reassembled() {
        let mut reader = PgnFrameReader::new();
        let mut frames = Vec::new();
        for byte in GAME.as_bytes() {
            frames.extend(reader.push(&[*byte]));
        }
        assert!(frames.is_empty(), "no separator yet");
        frames.extend(reader.push(b"\n\n\n"));
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].replace('\r', ""), GAME);
        assert!(reader.finish().is_empty());
    }

    #[test]
    fn multiple_games_and_crlf_are_split_correctly() {
        let mut reader = PgnFrameReader::new();
        let body = format!("{GAME}\r\n\r\n\r\n{GAME}\r\n\r\n\r\n").replace('\n', "\r\n");
        let frames = reader.push(body.as_bytes());
        assert_eq!(frames.len(), 2);
        assert!(frames[0].contains("1. e4 e5"));
        assert!(frames[1].contains("1. e4 e5"));
    }

    #[test]
    fn a_bom_split_across_chunks_is_stripped() {
        let mut reader = PgnFrameReader::new();
        assert!(reader.push(&[0xEF]).is_empty());
        assert!(reader.push(&[0xBB, 0xBF]).is_empty());
        let frames = reader.push(format!("{GAME}\n\n\n").as_bytes());
        assert_eq!(frames.len(), 1);
        assert!(frames[0].starts_with("[Event"));
        assert!(!frames[0].contains('\u{feff}'));
    }

    #[test]
    fn a_truncated_game_is_not_emitted_as_complete() {
        let mut reader = PgnFrameReader::new();
        assert!(reader.push(b"[Event \"x\"]\n\n1. e4").is_empty());
        assert!(reader.finish().is_empty());
    }

    #[test]
    fn unicode_names_survive_a_chunk_boundary_inside_a_character() {
        let mut reader = PgnFrameReader::new();
        let bytes = GAME.as_bytes();
        let split = GAME.find('é').unwrap() + 1;
        let mut frames = reader.push(&bytes[..split]);
        frames.extend(reader.push(&bytes[split..]));
        frames.extend(reader.push(b"\n\n\n"));
        assert_eq!(frames.len(), 1);
        assert!(frames[0].contains("José"));
    }

    #[tokio::test]
    async fn a_stream_is_consumed_in_bounded_batches() {
        use futures_util::stream;

        let body = format!("{GAME}\n\n\n{GAME}\n\n\n{GAME}\n\n\n");
        let chunks: Vec<Result<Bytes, String>> = body
            .as_bytes()
            .chunks(7)
            .map(|chunk| Ok(Bytes::copy_from_slice(chunk)))
            .collect();
        let stream = stream::iter(chunks);
        let mut batches = Vec::new();
        let stats = consume_lichess_stream(
            stream,
            &identity(),
            2,
            &CancelToken::new(),
            |games, finished| {
                batches.push((games.len(), finished));
                Ok(())
            },
            |_| {},
        )
        .await
        .unwrap();
        assert_eq!(stats.received, 3);
        assert_eq!(stats.parsed, 3);
        assert_eq!(batches, vec![(2, false), (1, true)]);
    }

    #[tokio::test]
    async fn cancellation_stops_the_stream_and_keeps_committed_batches() {
        use futures_util::stream;

        let body = format!("{GAME}\n\n\n{GAME}\n\n\n");
        let chunks: Vec<Result<Bytes, String>> = body
            .as_bytes()
            .chunks(11)
            .map(|chunk| Ok(Bytes::copy_from_slice(chunk)))
            .collect();
        let token = CancelToken::new();
        let stream = stream::iter(chunks);
        let mut calls = 0;
        let result = consume_lichess_stream(
            stream,
            &identity(),
            1,
            &token,
            |_, _| {
                calls += 1;
                Ok(())
            },
            |_| {
                token.cancel();
            },
        )
        .await;
        assert!(result.is_err());
        assert!(result.unwrap_err().to_string().contains("cancelled"));
        assert!(calls <= 1, "a cancelled run must not commit more batches");
    }

    #[tokio::test]
    async fn a_channel_consumer_emits_bounded_batches_and_a_final_checkpoint() {
        use futures_util::stream;

        let body = format!("{GAME}\n\n\n{GAME}\n\n\nnot a pgn document\n\n\n{GAME}\n\n\n");
        let chunks: Vec<Result<Bytes, String>> = body
            .as_bytes()
            .chunks(13)
            .map(|chunk| Ok(Bytes::copy_from_slice(chunk)))
            .collect();
        let (tx, mut rx) = mpsc::channel(8);
        let identity = identity();
        let started = Instant::now();
        let consumer = tokio::spawn(async move {
            consume_lichess_stream_channel(
                stream::iter(chunks),
                &identity,
                2,
                &CancelToken::new(),
                started,
                tx,
            )
            .await
        });

        let mut events = Vec::new();
        while let Some(event) = rx.recv().await {
            let done = matches!(event, StreamEvent::Ended { .. });
            events.push(event);
            if done {
                break;
            }
        }
        let stats = consumer.await.unwrap().unwrap();

        assert_eq!(stats.received, 4);
        assert_eq!(stats.parsed, 3);
        assert_eq!(stats.rejected, 1, "a bad frame must not lose the rest");
        assert!(matches!(
            events.first(),
            Some(StreamEvent::Receiving { .. })
        ));
        assert!(matches!(events.last(), Some(StreamEvent::Ended { .. })));

        let batches: Vec<(usize, bool)> = events
            .iter()
            .filter_map(|event| match event {
                StreamEvent::Batch {
                    games, finished, ..
                } => Some((games.len(), *finished)),
                _ => None,
            })
            .collect();
        assert_eq!(batches, vec![(2, false), (1, true)]);

        let final_batch = events
            .iter()
            .find_map(|event| match event {
                StreamEvent::Batch { finished: true, .. } => Some(event),
                _ => None,
            })
            .unwrap();
        match final_batch {
            StreamEvent::Batch {
                stats,
                first_game_ms,
                ..
            } => {
                assert_eq!(stats.received, 4);
                assert_eq!(stats.parsed, 3);
                assert_eq!(stats.rejected, 1);
                assert!(first_game_ms.is_some());
            }
            _ => unreachable!(),
        }
    }

    #[test]
    fn ndjson_objects_split_across_byte_chunks_are_reassembled() {
        let body = format!("{}\n{}\n", ndjson_line("abcd1234"), ndjson_line("efgh5678"));
        let mut reader = NdjsonLineReader::new();
        let mut lines = Vec::new();
        for byte in body.as_bytes() {
            lines.extend(reader.push(&[*byte]));
        }
        assert_eq!(lines.len(), 2);
        assert!(lines[0].contains("abcd1234"));
        assert!(lines[1].contains("efgh5678"));
        assert!(reader.finish().is_empty());
    }

    #[test]
    fn multiple_ndjson_lines_and_empty_lines_in_one_chunk() {
        let first = ndjson_line("abcd1234");
        let second = ndjson_line("efgh5678");
        let body = format!("\n{first}\n\n\n{second}\n\n");
        let mut reader = NdjsonLineReader::new();
        let lines = reader.push(body.as_bytes());
        assert_eq!(lines.len(), 2, "blank lines are ignored");
        assert_eq!(lines[0], first);
        assert_eq!(lines[1], second);
    }

    #[test]
    fn a_final_ndjson_line_without_a_newline_is_emitted() {
        let first = ndjson_line("abcd1234");
        let second = ndjson_line("efgh5678");
        let mut reader = NdjsonLineReader::new();
        let mut lines = reader.push(format!("{first}\n{second}").as_bytes());
        assert_eq!(lines, vec![first]);
        lines.extend(reader.finish());
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[1], second);
    }

    #[tokio::test]
    async fn an_ndjson_stream_counts_malformed_lines_without_losing_games() {
        use futures_util::stream;

        let good = ndjson_line("abcd1234");
        let body = format!("not json\n{good}\n{{}}\n{good}\n");
        let chunks: Vec<Result<Bytes, HttpBodyFailure>> = body
            .as_bytes()
            .chunks(9)
            .map(|chunk| Ok(Bytes::copy_from_slice(chunk)))
            .collect();
        let (tx, mut rx) = mpsc::channel(32);
        let stats = consume_lichess_ndjson_stream_channel(
            stream::iter(chunks),
            &identity(),
            1,
            &CancelToken::new(),
            Instant::now(),
            tx.clone(),
        )
        .await
        .expect("stream");
        drop(tx);

        assert_eq!(stats.lines, 4);
        assert_eq!(stats.received, 4);
        assert_eq!(stats.parsed, 2);
        assert_eq!(stats.rejected, 2, "both malformed lines are reported");
        assert_eq!(stats.bytes_received, body.len() as u64);
        let mut events = Vec::new();
        while let Ok(event) = rx.try_recv() {
            events.push(event);
        }
        let batches: Vec<(usize, bool)> = events
            .iter()
            .filter_map(|event| match event {
                StreamEvent::Batch {
                    games, finished, ..
                } => Some((games.len(), *finished)),
                _ => None,
            })
            .collect();
        assert_eq!(batches, vec![(1, false), (1, false), (0, true)]);
    }

    #[tokio::test]
    async fn a_timeout_after_several_chunks_keeps_earlier_batches_and_reports_context() {
        use futures_util::stream;

        let first = ndjson_line("abcd1234");
        let second = ndjson_line("efgh5678");
        let first_bytes = format!("{first}\n");
        let second_bytes = format!("{second}\n");
        let chunks: Vec<Result<Bytes, HttpBodyFailure>> = vec![
            Ok(Bytes::copy_from_slice(first_bytes.as_bytes())),
            Ok(Bytes::copy_from_slice(second_bytes.as_bytes())),
            Err(body_failure(true)),
        ];
        let (tx, rx) = mpsc::channel(16);
        let error = consume_lichess_ndjson_stream_channel(
            stream::iter(chunks),
            &identity(),
            1,
            &CancelToken::new(),
            Instant::now(),
            tx,
        )
        .await
        .expect_err("the body failure must surface");
        drop(rx);

        assert_eq!(error.kind, PlatformErrorKind::Network);
        let message = error.to_string();
        assert!(message.contains("timeout=true"), "{message}");
        assert!(message.contains("http_status=200"), "{message}");
        assert!(
            message.contains("content_type=application/x-ndjson"),
            "{message}"
        );
        assert!(message.contains("operation timed out"), "{message}");
        assert!(
            message.contains(&format!(
                "bytes_received={}",
                first_bytes.len() + second_bytes.len()
            )),
            "{message}"
        );
        assert!(message.contains("complete_lines=2"), "{message}");
        assert!(message.contains("games_parsed=2"), "{message}");
    }

    #[tokio::test]
    async fn a_connection_reset_after_a_chunk_is_not_reported_as_a_timeout() {
        use futures_util::stream;

        let chunks: Vec<Result<Bytes, HttpBodyFailure>> =
            vec![Ok(Bytes::from_static(b"\n")), Err(body_failure(false))];
        let (tx, _rx) = mpsc::channel(4);
        let error = consume_lichess_ndjson_stream_channel(
            stream::iter(chunks),
            &identity(),
            1,
            &CancelToken::new(),
            Instant::now(),
            tx,
        )
        .await
        .expect_err("the body failure must surface");
        let message = error.to_string();
        assert!(message.contains("timeout=false"), "{message}");
        assert!(message.contains("decode=true"), "{message}");
        assert!(message.contains("connection reset by peer"), "{message}");
    }
}
