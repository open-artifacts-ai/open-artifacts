//! TLS for `rune-http`: Rune ships no public connector, so this wraps `rustls` with the
//! operating system's trusted roots. Certificate and host name verification stay on.

use std::io::{self, Read, Write};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use rune_http::{Error, IoStream, TlsConnector};
use rustls::pki_types::ServerName;
use rustls::{ClientConfig, ClientConnection, RootCertStore, StreamOwned};

struct Stream(StreamOwned<ClientConnection, Box<dyn IoStream>>);

impl Read for Stream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.0.read(buf)
    }
}

impl Write for Stream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.write(buf)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}

impl IoStream for Stream {
    fn set_read_timeout(&mut self, timeout: Option<Duration>) -> io::Result<()> {
        self.0.sock.set_read_timeout(timeout)
    }

    fn set_write_timeout(&mut self, timeout: Option<Duration>) -> io::Result<()> {
        self.0.sock.set_write_timeout(timeout)
    }
}

fn config() -> Option<Arc<ClientConfig>> {
    static CONFIG: OnceLock<Option<Arc<ClientConfig>>> = OnceLock::new();
    CONFIG
        .get_or_init(|| {
            let mut roots = RootCertStore::empty();
            roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
            // `ring` builds with a plain C compiler on all three targets. rustls marks it
            // deprecated for lacking post-quantum key exchange; `aws-lc-rs` needs CMake.
            #[allow(deprecated)]
            let provider = Arc::new(rustls::crypto::ring::default_provider());
            ClientConfig::builder_with_provider(provider)
                .with_safe_default_protocol_versions()
                .ok()
                .map(|b| Arc::new(b.with_root_certificates(roots).with_no_client_auth()))
        })
        .clone()
}

#[derive(Debug, Default)]
pub struct SystemTrustTls;

impl TlsConnector for SystemTrustTls {
    fn connect(
        &self,
        host: &str,
        stream: Box<dyn IoStream>,
    ) -> rune_http::Result<Box<dyn IoStream>> {
        let fail = |what: &str| Error::Tls(what.to_owned());
        let name = ServerName::try_from(host.to_owned()).map_err(|_| fail("Invalid host name"))?;
        let config = config().ok_or_else(|| fail("TLS is unavailable"))?;
        let connection =
            ClientConnection::new(config, name).map_err(|_| fail("TLS setup failed"))?;
        Ok(Box::new(Stream(StreamOwned::new(connection, stream))))
    }
}
