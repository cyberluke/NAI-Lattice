//! Authenticated Encryption with Associated Data (AEAD):
//! - Self-contained RFC 8439 ChaCha20-Poly1305 (compiled directly inside
//!   `nai-lattice-guard` bitcode so Kagura IR passes harden key setup, rounds,
//!   and Poly1305 MAC verification).
//! - AES-256-GCM via `ring::aead::AES_256_GCM` for `NAIA\x02` compatibility.
//!
//! CRITICAL INVARIANT: On any authentication failure, Poly1305 / GCM tag
//! verification rejects BEFORE returning or exposing any byte of decrypted
//! output (`0` plaintext bytes leaked).

use std::sync::atomic::{compiler_fence, Ordering};

use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};

use crate::GuardError;

/// Best-effort volatile zeroization that the optimizer cannot dead-store-eliminate.
#[inline(never)]
pub fn zeroize_slice(buf: &mut [u8]) {
    for byte in buf.iter_mut() {
        // SAFETY: `byte` is a valid aligned mutable reference to `u8`.
        unsafe {
            std::ptr::write_volatile(byte, 0);
        }
    }
    compiler_fence(Ordering::SeqCst);
}

/// Constant-time byte-slice equality.
#[inline(never)]
pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    compiler_fence(Ordering::SeqCst);
    diff == 0
}

#[inline(always)]
fn quarter_round(state: &mut [u32; 16], a: usize, b: usize, c: usize, d: usize) {
    state[a] = state[a].wrapping_add(state[b]);
    state[d] = (state[d] ^ state[a]).rotate_left(16);

    state[c] = state[c].wrapping_add(state[d]);
    state[b] = (state[b] ^ state[c]).rotate_left(12);

    state[a] = state[a].wrapping_add(state[b]);
    state[d] = (state[d] ^ state[a]).rotate_left(8);

    state[c] = state[c].wrapping_add(state[d]);
    state[b] = (state[b] ^ state[c]).rotate_left(7);
}

/// RFC 8439 §2.3 ChaCha20 block function (20 rounds).
fn chacha20_block(key: &[u8; 32], counter: u32, nonce: &[u8; 12]) -> [u8; 64] {
    let mut initial = [0u32; 16];
    initial[0] = 0x6170_7865;
    initial[1] = 0x3320_646e;
    initial[2] = 0x7962_2d32;
    initial[3] = 0x6b20_6574;
    for i in 0..8 {
        initial[4 + i] = u32::from_le_bytes([
            key[4 * i],
            key[4 * i + 1],
            key[4 * i + 2],
            key[4 * i + 3],
        ]);
    }
    initial[12] = counter;
    initial[13] = u32::from_le_bytes([nonce[0], nonce[1], nonce[2], nonce[3]]);
    initial[14] = u32::from_le_bytes([nonce[4], nonce[5], nonce[6], nonce[7]]);
    initial[15] = u32::from_le_bytes([nonce[8], nonce[9], nonce[10], nonce[11]]);

    let mut working = initial;
    for _ in 0..10 {
        // Column rounds
        quarter_round(&mut working, 0, 4, 8, 12);
        quarter_round(&mut working, 1, 5, 9, 13);
        quarter_round(&mut working, 2, 6, 10, 14);
        quarter_round(&mut working, 3, 7, 11, 15);
        // Diagonal rounds
        quarter_round(&mut working, 0, 5, 10, 15);
        quarter_round(&mut working, 1, 6, 11, 12);
        quarter_round(&mut working, 2, 7, 8, 13);
        quarter_round(&mut working, 3, 4, 9, 14);
    }

    let mut out = [0u8; 64];
    for i in 0..16 {
        let word = working[i].wrapping_add(initial[i]).to_le_bytes();
        out[4 * i..4 * i + 4].copy_from_slice(&word);
    }
    out
}

fn chacha20_xor(key: &[u8; 32], initial_counter: u32, nonce: &[u8; 12], data: &[u8]) -> Vec<u8> {
    let mut out = vec![0u8; data.len()];
    let mut counter = initial_counter;
    for (chunk_idx, chunk) in data.chunks(64).enumerate() {
        let mut block = chacha20_block(key, counter, nonce);
        counter = counter.wrapping_add(1);
        let dst = &mut out[chunk_idx * 64..chunk_idx * 64 + chunk.len()];
        for (o, (&src, &ks)) in dst.iter_mut().zip(chunk.iter().zip(block.iter())) {
            *o = src ^ ks;
        }
        zeroize_slice(&mut block);
    }
    out
}

