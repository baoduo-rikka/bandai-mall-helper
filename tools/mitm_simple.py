#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
极简 MITM 代理：用 mitmproxy 已有的 CA 私钥动态签发证书，拦截 HTTPS 并记录请求头。
用途：在小程序重新登录时捕获新的 api-access-token（mitmproxy 不可用时替代方案）。

用法：
  python tools/mitm_simple.py --port 8899 --out capture/flows.jsonl
输出：与 mitmproxy 版 mitm_capture.py 相同的 jsonl 格式（kind=request/response）。
"""
import argparse
import json
import os
import socket
import ssl
import struct
import sys
import threading
import time
from datetime import datetime, timedelta, timezone

# 便携包：cryptography 等第三方依赖放在 runtime/pydeps（嵌入式 Python 默认不加载 site-packages）
_PYDEPS = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "runtime", "pydeps")
if os.path.isdir(_PYDEPS) and _PYDEPS not in sys.path:
    sys.path.insert(0, _PYDEPS)

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID

HERE = os.path.dirname(os.path.abspath(__file__))
PROJECT = os.path.dirname(HERE)
CA_PEM = os.path.join(PROJECT, "mitmconf", "mitmproxy-ca.pem")
CERT_DIR = os.path.join(PROJECT, "mitmconf", "generated")

LOG_LOCK = threading.Lock()
OUT_PATH = None


def log_record(rec):
    line = json.dumps(rec, ensure_ascii=False)
    with LOG_LOCK:
        with open(OUT_PATH, "a", encoding="utf-8") as f:
            f.write(line + "\n")


def now_str():
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def load_ca():
    """从 mitmproxy-ca.pem 里读出 CA 私钥与证书"""
    data = open(CA_PEM, "rb").read()
    # 拆分多段 PEM
    blocks = []
    cur = []
    inside = False
    for line in data.split(b"\n"):
        if b"-----BEGIN" in line:
            inside = True
            cur = [line]
        elif b"-----END" in line:
            cur.append(line)
            blocks.append(b"\n".join(cur) + b"\n")
            inside = False
        elif inside:
            cur.append(line)
    key_pem = None
    cert_pem = None
    for b in blocks:
        if b"PRIVATE KEY" in b:
            key_pem = b
        elif b"CERTIFICATE" in b:
            cert_pem = b
    if not key_pem or not cert_pem:
        raise SystemExit("CA 文件解析失败：需要私钥+证书")
    key = serialization.load_pem_private_key(key_pem, password=None)
    cert = x509.load_pem_x509_certificate(cert_pem)
    return key, cert


CA_KEY, CA_CERT = load_ca()
CERT_CACHE = {}
CERT_LOCK = threading.Lock()


def cert_for(host):
    """为 host 签发证书（缓存），返回 (certfile, keyfile)"""
    safe = host.replace(":", "_").replace("*", "_")
    cert_path = os.path.join(CERT_DIR, safe + ".pem")
    key_path = os.path.join(CERT_DIR, safe + ".key")
    with CERT_LOCK:
        if host in CERT_CACHE and os.path.exists(cert_path):
            return CERT_CACHE[host]
    os.makedirs(CERT_DIR, exist_ok=True)
    if not (os.path.exists(cert_path) and os.path.exists(key_path)):
        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        subject = issuer = x509.Name([
            x509.NameAttribute(NameOID.COMMON_NAME, host),
        ])
        try:
            san = x509.SubjectAlternativeName([x509.DNSName(host)])
        except Exception:
            san = x509.SubjectAlternativeName([x509.DNSName("localhost")])
        now = datetime.now(timezone.utc)
        cert = (
            x509.CertificateBuilder()
            .subject_name(subject)
            .issuer_name(CA_CERT.subject)
            .public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - timedelta(days=1))
            .not_valid_after(now + timedelta(days=365))
            .add_extension(san, critical=False)
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
            .add_extension(
                x509.KeyUsage(
                    digital_signature=True, content_commitment=False, key_encipherment=True,
                    data_encipherment=False, key_agreement=False, key_cert_sign=False,
                    crl_sign=False, encipher_only=False, decipher_only=False,
                ), critical=True)
            .add_extension(x509.ExtendedKeyUsage([x509.oid.ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
            .sign(CA_KEY, hashes.SHA256())
        )
        with open(key_path, "wb") as f:
            f.write(key.private_bytes(
                serialization.Encoding.PEM,
                serialization.PrivateFormat.TraditionalOpenSSL,
                serialization.NoEncryption()))
        # 证书文件需包含 CA 证书以便完整链
        with open(cert_path, "wb") as f:
            f.write(cert.public_bytes(serialization.Encoding.PEM))
            f.write(CA_CERT.public_bytes(serialization.Encoding.PEM))
    with CERT_LOCK:
        CERT_CACHE[host] = (cert_path, key_path)
    return cert_path, key_path


def parse_headers(raw_head):
    lines = raw_head.split(b"\r\n")
    first = lines[0].decode("latin1", "replace")
    headers = {}
    order = []
    for ln in lines[1:]:
        if b":" not in ln:
            continue
        k, v = ln.split(b":", 1)
        ks = k.decode("latin1").strip()
        vs = v.decode("latin1").strip()
        headers[ks] = vs
        order.append(ks)
    return first, headers


def relay_client(client_sock, host, port):
    """处理一个已建立的 TLS 连接（keep-alive 循环）"""
    client_sock.settimeout(60)
    buf = b""
    while True:
        # 读到完整请求头
        while b"\r\n\r\n" not in buf:
            try:
                chunk = client_sock.recv(65536)
            except (socket.timeout, OSError):
                return
            if not chunk:
                return
            buf += chunk
            if len(buf) > 4_000_000:
                return
        head, rest = buf.split(b"\r\n\r\n", 1)
        try:
            first, headers = parse_headers(head)
            parts = first.split(" ")
            method = parts[0]
            path = parts[1] if len(parts) > 1 else "/"
        except Exception:
            return
        clen = 0
        try:
            clen = int(headers.get("Content-Length") or headers.get("content-length") or 0)
        except ValueError:
            clen = 0
        body = rest
        while len(body) < clen:
            try:
                chunk = client_sock.recv(65536)
            except (socket.timeout, OSError):
                return
            if not chunk:
                break
            body += chunk
        body = body[:clen]
        buf = b""

        # ---- 记录请求 ----
        try:
            text_body = ""
            ctype = (headers.get("Content-Type") or "").lower()
            if "json" in ctype or "text" in ctype:
                text_body = body.decode("utf-8", "replace")
            log_record({
                "t": now_str(), "kind": "request", "method": method,
                "url": "https://" + host + path, "http_version": "HTTP/1.1",
                "headers": headers, "body": text_body[:8000],
                "size": len(body), "client": "simple-mitm",
            })
        except Exception as e:
            print("[log-error]", e, file=sys.stderr)

        # ---- 转发到真实服务器 ----
        try:
            upstream = socket.create_connection((host, port), timeout=20)
            ctx = ssl.create_default_context()
            up = ctx.wrap_socket(upstream, server_hostname=host)
            up.sendall(head + b"\r\n\r\n" + body)
            # 读响应并透传
            resp_head = b""
            while b"\r\n\r\n" not in resp_head:
                chunk = up.recv(65536)
                if not chunk:
                    break
                resp_head += chunk
            if b"\r\n\r\n" in resp_head:
                rhead, rrest = resp_head.split(b"\r\n\r\n", 1)
                try:
                    rfirst, rheaders = parse_headers(rhead)
                    status = int(rfirst.split(" ")[1])
                except Exception:
                    status = 0
                # 记录响应状态（不解析 body）
                log_record({
                    "t": now_str(), "kind": "response", "url": "https://" + host + path,
                    "method": method, "status": status,
                    "content_type": (rheaders.get("Content-Type") or "").lower(),
                    "headers": rheaders, "body": "",
                })
                client_sock.sendall(rhead + b"\r\n\r\n" + rrest)
                # 继续透传剩余
                while True:
                    try:
                        chunk = up.recv(65536)
                    except (socket.timeout, OSError):
                        break
                    if not chunk:
                        break
                    client_sock.sendall(chunk)
                try:
                    up.close()
                except Exception:
                    pass
                # 检查是否 Connection: close
                if (rheaders.get("Connection") or "").lower() == "close":
                    return
                continue
            else:
                client_sock.sendall(resp_head)
                try:
                    up.close()
                except Exception:
                    pass
                return
        except Exception as e:
            print("[upstream-error] %s %s: %r" % (host, path, e), file=sys.stderr)
            try:
                client_sock.sendall(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
            except Exception:
                pass
            return


def handle_conn(client_sock, addr):
    try:
        client_sock.settimeout(30)
        data = b""
        while b"\r\n\r\n" not in data:
            chunk = client_sock.recv(8192)
            if not chunk:
                client_sock.close()
                return
            data += chunk
        first_line = data.split(b"\r\n", 1)[0].decode("latin1", "replace")
        if not first_line.upper().startswith("CONNECT"):
            # 普通 HTTP 代理请求
            client_sock.close()
            return
        target = first_line.split(" ")[1]
        host, _, port_s = target.partition(":")
        port = int(port_s or 443)
        client_sock.sendall(b"HTTP/1.1 200 Connection established\r\n\r\n")
        cert_path, key_path = cert_for(host)
        sctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        sctx.load_cert_chain(cert_path, key_path)
        try:
            tls = sctx.wrap_socket(client_sock, server_side=True)
        except Exception:
            try:
                client_sock.close()
            except Exception:
                pass
            return
        relay_client(tls, host, port)
    except Exception as e:
        print("[conn-error]", repr(e), file=sys.stderr)
        try:
            client_sock.close()
        except Exception:
            pass


def main():
    global OUT_PATH
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8899)
    ap.add_argument("--out", default=os.path.join(PROJECT, "capture", "flows.jsonl"))
    args = ap.parse_args()
    OUT_PATH = args.out
    os.makedirs(os.path.dirname(OUT_PATH), exist_ok=True)
    print("[simple-mitm] CA loaded, cert dir:", CERT_DIR)
    print("[simple-mitm] listening on 127.0.0.1:%d, output %s" % (args.port, OUT_PATH))
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", args.port))
    srv.listen(64)
    while True:
        try:
            c, a = srv.accept()
        except KeyboardInterrupt:
            break
        t = threading.Thread(target=handle_conn, args=(c, a), daemon=True)
        t.start()


if __name__ == "__main__":
    main()
