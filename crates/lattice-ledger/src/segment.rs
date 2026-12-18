//! Ledger segment file format, footer, hash chain, and crash recovery
//! (Lattice spec §9).
//!
//! On-disk layout per frame (length-prefixed NAF/1 `Frame`):
//! ```text
//! u32le wire_len | frame_bytes (pb::Frame)
//! ```
//! A sealed segment ends with a footer:
//! ```text
//! footer_magic: u32le = 0x4E414630 "NAF0"
//! first_sequence u64le, last_sequence u64le
//! first_timestamp i64le, last_timestamp i64le
//! event_count u64le, byte_count u64le
//! aggregate_blake3 [u8;32], segment_hash [u8;32]
//! format_version u32le
//! footer_len u32le, footer_blake3 [u8;32]
//! ```

use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use nai_lattice_protocol::pb;
use prost::Message;

use super::LedgerError;

/// Footer magic "NAF0".
pub const FOOTER_MAGIC: u32 = 0x4E41_4630;
pub const SEGMENT_FORMAT_VERSION: u32 = 1;
/// Number of footer payload bytes preceding the self-hash trailer.
const FOOTER_PAYLOAD_LEN: usize = 4 + 8 * 5 + 32 + 32 + 4; // magic + 5 u64 + 2 hashes + version

/// Recovery error with the offset where corruption was found.
#[derive(Debug, thiserror::Error)]
pub enum RecoveryError {
    #[error("corrupt frame at offset {0}: {1}")]
    Corrupt(u64, String),
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("prost encode: {0}")]
    Encode(#[from] prost::EncodeError),
    #[error("prost decode: {0}")]
    Decode(#[from] prost::DecodeError),
}

/// Sealed-segment footer (self-describing).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct SegmentFooter {
    pub first_sequence: u64,
    pub last_sequence: u64,
    pub first_timestamp: i64,
    pub last_timestamp: i64,
    pub event_count: u64,
    pub byte_count: u64,
    pub aggregate_blake3: [u8; 32],
    pub segment_hash: [u8; 32],
    pub format_version: u32,
}

/// Append writer for one segment file.
pub struct SegmentWriter {
    path: PathBuf,
    file: std::fs::File,
    event_count: u64,
    byte_count: u64,
    /// Physical bytes currently in the segment, including the 4-byte frame
    /// prefixes. Rotation is decided from this counter, not a per-append
    /// `metadata()` syscall.
    written_bytes: u64,
    first_sequence: Option<u64>,
    last_sequence: u64,
    first_timestamp: i64,
    last_timestamp: i64,
    aggregate: blake3::Hasher,
    /// Set when a failed append could not be rolled back. A writer in this
    /// state MUST refuse further appends: continuing would append a second
    /// frame after a partial one and desynchronise the length-prefixed stream.
    poisoned: Option<String>,
}

