//! 零依赖 Protobuf 线格式编解码（仅覆盖 localharness stdio 握手的 InputConfig / ClientInfo / OutputConfig）。

fn encode_varint(buf: &mut Vec<u8>, mut val: u64) {
    loop {
        let mut byte = (val & 0x7f) as u8;
        val >>= 7;
        if val != 0 {
            byte |= 0x80;
        }
        buf.push(byte);
        if val == 0 {
            break;
        }
    }
}

fn encode_key(buf: &mut Vec<u8>, field_num: u32, wire_type: u8) {
    encode_varint(buf, ((field_num as u64) << 3) | (wire_type as u64));
}

fn encode_string(buf: &mut Vec<u8>, field_num: u32, val: &str) {
    if val.is_empty() {
        return;
    }
    encode_key(buf, field_num, 2);
    encode_varint(buf, val.len() as u64);
    buf.extend_from_slice(val.as_bytes());
}

fn encode_bytes_msg(buf: &mut Vec<u8>, field_num: u32, msg: &[u8]) {
    if msg.is_empty() {
        return;
    }
    encode_key(buf, field_num, 2);
    encode_varint(buf, msg.len() as u64);
    buf.extend_from_slice(msg);
}

fn decode_varint(data: &[u8], pos: &mut usize) -> Result<u64, String> {
    let mut result = 0u64;
    let mut shift = 0u32;
    loop {
        if *pos >= data.len() {
            return Err("Protobuf varint 数据意外截断".into());
        }
        let byte = data[*pos];
        *pos += 1;
        result |= ((byte & 0x7f) as u64) << shift;
        if byte & 0x80 == 0 {
            return Ok(result);
        }
        shift += 7;
        if shift >= 64 {
            return Err("Protobuf varint 溢出".into());
        }
    }
}

pub struct ClientInfo<'a> {
    pub language: &'a str,
    pub version: &'a str,
    pub language_version: &'a str,
    pub os: &'a str,
    pub os_version: &'a str,
}

impl<'a> ClientInfo<'a> {
    pub fn encode(&self) -> Vec<u8> {
        let mut buf = Vec::with_capacity(64);
        encode_string(&mut buf, 1, self.language);
        encode_string(&mut buf, 2, self.version);
        encode_string(&mut buf, 3, self.language_version);
        encode_string(&mut buf, 4, self.os);
        encode_string(&mut buf, 5, self.os_version);
        buf
    }
}

pub fn encode_input_config(storage_directory: &str, client_info: &ClientInfo<'_>) -> Vec<u8> {
    let mut buf = Vec::with_capacity(128);
    encode_string(&mut buf, 1, storage_directory);
    let info_bytes = client_info.encode();
    encode_bytes_msg(&mut buf, 4, &info_bytes);
    buf
}

#[derive(Debug, Default)]
pub struct OutputConfig {
    pub port: i32,
    pub api_key: String,
}

pub fn decode_output_config(data: &[u8]) -> Result<OutputConfig, String> {
    let mut out = OutputConfig::default();
    let mut pos = 0;
    while pos < data.len() {
        let key = decode_varint(data, &mut pos)?;
        let field_num = (key >> 3) as u32;
        let wire_type = (key & 0x07) as u8;
        match (field_num, wire_type) {
            (1, 0) => {
                out.port = decode_varint(data, &mut pos)? as i32;
            }
            (2, 2) => {
                let len = decode_varint(data, &mut pos)? as usize;
                if pos + len > data.len() {
                    return Err("OutputConfig api_key 长度越界".into());
                }
                out.api_key = String::from_utf8_lossy(&data[pos..pos + len]).into_owned();
                pos += len;
            }
            (_, 0) => {
                let _ = decode_varint(data, &mut pos)?;
            }
            (_, 1) => {
                if pos + 8 > data.len() {
                    return Err("OutputConfig fixed64 越界".into());
                }
                pos += 8;
            }
            (_, 2) => {
                let len = decode_varint(data, &mut pos)? as usize;
                if pos + len > data.len() {
                    return Err("OutputConfig bytes 越界".into());
                }
                pos += len;
            }
            (_, 5) => {
                if pos + 4 > data.len() {
                    return Err("OutputConfig fixed32 越界".into());
                }
                pos += 4;
            }
            _ => {
                return Err(format!("OutputConfig 未知 wire_type={wire_type}"));
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_output_config() {
        let mut buf = Vec::new();
        encode_key(&mut buf, 1, 0);
        encode_varint(&mut buf, 54321);
        encode_string(&mut buf, 2, "secret-key-xyz");
        let parsed = decode_output_config(&buf).unwrap();
        assert_eq!(parsed.port, 54321);
        assert_eq!(parsed.api_key, "secret-key-xyz");
    }
}
