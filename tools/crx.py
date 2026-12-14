#!/usr/bin/env python3
"""Build and verify RSA CRX3 packages. Private keys never leave memory."""
import argparse
import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import re
import struct
import zipfile

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa

DEFAULT_RELEASE_REPO = '1nh0/Vivaldi-extension-dev'
SIGNATURE_CONTEXT = b'CRX3 SignedData\x00'


def repository(value):
    if not re.fullmatch(r'[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+', value):
        raise ValueError('Release repository must be owner/name')
    return value


def feed_url(platform, release_repo=DEFAULT_RELEASE_REPO):
    if platform not in ('android', 'windows'):
        raise ValueError('Platform must be android or windows')
    return (f'https://github.com/{repository(release_repo)}/releases/download/'
            f'update-feed/{platform}-updates.xml')


def extension_id(public_key):
    identity = hashlib.sha256(public_key).digest()[:16]
    return ''.join(chr(97 + nibble) for byte in identity for nibble in (byte >> 4, byte & 15))


def _varint(value):
    result = bytearray()
    while value > 127:
        result.append((value & 127) | 128)
        value >>= 7
    result.append(value)
    return bytes(result)


def _field(number, value):
    return _varint((number << 3) | 2) + _varint(len(value)) + value


def _read_varint(data, offset):
    value = 0
    for shift in range(0, 70, 7):
        if offset >= len(data):
            raise ValueError('Truncated protobuf varint')
        byte = data[offset]
        offset += 1
        value |= (byte & 127) << shift
        if byte < 128:
            return value, offset
    raise ValueError('Oversized protobuf varint')


def _fields(data):
    """Parse independently of the encoder; reject ambiguous/unsupported fields."""
    result = {}
    offset = 0
    while offset < len(data):
        tag, offset = _read_varint(data, offset)
        if tag & 7 != 2 or tag >> 3 == 0:
            raise ValueError('Expected a length-delimited protobuf field')
        size, offset = _read_varint(data, offset)
        end = offset + size
        if end > len(data) or tag >> 3 in result:
            raise ValueError('Truncated or duplicate protobuf field')
        result[tag >> 3] = data[offset:end]
        offset = end
    return result


def version_tuple(value):
    if not isinstance(value, str) or not re.fullmatch(r'(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*)){0,3}', value):
        raise ValueError('Expected a Chromium numeric version')
    parts = tuple(map(int, value.split('.')))
    if any(part > 65535 for part in parts) or not any(parts):
        raise ValueError('Version components must be 0..65535 and not all zero')
    return parts + (0,) * (4 - len(parts))


def _archive(data):
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        names = archive.namelist()
        if len(names) != len(set(names)) or 'manifest.json' not in names:
            raise ValueError('ZIP needs one root manifest and unique members')
        files = {}
        for info in archive.infolist():
            name = info.filename
            path = PurePosixPath(name)
            if (path.is_absolute() or '..' in path.parts or '\\' in name
                    or ':' in name or (info.external_attr >> 16) & 0o170000 == 0o120000):
                raise ValueError('Unsafe ZIP member')
            if not info.is_dir():
                files[name] = archive.read(info)
    manifest = json.loads(files['manifest.json'])
    version_tuple(manifest.get('version'))
    return files, manifest