impl SegmentWriter {
    /// Open an existing segment for append (creates if absent). Rebuilds
    /// counters by scanning complete frames so sealing accounts correctly.
    pub fn open(path: &Path) -> Result<Self, LedgerError> {
        if !path.exists() {
            return Self::create_empty(path);
        }
        // A sealed NAIZ envelope is immutable by construction: appending to it
        // would invalidate the block table and whole-file hash.
        if crate::compression::is_compressed_file(path)? {
            return Err(RecoveryError::Corrupt(
                0,
                "compressed sealed segment cannot be appended".into(),
            )
            .into());
        }
        // Rebuild counters from the segment metadata without retaining every
        // frame. A pre-fix active segment can exceed the rotation target; the
        // old frame-vector recovery multiplied that size by the per-frame
        // allocation and could abort the process with OutOfMemory.
        let summary = recover_metadata(path)?;
        // A caller may open the writer directly without the Ledger's recovery
        // pass; never append after an invalid tail, or the stream stays
        // misaligned forever. Truncate to the last valid frame boundary.
        if let Some(offset) = summary.truncate {
            let f = std::fs::OpenOptions::new().write(true).open(path)?;
            f.set_len(offset)?;
        }
        let file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)?;
        let written_bytes = file.metadata().map(|m| m.len()).unwrap_or(0);
        Ok(Self {
            path: path.to_path_buf(),
            file,
            event_count: summary.frame_count,
            byte_count: summary.byte_count,
            written_bytes,
            first_sequence: summary.first_frame_sequence,
            last_sequence: summary.last_frame_sequence,
            first_timestamp: summary.first_timestamp,
            last_timestamp: summary.last_timestamp,
            aggregate: summary.aggregate,
            poisoned: None,
        })
    }

    pub fn create_empty(path: &Path) -> Result<Self, LedgerError> {
        std::fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .open(path)?;
        Self::open(path)
    }

    /// Append one frame (length-prefixed). Returns its runtime sequence.
    ///
    /// The prefix and body are one buffer, and a failed write is rolled back to
    /// the pre-append offset. This is the invariant that keeps the segment
    /// re-readable after ENOSPC: a dangling `u32` length prefix followed by a
    /// *retried* frame desynchronises every subsequent frame (the legacy
    /// behaviour that produced `corrupt frame ... invalid tag value: 0`).
    pub fn append(&mut self, frame: &pb::Frame) -> Result<u64, LedgerError> {
        if let Some(reason) = &self.poisoned {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Other,
                format!("segment writer poisoned: {reason}"),
            )
            .into());
        }
        let body = frame.encode_to_vec();
        let mut wire = Vec::with_capacity(4 + body.len());
        wire.extend_from_slice(&(body.len() as u32).to_le_bytes());
        wire.extend_from_slice(&body);

        let start = self.file.metadata().map(|m| m.len()).unwrap_or(0);
        if let Err(write_err) = self.file.write_all(&wire).and_then(|_| self.file.flush()) {
            return match self.rollback_to(start) {
                Ok(()) => Err(write_err.into()),
                Err(rollback_err) => {
                    let reason = format!(
                        "append failed ({write_err}); rollback to offset {start} failed ({rollback_err})"
                    );
                    self.poisoned = Some(reason.clone());
                    Err(std::io::Error::new(write_err.kind(), reason).into())
                }
            };
        }

        self.event_count += 1;
        self.byte_count += body.len() as u64;
        self.written_bytes = start + wire.len() as u64;
        if self.first_sequence.is_none() {
            self.first_sequence = Some(frame.runtime_sequence);
            self.first_timestamp = ts_of(frame);
        }
        self.last_sequence = frame.runtime_sequence;
        self.last_timestamp = ts_of(frame);
        self.aggregate.update(frame.protobuf_event.as_slice());
        Ok(frame.runtime_sequence)
    }

    /// Roll back a partial/failed write to `offset` using a separate write
    /// handle. On Windows, a handle opened with `OpenOptions::append(true)`
    /// has `FILE_APPEND_DATA` without `FILE_WRITE_DATA`, so calling `set_len`
    /// on `self.file` fails with `ERROR_ACCESS_DENIED (os error 5)` and poisons
    /// an otherwise recoverable segment.
    fn rollback_to(&mut self, offset: u64) -> std::io::Result<()> {
        let trunc = std::fs::OpenOptions::new().write(true).open(&self.path)?;
        trunc.set_len(offset)?;
        trunc.sync_all()?;
        self.file.flush()?;
        Ok(())
    }

    /// Last runtime sequence in the segment (0 when empty).
    pub fn last_sequence(&self) -> u64 {
        self.last_sequence
    }

    /// Event count in the segment (0 when empty).
    pub fn event_count(&self) -> u64 {
        self.event_count
    }

    /// Physical bytes in the segment, including frame prefixes.
    pub fn written_bytes(&self) -> u64 {
        self.written_bytes
    }

    /// True when the segment has reached the configured rotation target.
    pub fn should_rotate(&self, target_segment_bytes: u64) -> bool {
        self.written_bytes >= target_segment_bytes
    }

    /// Flush to OS + durability boundary (fsync / FlushFileBuffers equivalent).
    pub fn flush_durable(&mut self) -> Result<(), LedgerError> {
        self.file.flush()?;
        self.file.sync_all()?;
        Ok(())
    }

    /// Flush to OS only.
    pub fn flush(&mut self) -> Result<(), LedgerError> {
        self.file.flush()?;
        Ok(())
    }

    /// Finalize by appending the footer (sealed/self-describing segment).
    pub fn seal(mut self) -> Result<SegmentFooter, LedgerError> {
        let aggregate = self.aggregate.finalize();
        let mut seg_hasher = blake3::Hasher::new();
        seg_hasher.update(aggregate.as_bytes());
        seg_hasher.update(&self.last_sequence.to_le_bytes());
        seg_hasher.update(&self.byte_count.to_le_bytes());
        let segment_hash = seg_hasher.finalize();

        let footer = SegmentFooter {
            first_sequence: self.first_sequence.unwrap_or(0),
            last_sequence: self.last_sequence,
            first_timestamp: self.first_timestamp,
            last_timestamp: self.last_timestamp,
            event_count: self.event_count,
            byte_count: self.byte_count,
            aggregate_blake3: *aggregate.as_bytes(),
            segment_hash: *segment_hash.as_bytes(),
            format_version: SEGMENT_FORMAT_VERSION,
        };

        let mut out = Vec::with_capacity(FOOTER_PAYLOAD_LEN);
        out.extend_from_slice(&FOOTER_MAGIC.to_le_bytes());
        out.extend_from_slice(&footer.first_sequence.to_le_bytes());
        out.extend_from_slice(&footer.last_sequence.to_le_bytes());
        out.extend_from_slice(&footer.first_timestamp.to_le_bytes());
        out.extend_from_slice(&footer.last_timestamp.to_le_bytes());
        out.extend_from_slice(&footer.event_count.to_le_bytes());
        out.extend_from_slice(&footer.byte_count.to_le_bytes());
        out.extend_from_slice(&footer.aggregate_blake3);
        out.extend_from_slice(&footer.segment_hash);
        out.extend_from_slice(&footer.format_version.to_le_bytes());
        let footer_hash = blake3::hash(&out);
        out.extend_from_slice(&(out.len() as u32).to_le_bytes());
        out.extend_from_slice(footer_hash.as_bytes());
        self.file.write_all(&out)?;
        self.file.sync_all()?;
        Ok(footer)
    }

    /// Read a sealed segment's footer, verifying its self-blake3.
    ///
    /// A `NAIZ` sealed-segment envelope (crate::compression) keeps the source
    /// footer fields in its header, so this returns the same manifest for a
    /// compressed segment. That keeps `verify-chain`/`read_footer_hwm`
    /// transparent over both formats.
    pub fn read_footer(path: &Path) -> Result<SegmentFooter, LedgerError> {
        if crate::compression::is_compressed_file(path)? {
            return crate::compression::read_source_footer_from_file(path).map_err(Into::into);
        }
        Ok(read_plain_footer_from_file(path)?.0)
    }
}

