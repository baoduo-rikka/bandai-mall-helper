#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""生成仅供本工具使用的本地 CA 证书（首次运行登录助手时自动调用）。

生成文件（默认写入项目 mitmconf/ 目录）：
  mitmproxy-ca.pem        CA 私钥 + 证书（mitm_simple.py 读取，用于动态签发域名证书）
  mitmproxy-ca-cert.cer   CA 证书 DER（供 certutil 导入当前用户受信任根）
  mitmproxy-ca-cert.pem   CA 证书 PEM

已存在时不覆盖，直接输出 CA_EXISTS。
"""
import argparse
import os
import sys
from datetime import datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
PROJECT = os.path.dirname(HERE)
_PYDEPS = os.path.join(PROJECT, "runtime", "pydeps")
if os.path.isdir(_PYDEPS) and _PYDEPS not in sys.path:
    sys.path.insert(0, _PYDEPS)

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID

CA_COMMON_NAME = "BandaiHelper Local CA"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dir", default=os.path.join(PROJECT, "mitmconf"))
    args = ap.parse_args()
    d = args.dir
    os.makedirs(d, exist_ok=True)
    pem_path = os.path.join(d, "mitmproxy-ca.pem")
    cer_path = os.path.join(d, "mitmproxy-ca-cert.cer")
    cert_pem_path = os.path.join(d, "mitmproxy-ca-cert.pem")
    if os.path.exists(pem_path) and os.path.exists(cer_path):
        print("CA_EXISTS " + pem_path)
        return 0

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([
        x509.NameAttribute(NameOID.ORGANIZATION_NAME, "BandaiHelper"),
        x509.NameAttribute(NameOID.COMMON_NAME, CA_COMMON_NAME),
    ])
    now = datetime.now(timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(days=1))
        .not_valid_after(now + timedelta(days=3650))
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True, content_commitment=False, key_encipherment=False,
                data_encipherment=False, key_agreement=False, key_cert_sign=True,
                crl_sign=True, encipher_only=False, decipher_only=False,
            ), critical=True)
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
        .sign(key, hashes.SHA256())
    )
    key_pem = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.TraditionalOpenSSL,
        serialization.NoEncryption())
    cert_pem = cert.public_bytes(serialization.Encoding.PEM)
    with open(pem_path, "wb") as f:
        f.write(key_pem)
        f.write(cert_pem)
    with open(cert_pem_path, "wb") as f:
        f.write(cert_pem)
    with open(cer_path, "wb") as f:
        f.write(cert.public_bytes(serialization.Encoding.DER))
    print("CA_CREATED " + pem_path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