/// RFC 8439 §2.5 Poly1305 one-time authenticator using five 26-bit limbs in `u64`/`u128`.
struct Poly1305 {
    r: [u64; 5],
    s: [u32; 4],
    h: [u64; 5],
}

impl Poly1305 {
    fn new(otk: &[u8; 32]) -> Self {
        let t0 = u32::from_le_bytes([otk[0], otk[1], otk[2], otk[3]]) as u64;
        let t1 = u32::from_le_bytes([otk[4], otk[5], otk[6], otk[7]]) as u64;
        let t2 = u32::from_le_bytes([otk[8], otk[9], otk[10], otk[11]]) as u64;
        let t3 = u32::from_le_bytes([otk[12], otk[13], otk[14], otk[15]]) as u64;

        // Clamp r per RFC 8439 §2.5: r &= 0x0ffffffc0ffffffc0ffffffc0fffffff
        let r0 = t0 & 0x03ff_ffff;
        let r1 = ((t0 >> 26) | (t1 << 6)) & 0x03ff_ff03;
        let r2 = ((t1 >> 20) | (t2 << 12)) & 0x03ff_c0ff;
        let r3 = ((t2 >> 14) | (t3 << 18)) & 0x03f0_3fff;
        let r4 = (t3 >> 8) & 0x000f_ffff;

        let s = [
            u32::from_le_bytes([otk[16], otk[17], otk[18], otk[19]]),
            u32::from_le_bytes([otk[20], otk[21], otk[22], otk[23]]),
            u32::from_le_bytes([otk[24], otk[25], otk[26], otk[27]]),
            u32::from_le_bytes([otk[28], otk[29], otk[30], otk[31]]),
        ];

        Self {
            r: [r0, r1, r2, r3, r4],
            s,
            h: [0; 5],
        }
    }

    fn process_block(&mut self, block: &[u8; 16], hibit: u64) {
        let t0 = u32::from_le_bytes([block[0], block[1], block[2], block[3]]) as u64;
        let t1 = u32::from_le_bytes([block[4], block[5], block[6], block[7]]) as u64;
        let t2 = u32::from_le_bytes([block[8], block[9], block[10], block[11]]) as u64;
        let t3 = u32::from_le_bytes([block[12], block[13], block[14], block[15]]) as u64;

        let h0 = self.h[0] + (t0 & 0x03ff_ffff);
        let h1 = self.h[1] + (((t0 >> 26) | (t1 << 6)) & 0x03ff_ffff);
        let h2 = self.h[2] + (((t1 >> 20) | (t2 << 12)) & 0x03ff_ffff);
        let h3 = self.h[3] + (((t2 >> 14) | (t3 << 18)) & 0x03ff_ffff);
        let h4 = self.h[4] + (t3 >> 8) + hibit;

        let r0 = self.r[0] as u128;
        let r1 = self.r[1] as u128;
        let r2 = self.r[2] as u128;
        let r3 = self.r[3] as u128;
        let r4 = self.r[4] as u128;

        let s1 = r1 * 5;
        let s2 = r2 * 5;
        let s3 = r3 * 5;
        let s4 = r4 * 5;

        let d0 = (h0 as u128) * r0
            + (h1 as u128) * s4
            + (h2 as u128) * s3
            + (h3 as u128) * s2
            + (h4 as u128) * s1;
        let mut d1 = (h0 as u128) * r1
            + (h1 as u128) * r0
            + (h2 as u128) * s4
            + (h3 as u128) * s3
            + (h4 as u128) * s2;
        let mut d2 = (h0 as u128) * r2
            + (h1 as u128) * r1
            + (h2 as u128) * r0
            + (h3 as u128) * s4
            + (h4 as u128) * s3;
        let mut d3 = (h0 as u128) * r3
            + (h1 as u128) * r2
            + (h2 as u128) * r1
            + (h3 as u128) * r0
            + (h4 as u128) * s4;
        let mut d4 = (h0 as u128) * r4
            + (h1 as u128) * r3
            + (h2 as u128) * r2
            + (h3 as u128) * r1
            + (h4 as u128) * r0;

        let mut c = (d0 >> 26) as u64;
        let mut out0 = (d0 as u64) & 0x03ff_ffff;
        d1 += c as u128;
        c = (d1 >> 26) as u64;
        let mut out1 = (d1 as u64) & 0x03ff_ffff;
        d2 += c as u128;
        c = (d2 >> 26) as u64;
        let out2 = (d2 as u64) & 0x03ff_ffff;
        d3 += c as u128;
        c = (d3 >> 26) as u64;
        let out3 = (d3 as u64) & 0x03ff_ffff;
        d4 += c as u128;
        c = (d4 >> 26) as u64;
        let out4 = (d4 as u64) & 0x03ff_ffff;
        out0 += c * 5;
        c = out0 >> 26;
        out0 &= 0x03ff_ffff;
        out1 += c;

        self.h = [out0, out1, out2, out3, out4];
    }