const MAX_FOOTER_BYTES: usize = 64 * 1024;

/// O(1)-memory plain footer read: seeks only to the trailing 36 bytes + footer body.
pub(crate) fn read_plain_footer_from_file(
    path: &Path,
) -> Result<(SegmentFooter, usize), RecoveryError> {
    let mut f = std::fs::File::open(path)?;
    let file_len = f.metadata()?.len();
    if file_len < (FOOTER_PAYLOAD_LEN + 4 + 32) as u64 {
        return Err(RecoveryError::Corrupt(0, "file too small for footer".into()));
    }
    f.seek(SeekFrom::Start(file_len - 36))?;
    let mut trailer = [0u8; 36];
    f.read_exact(&mut trailer)?;
    let footer_len = u32::from_le_bytes(trailer[0..4].try_into().expect("4 bytes")) as usize;
    if footer_len < FOOTER_PAYLOAD_LEN
        || footer_len > MAX_FOOTER_BYTES
        || (36 + footer_len) as u64 > file_len
    {
        return Err(RecoveryError::Corrupt(0, "footer length exceeds file".into()));
    }
    let start = (file_len - 36 - footer_len as u64) as usize;
    f.seek(SeekFrom::Start(start as u64))?;
    let mut body = vec![0u8; footer_len];
    f.read_exact(&mut body)?;
    let stored_hash = &trailer[4..36];
    if blake3::hash(&body).as_bytes() != stored_hash {
        return Err(RecoveryError::Corrupt(0, "footer blake3 mismatch".into()));
    }
    let magic = u32::from_le_bytes(body[0..4].try_into().expect("4"));
    if magic != FOOTER_MAGIC {
        return Err(RecoveryError::Corrupt(0, "bad footer magic".into()));
    }
    let rd = |o: usize| u64::from_le_bytes(body[o..o + 8].try_into().expect("8"));
    Ok((
        SegmentFooter {
            first_sequence: rd(4),
            last_sequence: rd(12),
            first_timestamp: rd(20) as i64,
            last_timestamp: rd(28) as i64,
            event_count: rd(36),
            byte_count: rd(44),
            aggregate_blake3: body[52..84].try_into().expect("32"),
            segment_hash: body[84..116].try_into().expect("32"),
            format_version: u32::from_le_bytes(body[116..120].try_into().expect("4")),
        },
        start,
    ))
}

/// Parse and self-verify the plain segment footer in `all`.
///
/// Returns the footer and the offset where it starts (the frame region is
/// `all[..start]`).
pub(crate) fn footer_from_bytes(all: &[u8]) -> Result<(SegmentFooter, usize), RecoveryError> {
    let n = all.len();
    if n < FOOTER_PAYLOAD_LEN + 4 + 32 {
        return Err(RecoveryError::Corrupt(0, "file too small for footer".into()));
    }
    let footer_len =
        u32::from_le_bytes(all[n - 36..n - 32].try_into().expect("4 bytes")) as usize;
    if n < 36 + footer_len {
        return Err(RecoveryError::Corrupt(0, "footer length exceeds file".into()));
    }
    let start = n - 36 - footer_len;
    let stored_hash = &all[n - 32..];
    let body = &all[start..n - 36];
    if blake3::hash(body).as_bytes() != stored_hash {
        return Err(RecoveryError::Corrupt(0, "footer blake3 mismatch".into()));
    }
    if body.len() < FOOTER_PAYLOAD_LEN {
        return Err(RecoveryError::Corrupt(0, "footer too short".into()));
    }
    let magic = u32::from_le_bytes(body[0..4].try_into().expect("4"));
    if magic != FOOTER_MAGIC {
        return Err(RecoveryError::Corrupt(0, "bad footer magic".into()));
    }
    let rd = |o: usize| u64::from_le_bytes(body[o..o + 8].try_into().expect("8"));
    Ok((
        SegmentFooter {
            first_sequence: rd(4),
            last_sequence: rd(12),
            first_timestamp: rd(20) as i64,
            last_timestamp: rd(28) as i64,
            event_count: rd(36),
            byte_count: rd(44),
            aggregate_blake3: body[52..84].try_into().expect("32"),
            segment_hash: body[84..116].try_into().expect("32"),
            format_version: u32::from_le_bytes(body[116..120].try_into().expect("4")),
        },
        start,
    ))
}

