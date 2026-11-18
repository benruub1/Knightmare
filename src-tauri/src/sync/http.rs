// A tiny blocking HTTP seam for the platform adapters.
//
// The adapters must be testable without the network, so they talk to this
// trait instead of `reqwest` directly. Production uses `ReqwestHttpClient`;
// tests use a fake that records requests and returns canned responses.
//
// Blocking (rather than async) is deliberate: the database is synchronous and
// guarded by one mutex, and the import service is designed to run on its own
// worker thread. Keeping the adapter synchronous avoids mixing two runtimes
// and lets a batch finish before the next one starts.

use std::fmt;
use std::pin::Pin;
use std::sync::{Once, OnceLock};
use std::time::Duration;

use bytes::Bytes;
use futures_util::{Stream, StreamExt};

/// A GET request the adapter wants to make.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HttpRequest {
    pub url: String,
    pub headers: Vec<(String, String)>,
}

impl HttpRequest {
    pub fn get(url: impl Into<String>) -> Self {
        Self {
            url: url.into(),
            headers: Vec::new(),
        }
    }

    /// Add a header, replacing an earlier one with the same (case-insensitive)
    /// name.
    pub fn header(mut self, name: &str, value: impl Into<String>) -> Self {
        let value = value.into();
        self.headers
            .retain(|(existing, _)| !existing.eq_ignore_ascii_case(name));
        self.headers.push((name.to_string(), value));
        self
    }

    /// Read a header back; used by the adapter request-construction tests.
    #[allow(dead_code)]
    pub fn header_value(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(existing, _)| existing.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
}

/// A response body and the parts of the response the adapters need.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct HttpResponse {
    pub status: u16,
    pub body: String,
    pub headers: Vec<(String, String)>,
}

impl HttpResponse {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(existing, _)| existing.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
}

/// The transport an adapter uses. Implementors must be usable from the sync
/// worker thread.
pub trait HttpClient: Send + Sync {
    fn get(&self, request: &HttpRequest) -> Result<HttpResponse, String>;
}

/// Identifies the app in every request. Lichess and Chess.com both ask for a
/// descriptive User-Agent and may reject anonymous clients without one.
pub const USER_AGENT: &str = "Knightmare/0.0.1 (chess analysis desktop app)";

/// `rustls-no-provider` leaves the crypto provider to the application. Both
/// HTTP clients install `ring` once; a second call is harmless.
pub fn install_crypto_provider() {
    static INSTALL: Once = Once::new();
    INSTALL.call_once(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

/// reqwest-backed client used by the real commands.
pub struct ReqwestHttpClient {
    client: reqwest::blocking::Client,
}

impl ReqwestHttpClient {
    pub fn new() -> Result<Self, String> {
        install_crypto_provider();

        let client = reqwest::blocking::Client::builder()
            .user_agent(USER_AGENT)
            .timeout(Duration::from_secs(20))
            .connect_timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::limited(5))
            .build()
            .map_err(|error| format!("cannot create HTTP client: {error}"))?;
        Ok(Self { client })
    }
}

impl HttpClient for ReqwestHttpClient {
    fn get(&self, request: &HttpRequest) -> Result<HttpResponse, String> {
        let mut builder = self.client.get(&request.url);
        for (name, value) in &request.headers {
            builder = builder.header(name, value);
        }
        let response = builder.send().map_err(|error| socket_error(&error))?;
        let status = response.status().as_u16();
        let headers = response
            .headers()
            .iter()
            .map(|(name, value)| {
                (
                    name.as_str().to_string(),
                    value.to_str().unwrap_or_default().to_string(),
                )
            })
            .collect();
        let body = response
            .text()
            .map_err(|error| format!("cannot read the response body: {error}"))?;
        Ok(HttpResponse {
            status,
            body,
            headers,
        })
    }
}

/// Turn reqwest's nested error into one readable sentence. The full error
/// chain matters here: "error sending request" alone hides DNS, TLS and
/// timeout causes that the user can act on.
fn socket_error(error: &reqwest::Error) -> String {
    format!("network request failed: {}", error_chain(error))
}

/// A failure while reading a streamed response body.
///
/// Reqwest maps *all* body-stream errors to `ErrorKind::Decode` in
/// `bytes_stream()`, so the top-level text "error decoding response body" is
/// not enough to tell a timeout from a dropped connection. The classification
/// flags and the full source chain are kept here instead of being flattened
/// into a string before the caller can see them.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HttpBodyFailure {
    pub message: String,
    pub chain: String,
    pub is_timeout: bool,
    pub is_connect: bool,
    pub is_body: bool,
    pub is_decode: bool,
    pub status: u16,
    pub content_type: Option<String>,
    pub content_encoding: Option<String>,
    pub content_length: Option<String>,
}

