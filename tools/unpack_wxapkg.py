#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""Decrypt + unpack PC WeChat mini-program wxapkg (V1MMWX encrypted format).

Algorithm (from pc_wxapkg_decrypt):
  key = PBKDF2-HMAC-SHA1(password=appid, salt=b'saltiest', iterations=1000, dklen=32)
  iv  = b'the iv: 16 bytes'
  file = b'V1MMWX' + AES-256-CBC(plain[:1023]) + xor(plain[1023:], appid[-2] or 0x66)

Usage:
  python unpack_wxapkg.py --appid wx... -f in.wxapkg -o out_dir
"""
import argparse
import hashlib
import os
import struct
import sys

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes


def decrypt(data: bytes, appid: str) -> bytes:
    if data[:6] != b"V1MMWX":
        # already plain
        return data
    key = hashlib.pbkdf2_hmac("sha1", appid.encode(), b"saltiest", 1000, 32)
    iv = b"the iv: 16 bytes"
    enc = data[6:6 + 1024]
    rest = data[6 + 1024:]
    dec = Cipher(algorithms.AES(key), modes.CBC(iv)).decryptor()
    first = dec.update(enc) + dec.finalize()
    xor_key = ord(appid[-2]) if len(appid) >= 2 else 0x66
    tail = bytes(b ^ xor_key for b in rest)
    return first[:1023] + tail


def parse_index(plain: bytes, header_len: int, index_len: int, body_len: int):
    index = plain[header_len:header_len + index_len]
    (count,) = struct.unpack(">I", index[:4])
    pos = 4
    files = []
    for _ in range(count):
        (name_len,) = struct.unpack(">I", index[pos:pos + 4]); pos += 4
        name = index[pos:pos + name_len].decode("utf-8"); pos += name_len
        (off, size) = struct.unpack(">II", index[pos:pos + 8]); pos += 8
        files.append((name, off, size))
    ok = (pos == index_len and files and max(o + s for _, o, s in files) == len(plain))
    return files, ok


def unpack(plain: bytes, out_dir: str):
    if not plain or plain[0] != 0xBE:
        print("WARNING: first byte is %r, expected 0xBE" % plain[:1])
    (info, index_len, body_len) = struct.unpack(">III", plain[1:13])
    print("header: info=%08x index_len=%d body_len=%d total=%d" % (info, index_len, body_len, len(plain)))
    files = None
    for header_len in (14, 13, 9):
        try:
            cand, ok = parse_index(plain, header_len, index_len, body_len)
        except Exception:
            continue
        if ok:
            print("index format OK with header_len =", header_len, "files =", len(cand))
            files = cand
            break
    if files is None:
        raise RuntimeError("could not parse wxapkg index")
    print("header_len =", header_len, "files =", len(files))
    for name, off, size in files:
        content = plain[off:off + size]
        target = os.path.join(out_dir, *name.replace("\\", "/").split("/"))
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with open(target, "wb") as f:
            f.write(content)
    return files


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--appid", required=True)
    ap.add_argument("-f", "--file", required=True)
    ap.add_argument("-o", "--out", required=True)
    args = ap.parse_args()
    with open(args.file, "rb") as f:
        raw = f.read()
    plain = decrypt(raw, args.appid)
    print("decrypted head:", plain[:32].hex())
    os.makedirs(args.out, exist_ok=True)
    files = unpack(plain, args.out)
    print("extracted %d files" % len(files))
    for n, o, s in files:
        print("  %-60s %8d" % (n, s))


if __name__ == "__main__":
    main()