/// Cheap high-water mark of a SEALED segment: its footer's `last_sequence`.
/// Returns `None` when the file has no valid reader footer (active/partial/
/// unsealed) or is missing — the caller then falls back to a full recover.
/// This lets a cursor/tail scan SKIP whole sealed segments whose max sequence
/// is already behind the `after` cursor, instead of decoding every frame.
pub fn read_footer_hwm(path: &Path) -> Result<Option<u64>, RecoveryError> {
    if !path.exists() {
        return Ok(None);
    }
    if crate::compression::is_compressed_file(path)? {
        // Trust the metadata only after the whole-envelope digest and table
        // bounds verify; otherwise fall back to a full recover (which reports
        // the hard error instead of silently skipping a corrupt segment).
        return Ok(crate::compression::envelope_hwm_from_file(path).ok());
    }
    Ok(read_plain_footer_from_file(path)
        .ok()
        .map(|(footer, _start)| footer.last_sequence))
}

/// Bounded result of a recovery scan.
///
/// `recover` still returns every frame for callers that need the payload
/// (offline verification, sealed-segment scans). Startup paths use
/// `recover_metadata`, which performs the same validation and hash-chain work
/// but drops each frame after accounting for it. That keeps peak memory at one
/// segment buffer plus one frame instead of one allocation per frame — the
/// exact amplification that turned an oversized active segment into an
/// `io: out of memory` abort.
pub struct RecoverySummary {
    pub tail_hash: Option<String>,
    /// Last sequence from a decoded canonical event (the value `recover`
    /// returns as its third tuple element); 0 when no frame carries one.
    pub last_event_sequence: u64,
    pub truncate: Option<u64>,
    pub frame_count: u64,
    /// Sum of encoded frame-body lengths, matching `SegmentWriter::byte_count`.
    pub byte_count: u64,
    pub first_frame_sequence: Option<u64>,
    pub last_frame_sequence: u64,
    pub first_timestamp: i64,
    pub last_timestamp: i64,
    pub aggregate: blake3::Hasher,
}

impl RecoverySummary {
    fn new() -> Self {
        Self {
            tail_hash: None,
            last_event_sequence: 0,
            truncate: None,
            frame_count: 0,
            byte_count: 0,
            first_frame_sequence: None,
            last_frame_sequence: 0,
            first_timestamp: 0,
            last_timestamp: 0,
            aggregate: blake3::Hasher::new(),
        }
    }

    fn observe(&mut self, frame: &pb::Frame, timestamp: i64) {
        self.frame_count += 1;
        self.byte_count += frame.encoded_len() as u64;
        self.aggregate.update(frame.protobuf_event.as_slice());
        if self.first_frame_sequence.is_none() {
            self.first_frame_sequence = Some(frame.runtime_sequence);
            self.first_timestamp = timestamp;
        }
        self.last_frame_sequence = frame.runtime_sequence;
        self.last_timestamp = timestamp;
    }
}

/// Crash recovery over a segment file. Returns `(frames, tail_hash,
/// tail_sequence, truncate_offset)`. `truncate_offset` is `Some` when a
/// partial/corrupt tail must be removed.
pub fn recover(
    path: &Path,
) -> Result<(Vec<pb::Frame>, Option<String>, u64, Option<u64>), RecoveryError> {
    let mut frames = Vec::new();
    let summary = recover_with(path, |frame| {
        frames.push(frame);
        Ok(())
    })?;
    Ok((
        frames,
        summary.tail_hash,
        summary.last_event_sequence,
        summary.truncate,
    ))
}

/// Startup-path recovery: verify every frame and return only bounded metadata.
pub fn recover_metadata(path: &Path) -> Result<RecoverySummary, RecoveryError> {
    recover_with(path, |_frame| Ok(()))
}