impl HttpBodyFailure {
    pub fn from_reqwest(error: &reqwest::Error, status: u16, headers: &[(String, String)]) -> Self {
        Self {
            message: error.to_string(),
            chain: error_chain(error),
            is_timeout: error.is_timeout(),
            is_connect: error.is_connect(),
            is_body: error.is_body(),
            is_decode: error.is_decode(),
            status,
            content_type: header_value(headers, "content-type"),
            content_encoding: header_value(headers, "content-encoding"),
            content_length: header_value(headers, "content-length"),
        }
    }
}

impl fmt::Display for HttpBodyFailure {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            formatter,
            "response body failed [timeout={}, connect={}, body={}, decode={}] http_status={}",
            self.is_timeout, self.is_connect, self.is_body, self.is_decode, self.status
        )?;
        for (name, value) in [
            ("content_type", &self.content_type),
            ("content_encoding", &self.content_encoding),
            ("content_length", &self.content_length),
        ] {
            if let Some(value) = value {
                write!(formatter, " {name}={value}")?;
            }
        }
        write!(formatter, ": {}", self.chain)
    }
}

/// Case-insensitive header lookup. Values are copied out of the response before
/// the body stream is handed to the reader.
fn header_value(headers: &[(String, String)], name: &str) -> Option<String> {
    headers
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.clone())
        .filter(|value| !value.trim().is_empty())
}

/// Flatten the entire `std::error::Error` chain, de-duplicating repeated text.
fn error_chain(error: &reqwest::Error) -> String {
    let mut parts = vec![error.to_string()];
    let mut source = std::error::Error::source(error);
    while let Some(cause) = source {
        let text = cause.to_string();
        if !text.is_empty() && !parts.iter().any(|part| part.contains(&text)) {
            parts.push(text);
        }
        source = cause.source();
    }
    parts.join(": ")
}

/// A response whose body is still arriving. Adapters inspect the status and
/// headers first, then forward the byte stream to the incremental reader.
pub struct StreamResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Pin<Box<dyn Stream<Item = Result<Bytes, HttpBodyFailure>> + Send>>,
}

/// Async transport for streaming retrieval.
///
/// Only the retrieval layer uses this client. Database work stays on the
/// caller's blocking thread, and the async runtime that drives these futures
/// is owned by `sync::runtime`, never Tauri's shared runtime.
#[derive(Clone)]
pub struct AsyncHttpClient {
    client: reqwest::Client,
}

impl AsyncHttpClient {
    pub fn new() -> Result<Self, String> {
        install_crypto_provider();
        // A Lichess export is one long response. `Client::timeout` is a TOTAL
        // deadline that includes streaming the body, so it kills a healthy
        // multi-minute export. `read_timeout` bounds only a single read and
        // resets after every chunk, which is the timeout that actually detects
        // a stalled connection.
        let client = reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .read_timeout(Duration::from_secs(300))
            .connect_timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::limited(5))
            .build()
            .map_err(|error| format!("cannot create HTTP client: {error}"))?;
        Ok(Self { client })
    }

    /// Read a bounded JSON response. Archives are one month each, so unlike a
    /// whole Lichess history they are safe to hold in memory while parsing.
    /// A total deadline is still correct here because the body is small.
    pub async fn get_body(&self, request: &HttpRequest) -> Result<HttpResponse, String> {
        let mut builder = self.client.get(&request.url);
        for (name, value) in &request.headers {
            builder = builder.header(name, value);
        }
        let response = self
            .send_stream(builder.timeout(Duration::from_secs(300)))
            .await?;
        let mut body = Vec::new();
        let mut stream = response.body;
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|failure| failure.to_string())?;
            body.extend_from_slice(&chunk);
        }
        Ok(HttpResponse {
            status: response.status,
            headers: response.headers,
            body: String::from_utf8_lossy(&body).into_owned(),
        })
    }

    pub async fn get_stream(&self, request: &HttpRequest) -> Result<StreamResponse, String> {
        let mut builder = self.client.get(&request.url);
        for (name, value) in &request.headers {
            builder = builder.header(name, value);
        }
        self.send_stream(builder).await
    }

    /// Send a prepared request and return its still-open body. Every body error
    /// carries the response metadata so failures late in a large export are
    /// diagnosable.
    async fn send_stream(
        &self,
        builder: reqwest::RequestBuilder,
    ) -> Result<StreamResponse, String> {
        let response = builder.send().await.map_err(|error| socket_error(&error))?;
        let status = response.status().as_u16();
        let headers: Vec<(String, String)> = response
            .headers()
            .iter()
            .map(|(name, value)| {
                (
                    name.as_str().to_string(),
                    value.to_str().unwrap_or_default().to_string(),
                )
            })
            .collect();
        // The metadata is cloned into the stream error so a failure after
        // thousands of games still says what the server sent and why Reqwest
        // stopped reading it.
        let failure_metadata = headers.clone();
        let body = response.bytes_stream().map(move |item| {
            item.map_err(|error| HttpBodyFailure::from_reqwest(&error, status, &failure_metadata))
        });
        Ok(StreamResponse {
            status,
            headers,
            body: Box::pin(body),
        })
    }
}

