//! Ultra-fast pure-Rust ZIP (STORE method) encoder & reader for portable `.mockup` files.
//! Zero-compression storage means 4K/8K WebP/PNG blobs pack and unpack in milliseconds!

pub fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &byte in data {
        crc ^= byte as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320u32 & mask);
        }
    }
    !crc
}

/// Computes exact output byte length for a ZIP archive given entry name & data sizes.
pub fn zip_measure_size(name_lens: &[u32], data_lens: &[u32]) -> usize {
    let count = name_lens.len().min(data_lens.len());
    let mut total = 22usize; // End of Central Directory (EOCD)
    for i in 0..count {
        let nl = name_lens[i] as usize;
        let dl = data_lens[i] as usize;
        // Local File Header (30 + nl) + data (dl) + Central Directory Entry (46 + nl)
        total += 30 + nl + dl + 46 + nl;
    }
    total
}

/// Writes a valid standard ZIP archive (method 0 = STORE) into `out_buf`.
/// `names_concat` contains UTF-8 filenames concatenated; `data_concat` contains payloads concatenated.
pub fn zip_store_encode(
    names_concat: &[u8],
    name_lens: &[u32],
    data_concat: &[u8],
    data_lens: &[u32],
    out_buf: &mut [u8],
) -> usize {
    let count = name_lens.len().min(data_lens.len());
    let mut cursor = 0usize;
    let mut name_off = 0usize;
    let mut data_off = 0usize;

    let mut local_offsets = Vec::with_capacity(count);
    let mut crcs = Vec::with_capacity(count);

    // 1. Local file headers + raw payloads
    for i in 0..count {
        let nl = name_lens[i] as usize;
        let dl = data_lens[i] as usize;
        if name_off + nl > names_concat.len() || data_off + dl > data_concat.len() {
            return 0;
        }
        let name = &names_concat[name_off..name_off + nl];
        let payload = &data_concat[data_off..data_off + dl];
        let checksum = crc32(payload);

        local_offsets.push(cursor as u32);
        crcs.push(checksum);

        if cursor + 30 + nl + dl > out_buf.len() {
            return 0;
        }

        write_u32(out_buf, cursor, 0x0403_4B50); // Local file header signature
        write_u16(out_buf, cursor + 4, 20); // Version needed
        write_u16(out_buf, cursor + 6, 0x0800); // UTF-8 filename flag
        write_u16(out_buf, cursor + 8, 0); // Method: STORE
        write_u16(out_buf, cursor + 10, 0); // Mod time
        write_u16(out_buf, cursor + 12, 0); // Mod date
        write_u32(out_buf, cursor + 14, checksum);
        write_u32(out_buf, cursor + 18, dl as u32);
        write_u32(out_buf, cursor + 22, dl as u32);
        write_u16(out_buf, cursor + 26, nl as u16);
        write_u16(out_buf, cursor + 28, 0); // Extra len
        cursor += 30;

        out_buf[cursor..cursor + nl].copy_from_slice(name);
        cursor += nl;
        out_buf[cursor..cursor + dl].copy_from_slice(payload);
        cursor += dl;

        name_off += nl;
        data_off += dl;
    }

    // 2. Central directory records
    let cd_start = cursor;
    name_off = 0;
    for i in 0..count {
        let nl = name_lens[i] as usize;
        let dl = data_lens[i] as usize;
        let name = &names_concat[name_off..name_off + nl];

        if cursor + 46 + nl > out_buf.len() {
            return 0;
        }

        write_u32(out_buf, cursor, 0x0201_4B50); // Central directory signature
        write_u16(out_buf, cursor + 4, 20); // Version made by
        write_u16(out_buf, cursor + 6, 20); // Version needed
        write_u16(out_buf, cursor + 8, 0x0800); // UTF-8 flag
        write_u16(out_buf, cursor + 10, 0); // Method: STORE
        write_u16(out_buf, cursor + 12, 0);
        write_u16(out_buf, cursor + 14, 0);
        write_u32(out_buf, cursor + 16, crcs[i]);
        write_u32(out_buf, cursor + 20, dl as u32);
        write_u32(out_buf, cursor + 24, dl as u32);
        write_u16(out_buf, cursor + 28, nl as u16);
        write_u16(out_buf, cursor + 30, 0); // Extra len
        write_u16(out_buf, cursor + 32, 0); // Comment len
        write_u16(out_buf, cursor + 34, 0); // Disk start
        write_u16(out_buf, cursor + 36, 0); // Internal attrs
        write_u32(out_buf, cursor + 38, 0); // External attrs
        write_u32(out_buf, cursor + 42, local_offsets[i]);
        cursor += 46;

        out_buf[cursor..cursor + nl].copy_from_slice(name);
        cursor += nl;
        name_off += nl;
    }

    let cd_size = cursor - cd_start;
    if cursor + 22 > out_buf.len() {
        return 0;
    }

    // 3. End of Central Directory (EOCD)
    write_u32(out_buf, cursor, 0x0605_4B50);
    write_u16(out_buf, cursor + 4, 0);
    write_u16(out_buf, cursor + 6, 0);
    write_u16(out_buf, cursor + 8, count as u16);
    write_u16(out_buf, cursor + 10, count as u16);
    write_u32(out_buf, cursor + 12, cd_size as u32);
    write_u32(out_buf, cursor + 16, cd_start as u32);
    write_u16(out_buf, cursor + 20, 0);
    cursor + 22
}