    fn update_padded_16(&mut self, data: &[u8]) {
        let mut chunks = data.chunks_exact(16);
        for chunk in &mut chunks {
            let mut blk = [0u8; 16];
            blk.copy_from_slice(chunk);
            self.process_block(&blk, 1 << 24);
        }
        let rem = chunks.remainder();
        if !rem.is_empty() {
            // RFC 8439 §2.8 AEAD construction zero-pads AAD and ciphertext to
            // 16-byte boundaries, so every 16-byte AEAD MAC block carries the
            // full 2^128 bit (`1 << 24`).
            let mut blk = [0u8; 16];
            blk[..rem.len()].copy_from_slice(rem);
            self.process_block(&blk, 1 << 24);
        }
    }

    fn finalize(mut self) -> [u8; 16] {
        let mut h0 = self.h[0];
        let mut h1 = self.h[1];
        let mut h2 = self.h[2];
        let mut h3 = self.h[3];
        let mut h4 = self.h[4];

        let mut c = h1 >> 26;
        h1 &= 0x03ff_ffff;
        h2 += c;
        c = h2 >> 26;
        h2 &= 0x03ff_ffff;
        h3 += c;
        c = h3 >> 26;
        h3 &= 0x03ff_ffff;
        h4 += c;
        c = h4 >> 26;
        h4 &= 0x03ff_ffff;
        h0 += c * 5;
        c = h0 >> 26;
        h0 &= 0x03ff_ffff;
        h1 += c;

        // Compute g = h + 5 - 2^130
        let mut g0 = h0.wrapping_add(5);
        c = g0 >> 26;
        g0 &= 0x03ff_ffff;
        let mut g1 = h1.wrapping_add(c);
        c = g1 >> 26;
        g1 &= 0x03ff_ffff;
        let mut g2 = h2.wrapping_add(c);
        c = g2 >> 26;
        g2 &= 0x03ff_ffff;
        let mut g3 = h3.wrapping_add(c);
        c = g3 >> 26;
        g3 &= 0x03ff_ffff;
        let g4 = h4.wrapping_add(c).wrapping_sub(1 << 26);

        // Select h if g4 underflowed (bit 63 == 1), else select g.
        let mask = (g4 >> 63).wrapping_sub(1);
        g0 &= mask;
        g1 &= mask;
        g2 &= mask;
        g3 &= mask;
        let nmask = !mask;
        h0 = (h0 & nmask) | g0;
        h1 = (h1 & nmask) | g1;
        h2 = (h2 & nmask) | g2;
        h3 = (h3 & nmask) | g3;
        h4 = (h4 & nmask) | (g4 & mask);

        let f0_word = ((h0 | (h1 << 26)) & 0xffff_ffff) as u64;
        let f1_word = (((h1 >> 6) | (h2 << 20)) & 0xffff_ffff) as u64;
        let f2_word = (((h2 >> 12) | (h3 << 14)) & 0xffff_ffff) as u64;
        let f3_word = (((h3 >> 18) | (h4 << 8)) & 0xffff_ffff) as u64;

        let mut f = f0_word + (self.s[0] as u64);
        let t0 = f as u32;
        f = f1_word + (self.s[1] as u64) + (f >> 32);
        let t1 = f as u32;
        f = f2_word + (self.s[2] as u64) + (f >> 32);
        let t2 = f as u32;
        f = f3_word + (self.s[3] as u64) + (f >> 32);
        let t3 = f as u32;

        let mut tag = [0u8; 16];
        tag[0..4].copy_from_slice(&t0.to_le_bytes());
        tag[4..8].copy_from_slice(&t1.to_le_bytes());
        tag[8..12].copy_from_slice(&t2.to_le_bytes());
        tag[12..16].copy_from_slice(&t3.to_le_bytes());

        // Wipe internal state
        self.r = [0; 5];
        self.s = [0; 4];
        self.h = [0; 5];
        compiler_fence(Ordering::SeqCst);
        tag
    }
}