fn recover_with(
    path: &Path,
    mut on_frame: impl FnMut(pb::Frame) -> Result<(), RecoveryError>,
) -> Result<RecoverySummary, RecoveryError> {
    if !path.exists() {
        return Ok(RecoverySummary::new());
    }
    // Sealed-segment envelope (NAIZ): streaming block-by-block decoder keeps
    // peak memory at one block (~256 KiB) rather than the full segment.
    if crate::compression::is_compressed_file(path)? {
        let mut summary = RecoverySummary::new();
        let (tail_hash, last_sequence, _footer) =
            crate::compression::decode_envelope_streaming_for_path(path, |frame| {
                summary.observe(&frame, ts_of(&frame));
                on_frame(frame)
            })?;
        summary.tail_hash = tail_hash;
        summary.last_event_sequence = last_sequence;
        return Ok(summary);
    }

    let mut f = std::fs::File::open(path)?;
    let file_len = f.metadata()?.len();
    let mut summary = RecoverySummary::new();
    let mut offset: u64 = 0;
    let mut tail_hash: Option<String> = None;
    let mut last_seq = 0u64;
    let mut previous_hash: Option<String> = None;
    let mut body = Vec::new();

    while offset + 4 <= file_len {
        f.seek(SeekFrom::Start(offset))?;
        let mut len_buf = [0u8; 4];
        f.read_exact(&mut len_buf)?;
        let len = u32::from_le_bytes(len_buf) as usize;
        let body_start = offset + 4;
        if len > MAX_FRAME_BODY_BYTES || body_start.saturating_add(len as u64) > file_len {
            // Incomplete or implausible length prefix: torn tail (or sealed footer).
            summary.tail_hash = tail_hash;
            summary.last_event_sequence = last_seq;
            summary.truncate = Some(offset);
            return Ok(summary);
        }
        body.resize(len, 0);
        f.read_exact(&mut body)?;

        let frame = match pb::Frame::decode(body.as_slice())
            .map_err(|e| e.to_string())
            .and_then(validated_frame)
        {
            Ok(frame) => frame,
            Err(why) => {
                if let Some((next, frame, seq, hash)) =
                    try_resync_file(&mut f, file_len, offset, previous_hash.as_deref(), last_seq)?
                {
                    previous_hash = hash.clone();
                    tail_hash = hash;
                    last_seq = seq;
                    summary.observe(&frame, ts_of(&frame));
                    on_frame(frame)?;
                    offset = next;
                    continue;
                }
                if body_start + len as u64 == file_len {
                    summary.tail_hash = tail_hash;
                    summary.last_event_sequence = last_seq;
                    summary.truncate = Some(offset);
                    return Ok(summary);
                }
                return Err(RecoveryError::Corrupt(offset, why));
            }
        };
        let decoded = decode_event(&frame)?;
        let timestamp = decoded
            .as_ref()
            .map(|event| event.timestamp_utc_ms)
            .unwrap_or(0);
        let own_hash = blake3::hash(&frame_bytes(&frame)).to_hex().to_string();
        if let Some(ev) = &decoded {
            if let Some(prev) = &previous_hash {
                if !ev.previous_hash.is_empty() && &ev.previous_hash != prev {
                    if let Some((next, frame, seq, hash)) = try_resync_file(
                        &mut f,
                        file_len,
                        offset,
                        previous_hash.as_deref(),
                        last_seq,
                    )? {
                        previous_hash = hash.clone();
                        tail_hash = hash;
                        last_seq = seq;
                        summary.observe(&frame, ts_of(&frame));
                        on_frame(frame)?;
                        offset = next;
                        continue;
                    }
                    if body_start + len as u64 == file_len {
                        summary.tail_hash = tail_hash;
                        summary.last_event_sequence = last_seq;
                        summary.truncate = Some(offset);
                        return Ok(summary);
                    }
                    return Err(RecoveryError::Corrupt(offset, "hash chain break".into()));
                }
            }
            previous_hash = Some(own_hash.clone());
            last_seq = ev.runtime_sequence;
        }
        tail_hash = Some(own_hash);
        summary.observe(&frame, timestamp);
        on_frame(frame)?;
        offset = body_start + len as u64;
    }
    summary.tail_hash = tail_hash;
    summary.last_event_sequence = last_seq;
    summary.truncate = if offset < file_len {
        Some(offset)
    } else {
        None
    };
    Ok(summary)
}