/// Parses a STORE ZIP buffer and writes 4 u32s per entry into `out_entries`:
/// `[name_offset, name_len, data_offset, data_len]`. Returns number of entries parsed.
pub fn zip_store_parse_toc(zip_bytes: &[u8], out_entries: &mut [u32]) -> usize {
    if zip_bytes.len() < 22 {
        return 0;
    }

    // Locate EOCD signature scanning backward up to 64KB
    let scan_min = zip_bytes.len().saturating_sub(65557);
    let mut eocd = None;
    let mut pos = zip_bytes.len() - 22;
    loop {
        if read_u32(zip_bytes, pos) == 0x0605_4B50 {
            eocd = Some(pos);
            break;
        }
        if pos == scan_min {
            break;
        }
        pos -= 1;
    }

    let eocd_pos = match eocd {
        Some(p) => p,
        None => return 0,
    };

    let entry_count = read_u16(zip_bytes, eocd_pos + 10) as usize;
    let cd_size = read_u32(zip_bytes, eocd_pos + 12) as usize;
    let cd_offset = read_u32(zip_bytes, eocd_pos + 16) as usize;
    // Support PNG+ZIP polyglot archives (`.mckp.png`) where a valid PNG preview precedes the ZIP!
    let base_offset = eocd_pos.saturating_sub(cd_size).saturating_sub(cd_offset);
    let mut cur = base_offset + cd_offset;
    let mut parsed = 0usize;

    for _ in 0..entry_count {
        if cur + 46 > zip_bytes.len() || read_u32(zip_bytes, cur) != 0x0201_4B50 {
            break;
        }
        let method = read_u16(zip_bytes, cur + 10);
        let comp_size = read_u32(zip_bytes, cur + 20) as usize;
        let nl = read_u16(zip_bytes, cur + 28) as usize;
        let extra = read_u16(zip_bytes, cur + 30) as usize;
        let comment = read_u16(zip_bytes, cur + 32) as usize;
        let local_off = base_offset + read_u32(zip_bytes, cur + 42) as usize;

        if method == 0 && local_off + 30 <= zip_bytes.len() {
            let local_nl = read_u16(zip_bytes, local_off + 26) as usize;
            let local_extra = read_u16(zip_bytes, local_off + 28) as usize;
            let data_off = local_off + 30 + local_nl + local_extra;
            if data_off + comp_size <= zip_bytes.len() {
                let base = parsed * 4;
                if base + 3 < out_entries.len() {
                    out_entries[base] = (cur + 46) as u32;
                    out_entries[base + 1] = nl as u32;
                    out_entries[base + 2] = data_off as u32;
                    out_entries[base + 3] = comp_size as u32;
                    parsed += 1;
                }
            }
        }

        cur += 46 + nl + extra + comment;
    }

    parsed
}

#[inline]
fn write_u16(buf: &mut [u8], off: usize, v: u16) {
    let b = v.to_le_bytes();
    buf[off] = b[0];
    buf[off + 1] = b[1];
}

#[inline]
fn write_u32(buf: &mut [u8], off: usize, v: u32) {
    let b = v.to_le_bytes();
    buf[off] = b[0];
    buf[off + 1] = b[1];
    buf[off + 2] = b[2];
    buf[off + 3] = b[3];
}

#[inline]
fn read_u16(buf: &[u8], off: usize) -> u16 {
    u16::from_le_bytes([buf[off], buf[off + 1]])
}

#[inline]
fn read_u32(buf: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]])
}