fn chacha20_poly1305_tag(
    key: &[u8; 32],
    nonce: &[u8; 12],
    aad: &[u8],
    ciphertext: &[u8],
) -> [u8; 16] {
    let mut block0 = chacha20_block(key, 0, nonce);
    let mut otk = [0u8; 32];
    otk.copy_from_slice(&block0[0..32]);
    zeroize_slice(&mut block0);

    let mut mac = Poly1305::new(&otk);
    zeroize_slice(&mut otk);

    mac.update_padded_16(aad);
    mac.update_padded_16(ciphertext);

    let mut lengths = [0u8; 16];
    lengths[0..8].copy_from_slice(&(aad.len() as u64).to_le_bytes());
    lengths[8..16].copy_from_slice(&(ciphertext.len() as u64).to_le_bytes());
    mac.process_block(&lengths, 1 << 24);
    mac.finalize()
}

/// Encrypt `plaintext` with RFC 8439 ChaCha20-Poly1305, returning `(ciphertext, 16B tag)`.
#[inline(never)]
pub fn chacha20_poly1305_seal(
    key: &[u8; 32],
    nonce: &[u8; 12],
    aad: &[u8],
    plaintext: &[u8],
) -> (Vec<u8>, [u8; 16]) {
    let ciphertext = chacha20_xor(key, 1, nonce, plaintext);
    let tag = chacha20_poly1305_tag(key, nonce, aad, &ciphertext);
    (ciphertext, tag)
}

/// Authenticate and decrypt `ciphertext` + `tag` with RFC 8439 ChaCha20-Poly1305.
///
/// Tag verification runs BEFORE `chacha20_xor`, so a tampered ciphertext or
/// wrong key returns `Err(GuardError::AuthenticationFailed)` without ever
/// generating or touching a single byte of candidate plaintext.
#[inline(never)]
pub fn chacha20_poly1305_open(
    key: &[u8; 32],
    nonce: &[u8; 12],
    aad: &[u8],
    ciphertext: &[u8],
    tag: &[u8; 16],
) -> Result<Vec<u8>, GuardError> {
    let expected_tag = chacha20_poly1305_tag(key, nonce, aad, ciphertext);
    if !ct_eq(&expected_tag, tag) {
        return Err(GuardError::AuthenticationFailed);
    }
    Ok(chacha20_xor(key, 1, nonce, ciphertext))
}

/// Encrypt `plaintext` with AES-256-GCM (`ring`), returning `(ciphertext, 16B tag)`.
pub fn aes_256_gcm_seal(
    key: &[u8; 32],
    nonce: &[u8; 12],
    aad: &[u8],
    plaintext: &[u8],
) -> Result<(Vec<u8>, [u8; 16]), GuardError> {
    let unbound =
        UnboundKey::new(&AES_256_GCM, key).map_err(|_| GuardError::AuthenticationFailed)?;
    let aead_key = LessSafeKey::new(unbound);
    let mut buf = plaintext.to_vec();
    let tag = aead_key
        .seal_in_place_separate_tag(Nonce::assume_unique_for_key(*nonce), Aad::from(aad), &mut buf)
        .map_err(|_| GuardError::AuthenticationFailed)?;
    let mut tag_bytes = [0u8; 16];
    tag_bytes.copy_from_slice(tag.as_ref());
    Ok((buf, tag_bytes))
}