/// Streaming, bounded-memory scan over a sealed or plain segment, stopping as
/// soon as `on_frame` returns `Ok(false)`.
pub fn scan_frames_until(
    path: &Path,
    after: Option<u64>,
    mut on_frame: impl FnMut(pb::Frame) -> Result<bool, RecoveryError>,
) -> Result<(), RecoveryError> {
    if !path.exists() {
        return Ok(());
    }
    if crate::compression::is_compressed_file(path)? {
        return crate::compression::scan_envelope_until(path, after, on_frame);
    }
    let frame_end = read_plain_footer_from_file(path)
        .ok()
        .map(|(_footer, start)| start as u64);
    let mut f = std::fs::File::open(path)?;
    let file_len = f.metadata()?.len();
    let limit_end = frame_end.unwrap_or(file_len).min(file_len);
    let mut offset: u64 = 0;
    let mut body = Vec::new();
    while offset + 4 <= limit_end {
        let mut len_buf = [0u8; 4];
        f.read_exact(&mut len_buf)?;
        let len = u32::from_le_bytes(len_buf) as usize;
        let body_start = offset + 4;
        if len > MAX_FRAME_BODY_BYTES || body_start.saturating_add(len as u64) > limit_end {
            break;
        }
        body.resize(len, 0);
        f.read_exact(&mut body)?;
        let frame = pb::Frame::decode(body.as_slice())
            .map_err(|e| RecoveryError::Corrupt(offset, e.to_string()))?;
        verify_frame_integrity(&frame).map_err(|error| match error {
            RecoveryError::Corrupt(_, detail) => RecoveryError::Corrupt(offset, detail),
            other => other,
        })?;
        offset = body_start + len as u64;
        if !on_frame(frame)? {
            break;
        }
    }
    Ok(())
}

/// Encode a frame with its self-integrity fields zeroed (the canonical byte
/// set both the writer and the reader hash).
fn frame_bytes(frame: &pb::Frame) -> Vec<u8> {
    let mut v = frame.clone();
    v.crc32c = 0;
    v.frame_blake3 = Vec::new();
    v.encode_to_vec()
}

/// Validate one decoded frame: magic + crc32c + frame BLAKE3.
fn validated_frame(frame: pb::Frame) -> Result<pb::Frame, String> {
    if frame.magic != nai_lattice_protocol::FRAME_MAGIC {
        return Err("bad frame magic".into());
    }
    let vbuf = frame_bytes(&frame);
    if crc32c::crc32c(&vbuf) != frame.crc32c {
        return Err("crc32c mismatch".into());
    }
    if blake3::hash(&vbuf).as_bytes() != frame.frame_blake3.as_slice() {
        return Err("frame blake3 mismatch".into());
    }
    Ok(frame)
}

/// Bounded forward resync after a damaged frame boundary.
///
/// A failed append can leave a small stray fragment (e.g. a 4-byte length
/// prefix) before the next frame. A candidate is accepted only when it is a
/// fully valid frame AND its `previous_hash` provably continues the last valid
/// frame's chain AND its sequence advances; otherwise recovery must keep the
/// corruption fatal (a mid-file bit flip must never be mistaken for a tail).
fn try_resync_file(
    file: &mut std::fs::File,
    file_len: u64,
    offset: u64,
    previous_hash: Option<&str>,
    last_seq: u64,
) -> Result<Option<(u64, pb::Frame, u64, Option<String>)>, RecoveryError> {
    const RESYNC_SCAN: u64 = 16;
    let mut body = Vec::new();
    for shift in 1..=RESYNC_SCAN {
        let Some(candidate) = offset.checked_add(shift) else {
            break;
        };
        if candidate + 4 > file_len {
            break;
        }
        file.seek(SeekFrom::Start(candidate))?;
        let mut len_buf = [0u8; 4];
        file.read_exact(&mut len_buf)?;
        let len = u32::from_le_bytes(len_buf) as usize;
        if len > MAX_FRAME_BODY_BYTES {
            continue;
        }
        let body_start = candidate + 4;
        if body_start.saturating_add(len as u64) > file_len {
            continue;
        }
        body.resize(len, 0);
        file.read_exact(&mut body)?;
        let Ok(frame) = pb::Frame::decode(body.as_slice()) else {
            continue;
        };
        let Ok(frame) = validated_frame(frame) else {
            continue;
        };
        let Ok(Some(ev)) = decode_event(&frame) else {
            continue;
        };
        if ev.runtime_sequence <= last_seq {
            continue;
        }
        if let Some(prev) = previous_hash {
            if ev.previous_hash.is_empty() || ev.previous_hash != prev {
                continue;
            }
        } else if !ev.previous_hash.is_empty() {
            continue;
        }
        let own = blake3::hash(&frame_bytes(&frame)).to_hex().to_string();
        return Ok(Some((body_start + len as u64, frame, ev.runtime_sequence, Some(own))));
    }
    Ok(None)
}

/// Upper bound for one length-prefixed frame body. Events are tiny; this only
/// protects a reader from treating corrupt length bytes as an allocation
/// request. It is deliberately far above any legitimate ledger event.
pub const MAX_FRAME_BODY_BYTES: usize = 16 * 1024 * 1024;