def _zip(files):
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for name, data in sorted(files.items()):
            info = zipfile.ZipInfo(name, date_time=(2024, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o100644 << 16
            archive.writestr(info, data)
    return stream.getvalue()


def build_crx(source, key_path, *, platform, release_repo=DEFAULT_RELEASE_REPO):
    """Return signed bytes; source folder/ZIP is never changed."""
    source, key_path = Path(source), Path(key_path)
    if source.is_dir():
        files = {}
        for path in sorted(source.rglob('*')):
            if path.is_symlink():
                raise ValueError('Symlinks cannot be packaged')
            if path.is_file():
                if path.resolve() == key_path.resolve() or path.suffix.lower() == '.pem':
                    raise ValueError('Signing keys cannot be packaged')
                files[path.relative_to(source).as_posix()] = path.read_bytes()
        files, manifest = _archive(_zip(files))
    else:
        files, manifest = _archive(source.read_bytes())
    # Any PEM private key (PKCS#8, RSA, EC, encrypted or OpenSSH) blocks packaging.
    if any(name.lower().endswith('.pem') or re.search(rb'-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----', data)
           for name, data in files.items()):
        raise ValueError('Private key material cannot be packaged')
    manifest['update_url'] = feed_url(platform, release_repo)
    # The extension checks this signed package's feed on demand. GitHub redirects assets.
    permissions = manifest.get('optional_host_permissions', [])
    manifest['optional_host_permissions'] = list(dict.fromkeys([
        *permissions, 'https://github.com/*', 'https://release-assets.githubusercontent.com/*',
    ]))
    files['manifest.json'] = (json.dumps(manifest, indent=2) + '\n').encode()
    payload = _zip(files)
    # Do not retain, print, copy or write the PEM bytes.
    key = serialization.load_pem_private_key(key_path.read_bytes(), password=None)
    if not isinstance(key, rsa.RSAPrivateKey) or key.key_size < 2048:
        raise ValueError('Signing requires RSA with at least 2048 bits')
    public = key.public_key().public_bytes(serialization.Encoding.DER,
                                          serialization.PublicFormat.SubjectPublicKeyInfo)
    signed = _field(1, hashlib.sha256(public).digest()[:16])
    signature = key.sign(SIGNATURE_CONTEXT + struct.pack('<I', len(signed)) + signed + payload,
                         padding.PKCS1v15(), hashes.SHA256())
    header = _field(2, _field(1, public) + _field(2, signature)) + _field(10000, signed)
    return b'Cr24' + struct.pack('<II', 3, len(header)) + header + payload


def verify_crx(data):
    """Parse the header, check key-derived identity and verify the ZIP signature."""
    if len(data) < 12 or data[:4] != b'Cr24':
        raise ValueError('Not a CRX file')
    version, size = struct.unpack_from('<II', data, 4)
    if version != 3 or size > len(data) - 12:
        raise ValueError('Unsupported or truncated CRX header')
    header = _fields(data[12:12 + size])
    if set(header) != {2, 10000}:
        raise ValueError('Expected one RSA proof and SignedData')
    proof, signed = _fields(header[2]), _fields(header[10000])
    if set(proof) != {1, 2} or set(signed) != {1} or len(signed[1]) != 16:
        raise ValueError('Invalid RSA proof or CRX identity')
    public = serialization.load_der_public_key(proof[1])
    if not isinstance(public, rsa.RSAPublicKey) or public.key_size < 2048:
        raise ValueError('Expected RSA public key of at least 2048 bits')
    if signed[1] != hashlib.sha256(proof[1]).digest()[:16]:
        raise ValueError('CRX identity does not match public key')
    payload = data[12 + size:]
    public.verify(proof[2], SIGNATURE_CONTEXT + struct.pack('<I', len(header[10000]))
                  + header[10000] + payload, padding.PKCS1v15(), hashes.SHA256())
    files, manifest = _archive(payload)
    return {'extension_id': extension_id(proof[1]), 'version': manifest['version'],
            'sha256': hashlib.sha256(data).hexdigest(), 'manifest': manifest, 'files': files}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--release-repo', default=DEFAULT_RELEASE_REPO)
    sub = parser.add_subparsers(dest='action', required=True)
    build = sub.add_parser('build')
    build.add_argument('source', type=Path)
    build.add_argument('--key', type=Path, required=True)
    build.add_argument('--platform', choices=('android', 'windows'), required=True)
    build.add_argument('--out', type=Path, required=True)
    verify = sub.add_parser('verify')
    verify.add_argument('crx', type=Path)
    args = parser.parse_args(argv)
    try:
        repository(args.release_repo)
        if args.action == 'build':
            data = build_crx(args.source, args.key, platform=args.platform, release_repo=args.release_repo)
            result = verify_crx(data)
            args.out.parent.mkdir(parents=True, exist_ok=True)
            if args.out.resolve() == args.key.resolve():
                raise ValueError('Output cannot overwrite the signing key')
            args.out.write_bytes(data)
        else:
            result = verify_crx(args.crx.read_bytes())
        print(json.dumps({k: result[k] for k in ('extension_id', 'version', 'sha256')}))
    except Exception:
        # Library exceptions can include input paths/content. Never echo key input.
        parser.exit(1, 'CRX operation failed: check inputs, RSA key and signature.\n')


if __name__ == '__main__':
    main()