/// Authenticate and decrypt `ciphertext` + `tag` with AES-256-GCM (`ring`).
/// Zeroizes the work buffer on failure so zero candidate bytes remain in memory.
pub fn aes_256_gcm_open(
    key: &[u8; 32],
    nonce: &[u8; 12],
    aad: &[u8],
    ciphertext: &[u8],
    tag: &[u8; 16],
) -> Result<Vec<u8>, GuardError> {
    let unbound =
        UnboundKey::new(&AES_256_GCM, key).map_err(|_| GuardError::AuthenticationFailed)?;
    let aead_key = LessSafeKey::new(unbound);
    let mut buf = Vec::with_capacity(ciphertext.len() + 16);
    buf.extend_from_slice(ciphertext);
    buf.extend_from_slice(tag);
    match aead_key.open_in_place(Nonce::assume_unique_for_key(*nonce), Aad::from(aad), &mut buf) {
        Ok(plain) => {
            let plain_len = plain.len();
            buf.truncate(plain_len);
            Ok(buf)
        }
        Err(_) => {
            zeroize_slice(&mut buf);
            Err(GuardError::AuthenticationFailed)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc8439_section_2_8_2_test_vector() {
        // Exact test vector from RFC 8439 Section 2.8.2 ("Sunscreen").
        let key: [u8; 32] = [
            0x80, 0x81, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x8b, 0x8c, 0x8d,
            0x8e, 0x8f, 0x90, 0x91, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0x9b,
            0x9c, 0x9d, 0x9e, 0x9f,
        ];
        let nonce: [u8; 12] = [
            0x07, 0x00, 0x00, 0x00, 0x40, 0x41, 0x42, 0x43, 0x44, 0x45, 0x46, 0x47,
        ];
        let aad: [u8; 12] = [
            0x50, 0x51, 0x52, 0x53, 0xc0, 0xc1, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7,
        ];
        let plaintext = b"Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.";

        let expected_ct: &[u8] = &[
            0xd3, 0x1a, 0x8d, 0x34, 0x64, 0x8e, 0x60, 0xdb, 0x7b, 0x86, 0xaf, 0xbc, 0x53, 0xef,
            0x7e, 0xc2, 0xa4, 0xad, 0xed, 0x51, 0x29, 0x6e, 0x08, 0xfe, 0xa9, 0xe2, 0xb5, 0xa7,
            0x36, 0xee, 0x62, 0xd6, 0x3d, 0xbe, 0xa4, 0x5e, 0x8c, 0xa9, 0x67, 0x12, 0x82, 0xfa,
            0xfb, 0x69, 0xda, 0x92, 0x72, 0x8b, 0x1a, 0x71, 0xde, 0x0a, 0x9e, 0x06, 0x0b, 0x29,
            0x05, 0xd6, 0xa5, 0xb6, 0x7e, 0xcd, 0x3b, 0x36, 0x92, 0xdd, 0xbd, 0x7f, 0x2d, 0x77,
            0x8b, 0x8c, 0x98, 0x03, 0xae, 0xe3, 0x28, 0x09, 0x1b, 0x58, 0xfa, 0xb3, 0x24, 0xe4,
            0xfa, 0xd6, 0x75, 0x94, 0x55, 0x85, 0x80, 0x8b, 0x48, 0x31, 0xd7, 0xbc, 0x3f, 0xf4,
            0xde, 0xf0, 0x8e, 0x4b, 0x7a, 0x9d, 0xe5, 0x76, 0xd2, 0x65, 0x86, 0xce, 0xc6, 0x4b,
            0x61, 0x16,
        ];
        let expected_tag: [u8; 16] = [
            0x1a, 0xe1, 0x0b, 0x59, 0x4f, 0x09, 0xe2, 0x6a, 0x7e, 0x90, 0x2e, 0xcb, 0xd0, 0x60,
            0x06, 0x91,
        ];

        let (ct, tag) = chacha20_poly1305_seal(&key, &nonce, &aad, plaintext);
        assert_eq!(ct.as_slice(), expected_ct);
        assert_eq!(tag, expected_tag);

        let opened = chacha20_poly1305_open(&key, &nonce, &aad, &ct, &tag).unwrap();
        assert_eq!(opened.as_slice(), plaintext);

        // Wrong key rejects with AuthenticationFailed and 0 leaked bytes.
        let mut wrong_key = key;
        wrong_key[0] ^= 0x01;
        assert!(matches!(
            chacha20_poly1305_open(&wrong_key, &nonce, &aad, &ct, &tag),
            Err(GuardError::AuthenticationFailed)
        ));
    }
}