/// Self-integrity check for one frame (magic + crc32c + frame BLAKE3). This is
/// the read-side gate used by [`FrameReader`]; the full-file [`recover`] also
/// checks the previous-hash chain and is used for rebuild/verification paths.
fn verify_frame_integrity(frame: &pb::Frame) -> Result<(), RecoveryError> {
    if frame.magic != nai_lattice_protocol::FRAME_MAGIC {
        return Err(RecoveryError::Corrupt(0, "bad frame magic".into()));
    }
    let mut v = frame.clone();
    v.crc32c = 0;
    v.frame_blake3 = Vec::new();
    let mut vbuf = Vec::new();
    v.encode(&mut vbuf)?;
    if crc32c::crc32c(&vbuf) != frame.crc32c {
        return Err(RecoveryError::Corrupt(0, "crc32c mismatch".into()));
    }
    if blake3::hash(&vbuf).as_bytes() != frame.frame_blake3.as_slice() {
        return Err(RecoveryError::Corrupt(0, "frame blake3 mismatch".into()));
    }
    Ok(())
}

fn read_len_prefix(file: &mut std::fs::File) -> Result<Option<u32>, RecoveryError> {
    let mut buf = [0u8; 4];
    let mut got = 0usize;
    while got < buf.len() {
        match file.read(&mut buf[got..])? {
            0 => return Ok(None), // EOF or torn length prefix: end of readable tail
            n => got += n,
        }
    }
    Ok(Some(u32::from_le_bytes(buf)))
}

fn read_body_or_torn(file: &mut std::fs::File, body: &mut [u8]) -> Result<bool, RecoveryError> {
    let mut got = 0usize;
    while got < body.len() {
        match file.read(&mut body[got..])? {
            0 => return Ok(false), // torn tail: the frame is not complete yet
            n => got += n,
        }
    }
    Ok(true)
}

/// Sequential reader over complete frames starting at an arbitrary byte offset.
///
/// This is the read-side accelerator that makes `after`/tail reads O(delta):
/// the caller supplies the offset of the first frame it needs (from the
/// read-side `seq_offsets` index), and this reader never touches earlier bytes
/// of the 128 MiB active segment. It verifies each frame's self-integrity
/// (magic + crc32c + BLAKE3) but intentionally does not re-validate the
/// cross-frame `previous_hash` chain: starting mid-segment has no predecessor
/// in scope, and the chain is verified by [`recover`] on the rebuild path.
///
/// EOF and an incomplete tail are both reported as `Ok(None)` and leave
/// [`position`](Self::position) on the last complete frame boundary, so a
/// concurrent append can never make the reader misclassify a partial write as
/// corruption.
pub struct FrameReader {
    file: std::fs::File,
    offset: u64,
    done: bool,
}

impl FrameReader {
    pub fn open(path: &Path, offset: u64) -> Result<Self, RecoveryError> {
        let mut file = std::fs::File::open(path)?;
        file.seek(SeekFrom::Start(offset))?;
        Ok(Self { file, offset, done: false })
    }

    /// Byte offset of the next frame to read (or EOF after `done`).
    pub fn position(&self) -> u64 {
        self.offset
    }

    /// Read the next complete frame. Returns `(start, end, frame)`.
    pub fn next_frame(&mut self) -> Result<Option<(u64, u64, pb::Frame)>, RecoveryError> {
        if self.done {
            return Ok(None);
        }
        let start = self.offset;
        let Some(len) = read_len_prefix(&mut self.file)? else {
            self.done = true;
            return Ok(None);
        };
        let len = len as usize;
        if len > MAX_FRAME_BODY_BYTES {
            return Err(RecoveryError::Corrupt(
                start,
                format!("frame body {len} exceeds {MAX_FRAME_BODY_BYTES}"),
            ));
        }
        let mut body = vec![0u8; len];
        if !read_body_or_torn(&mut self.file, &mut body)? {
            self.done = true;
            return Ok(None);
        }
        let frame = pb::Frame::decode(body.as_slice())?;
        verify_frame_integrity(&frame)
            .map_err(|error| match error {
                RecoveryError::Corrupt(_, detail) => RecoveryError::Corrupt(start, detail),
                other => other,
            })?;
        let end = start + 4 + len as u64;
        self.offset = end;
        Ok(Some((start, end, frame)))
    }
}

/// Extract the embedded `Event` from a segment frame, if decodable.
pub fn decode_event(frame: &pb::Frame) -> Result<Option<pb::Event>, RecoveryError> {
    match pb::Event::decode(frame.protobuf_event.as_slice()) {
        Ok(ev) => Ok(Some(ev)),
        Err(_) => Ok(None), // unknown payload preserved; not a corruption by itself
    }
}

/// Timestamp of a frame's embedded event (falls back to 0).
fn ts_of(frame: &pb::Frame) -> i64 {
    if let Ok(ev) = pb::Event::decode(frame.protobuf_event.as_slice()) {
        ev.timestamp_utc_ms
    } else {
        0
    }
}

