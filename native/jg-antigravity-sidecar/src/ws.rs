//! 精简 RFC 6455 WebSocket 客户端（仅用于连接本机 127.0.0.1 localharness.exe）。

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use sha1::{Digest, Sha1};
use tokio::io::{AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use uuid::Uuid;

pub struct WsClient {
    reader: BufReader<tokio::net::tcp::OwnedReadHalf>,
    writer: tokio::net::tcp::OwnedWriteHalf,
}

impl WsClient {
    pub async fn connect(host: &str, port: u16, api_key: &str) -> Result<Self, String> {
        let addr = format!("{host}:{port}");
        let mut stream = TcpStream::connect(&addr)
            .await
            .map_err(|e| format!("连接 {addr} 失败: {e}"))?;
        let _ = stream.set_nodelay(true);

        let key_bytes = Uuid::new_v4().into_bytes();
        let ws_key = B64.encode(key_bytes);

        let req = format!(
            "GET / HTTP/1.1\r\n\
             Host: {host}:{port}\r\n\
             Upgrade: websocket\r\n\
             Connection: Upgrade\r\n\
             Sec-WebSocket-Key: {ws_key}\r\n\
             Sec-WebSocket-Version: 13\r\n\
             x-goog-api-key: {api_key}\r\n\
             \r\n"
        );
        stream
            .write_all(req.as_bytes())
            .await
            .map_err(|e| format!("发送 WS 握手失败: {e}"))?;
        stream.flush().await.map_err(|e| format!("刷新 WS 握手失败: {e}"))?;

        let (read_half, write_half) = stream.into_split();
        let mut reader = BufReader::with_capacity(64 * 1024, read_half);

        // 读取 HTTP 响应头直到 \r\n\r\n
        let mut header_buf = Vec::with_capacity(512);
        let mut tmp = [0u8; 1];
        loop {
            let n = reader
                .read(&mut tmp)
                .await
                .map_err(|e| format!("读取 WS 握手响应失败: {e}"))?;
            if n == 0 {
                return Err("WS 握手连接被对端提前关闭".into());
            }
            header_buf.push(tmp[0]);
            if header_buf.len() >= 4 && &header_buf[header_buf.len() - 4..] == b"\r\n\r\n" {
                break;
            }
            if header_buf.len() > 16 * 1024 {
                return Err("WS 握手响应头过大".into());
            }
        }

        let headers = String::from_utf8_lossy(&header_buf);
        let first_line = headers.lines().next().unwrap_or("");
        if !first_line.contains(" 101 ") {
            return Err(format!("WS 握手失败: {first_line}"));
        }

        // 校验 Sec-WebSocket-Accept
        let mut hasher = Sha1::new();
        hasher.update(ws_key.as_bytes());
        hasher.update(b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11");
        let expected_accept = B64.encode(hasher.finalize());
        let accept_ok = headers.lines().any(|line| {
            let lower = line.to_ascii_lowercase();
            lower.starts_with("sec-websocket-accept:")
                && line.split_once(':').map(|(_, v)| v.trim()) == Some(expected_accept.as_str())
        });
        if !accept_ok {
            return Err("WS 握手 Sec-WebSocket-Accept 校验失败".into());
        }

        Ok(Self {
            reader,
            writer: write_half,
        })
    }

    pub async fn send_text(&mut self, text: &str) -> Result<(), String> {
        self.send_frame(0x1, text.as_bytes()).await
    }

    pub async fn send_pong(&mut self, payload: &[u8]) -> Result<(), String> {
        self.send_frame(0xA, payload).await
    }

    pub async fn send_close(&mut self) -> Result<(), String> {
        self.send_frame(0x8, &[]).await
    }

    async fn send_frame(&mut self, opcode: u8, payload: &[u8]) -> Result<(), String> {
        let len = payload.len();
        let mut header = Vec::with_capacity(14);
        header.push(0x80 | (opcode & 0x0F)); // FIN + opcode
        if len < 126 {
            header.push(0x80 | (len as u8)); // MASK=1
        } else if len <= u16::MAX as usize {
            header.push(0x80 | 126);
            header.extend_from_slice(&(len as u16).to_be_bytes());
        } else {
            header.push(0x80 | 127);
            header.extend_from_slice(&(len as u64).to_be_bytes());
        }

        let mask = Uuid::new_v4().into_bytes();
        let mask_key = [mask[0], mask[1], mask[2], mask[3]];
        header.extend_from_slice(&mask_key);

        let mut masked = Vec::with_capacity(len);
        for (i, &b) in payload.iter().enumerate() {
            masked.push(b ^ mask_key[i & 3]);
        }

        self.writer
            .write_all(&header)
            .await
            .map_err(|e| format!("发送 WS 帧头失败: {e}"))?;
        if !masked.is_empty() {
            self.writer
                .write_all(&masked)
                .await
                .map_err(|e| format!("发送 WS 帧体失败: {e}"))?;
        }
        self.writer
            .flush()
            .await
            .map_err(|e| format!("刷新 WS 帧失败: {e}"))?;
        Ok(())
    }

    /// 读取一条完整文本消息（自动拼装分片帧、响应 Ping，Close/EOF 返回 Ok(None)）。
    pub async fn recv_text(&mut self) -> Result<Option<String>, String> {
        let mut message = Vec::new();
        let mut in_fragment = false;
        loop {
            let mut h2 = [0u8; 2];
            if self.reader.read_exact(&mut h2).await.is_err() {
                return Ok(None);
            }
            let fin = (h2[0] & 0x80) != 0;
            let opcode = h2[0] & 0x0F;
            let masked = (h2[1] & 0x80) != 0;
            let mut payload_len = (h2[1] & 0x7F) as u64;

            if payload_len == 126 {
                let mut ext = [0u8; 2];
                self.reader
                    .read_exact(&mut ext)
                    .await
                    .map_err(|e| format!("读取 WS 16-bit 长度失败: {e}"))?;
                payload_len = u16::from_be_bytes(ext) as u64;
            } else if payload_len == 127 {
                let mut ext = [0u8; 8];
                self.reader
                    .read_exact(&mut ext)
                    .await
                    .map_err(|e| format!("读取 WS 64-bit 长度失败: {e}"))?;
                payload_len = u64::from_be_bytes(ext);
            }

            let mut mask_key = [0u8; 4];
            if masked {
                self.reader
                    .read_exact(&mut mask_key)
                    .await
                    .map_err(|e| format!("读取 WS mask 失败: {e}"))?;
            }

            let mut payload = vec![0u8; payload_len as usize];
            if payload_len > 0 {
                self.reader
                    .read_exact(&mut payload)
                    .await
                    .map_err(|e| format!("读取 WS payload 失败: {e}"))?;
                if masked {
                    for (i, b) in payload.iter_mut().enumerate() {
                        *b ^= mask_key[i & 3];
                    }
                }
            }

            match opcode {
                0x8 => return Ok(None), // Close
                0x9 => {
                    // Ping -> Pong
                    let _ = self.send_pong(&payload).await;
                }
                0xA => {
                    // Pong -> ignore
                }
                0x1 | 0x2 => {
                    if in_fragment {
                        message.extend_from_slice(&payload);
                    } else {
                        message = payload;
                    }
                    if fin {
                        return Ok(Some(String::from_utf8_lossy(&message).into_owned()));
                    }
                    in_fragment = true;
                }
                0x0 => {
                    message.extend_from_slice(&payload);
                    if fin {
                        return Ok(Some(String::from_utf8_lossy(&message).into_owned()));
                    }
                }
                _ => {}
            }
        }
    }
}