/// A process-wide runtime dedicated to online retrieval.
///
/// Tauri's runtime is used by the UI and IPC. Running a multi-minute download
/// there would starve it, so streaming commands drive their futures on this
/// independent runtime instead. It is created lazily and reused for every
/// account synchronisation.
pub fn retrieval_runtime() -> &'static tokio::runtime::Runtime {
    static RUNTIME: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("cannot build the retrieval runtime")
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::Mutex;

    /// A transport that records requests and replays canned responses. It is
    /// the only HTTP implementation the adapter tests use, so the suite never
    /// depends on a live API.
    #[derive(Default)]
    pub struct FakeHttp {
        responses: Mutex<VecDeque<Result<HttpResponse, String>>>,
        requests: Mutex<Vec<HttpRequest>>,
    }

    impl FakeHttp {
        pub fn with_responses(responses: Vec<HttpResponse>) -> Self {
            Self {
                responses: Mutex::new(responses.into_iter().map(Ok).collect()),
                requests: Mutex::new(Vec::new()),
            }
        }

        pub fn with_failures(failures: Vec<String>) -> Self {
            Self {
                responses: Mutex::new(failures.into_iter().map(Err).collect()),
                requests: Mutex::new(Vec::new()),
            }
        }

        pub fn requests(&self) -> Vec<HttpRequest> {
            self.requests.lock().expect("fake request log").clone()
        }
    }

    impl HttpClient for FakeHttp {
        fn get(&self, request: &HttpRequest) -> Result<HttpResponse, String> {
            self.requests
                .lock()
                .expect("fake request log")
                .push(request.clone());
            self.responses
                .lock()
                .expect("fake responses")
                .pop_front()
                .unwrap_or_else(|| Err("fake HTTP: no response queued".into()))
        }
    }

    #[test]
    fn headers_are_replaced_case_insensitively() {
        let request = HttpRequest::get("https://example.test/")
            .header("Accept", "text/plain")
            .header("accept", "application/json");
        assert_eq!(request.headers.len(), 1);
        assert_eq!(request.header_value("ACCEPT"), Some("application/json"));
    }

    #[test]
    fn a_body_failure_keeps_its_classification_and_context() {
        let failure = HttpBodyFailure {
            message: "error decoding response body".into(),
            chain:
                "error decoding response body: request or response body error: operation timed out"
                    .into(),
            is_timeout: true,
            is_connect: false,
            is_body: true,
            is_decode: true,
            status: 200,
            content_type: Some("application/x-ndjson".into()),
            content_encoding: None,
            content_length: None,
        };
        let text = failure.to_string();
        assert!(text.contains("timeout=true"), "{text}");
        assert!(text.contains("connect=false"), "{text}");
        assert!(text.contains("body=true"), "{text}");
        assert!(text.contains("decode=true"), "{text}");
        assert!(text.contains("http_status=200"), "{text}");
        assert!(text.contains("content_type=application/x-ndjson"), "{text}");
        assert!(text.contains("operation timed out"), "{text}");
    }

    #[test]
    fn response_headers_are_looked_up_case_insensitively() {
        let response = HttpResponse {
            status: 429,
            headers: vec![("Retry-After".into(), "12".into())],
            ..Default::default()
        };
        assert_eq!(response.header("retry-after"), Some("12"));
        assert_eq!(response.header("missing"), None);
    }
}
