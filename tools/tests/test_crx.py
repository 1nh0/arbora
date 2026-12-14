"""Offline CRX/feed regression tests. All private keys are generated per test."""
import contextlib
import hashlib
import io
import json
from pathlib import Path
import struct
import sys
import tempfile
import unittest
from unittest.mock import patch
import xml.etree.ElementTree as ET
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
import crx
import make_update_feed as feed
import check_update_feed as checker


def independent_parse(data):
    """Test-only decoder: no writer or production parser helper calls."""
    def fields(raw):
        values, position = {}, 0
        def number():
            nonlocal position
            result, shift = 0, 0
            while True:
                byte = raw[position]
                position += 1
                result |= (byte & 127) << shift
                if byte < 128:
                    return result
                shift += 7
        while position < len(raw):
            tag, size = number(), number()
            assert tag & 7 == 2
            values[tag >> 3] = raw[position:position + size]
            position += size
        return values
    magic, version, size = struct.unpack('<4sII', data[:12])
    assert (magic, version) == (b'Cr24', 3)
    header = fields(data[12:12 + size])
    proof, signed = fields(header[2]), header[10000]
    identity = fields(signed)[1]
    assert identity == hashlib.sha256(proof[1]).digest()[:16]
    public = serialization.load_der_public_key(proof[1])
    payload = data[12 + size:]
    public.verify(proof[2], b'CRX3 SignedData\0' + struct.pack('<I', len(signed)) + signed + payload,
                  padding.PKCS1v15(), hashes.SHA256())
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        manifest = json.loads(archive.read('manifest.json'))
    return ''.join(chr(97 + int(n, 16)) for n in identity.hex()), manifest


class CrxTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.source = self.root / 'source'
        self.source.mkdir()
        self.manifest = {'manifest_version': 3, 'name': 'Synthetic test', 'version': '0.8.6'}
        (self.source / 'manifest.json').write_bytes(json.dumps(self.manifest).encode())
        # Bytes, not text: Windows text mode would write \r\n and change the payload.
        (self.source / 'worker.js').write_bytes(b'// Synthetic worker\n')
        self.key = self.root / 'disposable.pem'
        self.key_bytes = rsa.generate_private_key(public_exponent=65537, key_size=2048).private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())
        self.key.write_bytes(self.key_bytes)
        self.data = crx.build_crx(self.source, self.key, platform='android')
        self.path = self.root / 'arbora-android-0.8.6.crx'
        self.path.write_bytes(self.data)

    def test_independent_parser_and_source_isolation(self):
        identity, manifest = independent_parse(self.data)
        info = crx.verify_crx(self.data)
        self.assertRegex(identity, r'^[a-p]{32}$')
        self.assertEqual(identity, info['extension_id'])
        self.assertEqual(manifest['update_url'], crx.feed_url('android'))
        self.assertEqual(json.loads((self.source / 'manifest.json').read_bytes()), self.manifest)
        self.assertEqual(info['files']['worker.js'], b'// Synthetic worker\n')

    def test_golden(self):
        data = (Path(__file__).parent / 'fixtures/update-test-0.0.2.crx').read_bytes()
        self.assertEqual(len(data), 1790)
        self.assertEqual(hashlib.sha256(data).hexdigest(),
                         '81895a736247e3a2eedb50509bbc614532770456600b40fce1bbdda9bd5f5b22')
        info = crx.verify_crx(data)
        self.assertEqual(info['extension_id'], 'adjoejpbffinamkiaodafbhnnjpdncfj')
        self.assertEqual(info['version'], '0.0.2')
        # Historical fixture, signed before the project moved to 1nh0/arbora: its
        # update_url names a repository that no longer exists, so check only the
        # shape. The hash above already pins every byte of the file.
        self.assertRegex(info['manifest']['update_url'],
                         r'^https://github\.com/[^/]+/[^/]+/releases/latest/download/updates\.xml$')
        self.assertEqual(independent_parse(data)[0], info['extension_id'])

    def test_tampered_zip_header_and_wrong_public_key_fail(self):
        header_size = struct.unpack_from('<I', self.data, 8)[0]
        for index in (12 + header_size + 45, 16, 12 + header_size - 1):
            damaged = bytearray(self.data)
            damaged[index] ^= 1
            with self.subTest(index=index), self.assertRaises(Exception):
                crx.verify_crx(bytes(damaged))
        old = serialization.load_pem_private_key(self.key_bytes, None).public_key().public_bytes(
            serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
        other = rsa.generate_private_key(public_exponent=65537, key_size=2048).public_key().public_bytes(
            serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
        with self.assertRaises(ValueError):
            crx.verify_crx(self.data.replace(old, other, 1))
        self.assertNotEqual(crx.extension_id(old), crx.extension_id(other))

    def test_malformed_headers(self):
        cases = [b'', b'Cr24', b'Cr24' + struct.pack('<II', 2, 0),
                 b'Cr24' + struct.pack('<II', 3, 0xffffffff),
                 b'Cr24' + struct.pack('<II', 3, 2) + b'\x80\x80']
        for data in cases:
            with self.subTest(data=data), self.assertRaises(ValueError):
                crx.verify_crx(data)

    def test_zip_source_and_custom_repository(self):
        source_zip = self.root / 'normal.zip'
        with zipfile.ZipFile(source_zip, 'w') as archive:
            for path in self.source.iterdir():
                archive.write(path, path.name)
        before = source_zip.read_bytes()
        data = crx.build_crx(source_zip, self.key, platform='windows', release_repo='example/releases')
        self.assertEqual(crx.verify_crx(data)['manifest']['update_url'], crx.feed_url('windows', 'example/releases'))
        self.assertEqual(before, source_zip.read_bytes())

    def test_exact_tags_and_feed_attributes(self):
        for tag in ('0.8.6', 'v0.8.6'):
            root = ET.fromstring(feed.make_feed(self.path, 'android', tag))
            self.assertEqual(root.tag, '{' + feed.NAMESPACE + '}gupdate')
            self.assertEqual(root.attrib, {'protocol': '2.0'})
            self.assertEqual(root[0].attrib, {'appid': crx.verify_crx(self.data)['extension_id']})
            self.assertEqual(root[0][0].attrib, {
                'codebase': f'https://github.com/1nh0/arbora/releases/download/{tag}/{self.path.name}',
                'version': '0.8.6', 'hash_sha256': hashlib.sha256(self.data).hexdigest()})

    def offline(self, data=None):
        url = crx.feed_url('android')
        xml = feed.make_feed(self.path, 'android', '0.8.6') if data is None else data
        asset = feed.crx_url(crx.DEFAULT_RELEASE_REPO, '0.8.6', self.path.name)
        requests = []
        def download(target):
            requests.append(target)
            return {url: xml, asset: self.data}[target]
        return url, asset, requests, download

    def test_checker_uses_only_injected_download(self):
        url, asset, requests, download = self.offline()
        with patch.object(checker.urllib.request, 'urlopen', side_effect=AssertionError('Network forbidden')):
            self.assertEqual(checker.check_feed(url, installed='0.8.5', download=download)['version'], '0.8.6')
            self.assertEqual(requests, [url, asset])
            self.assertEqual(checker.check_crx(asset, download=download)['sha256'], hashlib.sha256(self.data).hexdigest())

    def test_feed_mismatches(self):
        original = feed.make_feed(self.path, 'android', '0.8.6')
        mutations = [('appid', 'a' * 32), ('version', '0.8.7'), ('hash_sha256', '0' * 64),
                     ('codebase', 'https://example.invalid/test.crx')]
        for attribute, value in mutations:
            root = ET.fromstring(original)
            (root[0] if attribute == 'appid' else root[0][0]).set(attribute, value)
            url, _, _, download = self.offline(ET.tostring(root))
            with self.subTest(attribute=attribute), self.assertRaises(ValueError):
                checker.check_feed(url, download=download)
        url, _, _, download = self.offline()
        with self.assertRaises(ValueError):
            checker.check_feed(url.replace('android-', 'windows-'), download=lambda target: download(url) if target.endswith('.xml') else self.data)
        for version in ('0.8.6', '0.8.6.0', '0.8.7', '1', 'invalid'):
            with self.subTest(version=version), self.assertRaises(ValueError):
                checker.check_feed(url, installed=version, download=download)
        broken = bytearray(self.data)
        broken[-1] ^= 1
        with self.assertRaises(Exception):
            checker.check_feed(url, download=lambda target: original if target.endswith('.xml') else bytes(broken))

    def test_no_private_key_in_artifacts_or_logs(self):
        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            crx.main(['build', str(self.source), '--key', str(self.key), '--platform', 'android', '--out', str(self.path)])
            feed.main(['--crx', str(self.path), '--platform', 'android', '--tag', 'v0.8.6', '--out', str(self.root)])
            crx.main(['verify', str(self.path)])
        outputs = [output.getvalue().encode(), self.data, *crx.verify_crx(self.data)['files'].values(),
                   (self.root / 'android-updates.xml').read_bytes()]
        for data in outputs:
            self.assertNotIn(self.key_bytes, data)
            self.assertNotIn(b'-----BEGIN PRIVATE KEY-----', data)
            self.assertNotIn(b'-----BEGIN RSA PRIVATE KEY-----', data)
        self.assertEqual(self.key.read_bytes(), self.key_bytes)
        self.assertEqual(list(self.root.rglob('*.pem')), [self.key])

    def test_rejects_keys_in_payload_and_small_keys(self):
        (self.source / 'leak.pem').write_bytes(self.key_bytes)
        with self.assertRaises(ValueError):
            crx.build_crx(self.source, self.key, platform='android')
        (self.source / 'leak.pem').unlink()
        for header in (b'PRIVATE KEY', b'RSA PRIVATE KEY', b'EC PRIVATE KEY',
                       b'ENCRYPTED PRIVATE KEY', b'OPENSSH PRIVATE KEY'):
            (self.source / 'config.js').write_bytes(b'// -----BEGIN ' + header + b'-----\n')
            with self.subTest(header=header), self.assertRaises(ValueError):
                crx.build_crx(self.source, self.key, platform='android')
        (self.source / 'config.js').unlink()
        weak = rsa.generate_private_key(public_exponent=65537, key_size=1024)
        self.key.write_bytes(weak.private_bytes(serialization.Encoding.PEM,
                            serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
        with self.assertRaises(ValueError):
            crx.build_crx(self.source, self.key, platform='android')


if __name__ == '__main__':
    unittest.main()