/// Create an empty segment file (used after sealing).
pub fn create_empty(path: &Path) -> Result<(), LedgerError> {
    std::fs::OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .open(path)?;
    Ok(())
}
#[cfg(test)]
mod tail_recovery_tests {
    use super::*;
    use std::io::Write;

    fn tiny_frame(seq: u64) -> pb::Frame {
        let mut frame = pb::Frame {
            magic: nai_lattice_protocol::FRAME_MAGIC,
            format_version: 1,
            frame_length: 0,
            runtime_sequence: seq,
            event_id: format!("00000000-0000-0000-0000-{seq:012}"),
            protobuf_event: Vec::new(),
            crc32c: 0,
            frame_blake3: Vec::new(),
        };
        let mut buf = Vec::new();
        frame.encode(&mut buf).unwrap();
        frame.crc32c = crc32c::crc32c(&buf);
        frame.frame_blake3 = blake3::hash(&buf).as_bytes().to_vec();
        frame
    }

    fn append_frame_to(path: &Path, frame: &pb::Frame) -> u64 {
        let body = frame.encode_to_vec();
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .unwrap();
        let start = f.metadata().unwrap().len();
        f.write_all(&(body.len() as u32).to_le_bytes()).unwrap();
        f.write_all(&body).unwrap();
        f.flush().unwrap();
        start + 4 + body.len() as u64
    }

    #[test]
    fn recover_tolerates_complete_but_undecodable_body() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("active.segment");
        let end = append_frame_to(&path, &tiny_frame(1));

        // Complete-length garbage body: the shape a dangling prefix + retried
        // frame produces (plausible length, undecodable protobuf).
        let mut f = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        f.write_all(&32u32.to_le_bytes()).unwrap();
        f.write_all(&[0xAAu8; 32]).unwrap();
        f.flush().unwrap();

        let (frames, _tail, _seq, trunc) = recover(&path).unwrap();
        assert_eq!(frames.len(), 1, "validated prefix must survive");
        assert_eq!(trunc, Some(end), "recovery must truncate at the bad frame");
    }

    #[test]
    fn recover_tolerates_dangling_prefix_before_valid_frame() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("active.segment");
        let end = append_frame_to(&path, &tiny_frame(1));

        // Simulates the incident: a failed append left its length prefix and a
        // retry appended a valid frame immediately after it.
        let mut f = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        f.write_all(&[0x62, 0x02, 0x00, 0x00]).unwrap();
        f.flush().unwrap();
        append_frame_to(&path, &tiny_frame(2));

        let (frames, _tail, _seq, trunc) = recover(&path).unwrap();
        assert_eq!(frames.len(), 1);
        assert_eq!(trunc, Some(end), "the stray prefix and its tail are quarantined");
    }

    #[test]
    fn recover_tolerates_partial_length_prefix() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("active.segment");
        let end = append_frame_to(&path, &tiny_frame(1));
        let mut f = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        f.write_all(&[0x01, 0x02]).unwrap();
        f.flush().unwrap();

        let (frames, _tail, _seq, trunc) = recover(&path).unwrap();
        assert_eq!(frames.len(), 1);
        assert_eq!(trunc, Some(end));
    }

    #[test]
    fn segment_writer_open_truncates_bad_tail_and_appends_cleanly() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("active.segment");
        append_frame_to(&path, &tiny_frame(1));
        let mut f = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        f.write_all(&32u32.to_le_bytes()).unwrap();
        f.write_all(&[0xAAu8; 32]).unwrap();
        f.flush().unwrap();

        let mut writer = SegmentWriter::open(&path).unwrap();
        writer.append(&tiny_frame(3)).unwrap();
        writer.flush_durable().unwrap();

        let (frames, _tail, _last_seq, trunc) = recover(&path).unwrap();
        assert_eq!(frames.len(), 2, "bad tail is gone; new frame is aligned");
        assert_eq!(frames[1].runtime_sequence, 3);
        assert_eq!(trunc, None);
    }

    #[test]
    fn segment_writer_rollback_to_works_on_windows_append_handle() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("active.segment");
        let mut writer = SegmentWriter::open(&path).unwrap();
        writer.append(&tiny_frame(1)).unwrap();
        let start = writer.written_bytes();

        // Simulate a partial/corrupt write directly at EOF and roll it back via rollback_to.
        writer.file.write_all(&[0xDE, 0xAD, 0xBE, 0xEF]).unwrap();
        writer.file.flush().unwrap();
        assert!(std::fs::metadata(&path).unwrap().len() > start);

        writer.rollback_to(start).unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().len(), start);

        // Writer remains unpoisoned and subsequent appends stay aligned.
        writer.append(&tiny_frame(2)).unwrap();
        writer.flush_durable().unwrap();
        let (frames, _tail, _last_seq, trunc) = recover(&path).unwrap();
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0].runtime_sequence, 1);
        assert_eq!(frames[1].runtime_sequence, 2);
        assert_eq!(trunc, None);
    }
}
