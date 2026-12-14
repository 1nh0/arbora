"""Android release packaging uses the existing reviewed ZIP allowlist."""
import contextlib
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import zipfile
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
import crx
import package_android
import release_artifacts
import argparse


class AndroidReleaseTests(unittest.TestCase):
    def test_android_release_and_normal_zip(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            key = root / 'throwaway.pem'
            key_bytes = rsa.generate_private_key(public_exponent=65537, key_size=2048).private_bytes(
                serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())
            key.write_bytes(key_bytes)
            source_manifest = (package_android.SRC / 'manifest.json').read_bytes()
            output = io.StringIO()
            args = argparse.Namespace(out=root/'release', key=key, tag='0.8.5', source_tag='android-test-0.8.5',
                                      source_repo='1nh0/arbora', release_repo='example/releases')
            with contextlib.redirect_stdout(output):
                normal = package_android.build(out_dir=root/'normal')
                staged = package_android.build(out_dir=args.out)
                meta = release_artifacts.release_artifacts(staged, 'android', args)
            self.assertEqual(normal.read_bytes(), staged.read_bytes())
            self.assertEqual(source_manifest, (package_android.SRC / 'manifest.json').read_bytes())
            with zipfile.ZipFile(normal) as archive:
                self.assertNotIn('update_url', json.loads(archive.read('manifest.json')))
                files = {name: archive.read(name) for name in archive.namelist()}
            data = (args.out / meta['crx_file']).read_bytes()
            info = crx.verify_crx(data)
            self.assertEqual(set(files), set(info['files']))
            self.assertEqual(info['manifest']['update_url'], crx.feed_url('android', 'example/releases'))
            for name in files.keys() - {'manifest.json'}:
                self.assertEqual(files[name], info['files'][name])
            self.assertEqual(meta['crx_sha256'], hashlib.sha256(data).hexdigest())
            self.assertEqual(meta['source_tag'], 'android-test-0.8.5')
            self.assertEqual(meta['tag'], '0.8.5')
            self.assertEqual(meta, json.loads((args.out/'release-info.json').read_text(encoding='utf-8')))
            for path in args.out.iterdir():
                self.assertNotIn(key_bytes, path.read_bytes())
                self.assertNotIn(b'-----BEGIN PRIVATE KEY-----', path.read_bytes())
            self.assertNotIn('gh ', output.getvalue())
            self.assertNotIn(key_bytes.decode(), output.getvalue())
            self.assertEqual([line[:2] for line in output.getvalue().splitlines() if line[:2] in ('1.', '2.', '3.', '4.')], ['1.', '2.', '3.', '4.'])
            args.out = root/'default-source-tag'
            args.source_tag = None
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(release_artifacts.release_artifacts(normal, 'android', args)['source_tag'], args.tag)

    def test_cli_validation_and_success(self):
        command = [sys.executable, str(Path(package_android.__file__))]
        for options in (['--release'], ['--key', 'unused.pem'], ['--release', '--check']):
            result = subprocess.run(command + options, capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
        with tempfile.TemporaryDirectory() as temp:
            key = Path(temp)/'throwaway.pem'
            key.write_bytes(rsa.generate_private_key(public_exponent=65537, key_size=2048).private_bytes(
                serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
            # Key locations are refused before the key is read or anything is written.
            in_repo = package_android.ROOT/'tools'/'not-a-real-key.pem'
            for bad_key, out, message in ((in_repo, Path(temp)/'refused', 'outside the repository'),
                                          (Path(temp)/'out2'/'k.pem', Path(temp)/'out2', 'outside the output')):
                result = subprocess.run(command + ['--release','--key',str(bad_key),'--tag','0.8.5','--out',str(out)], capture_output=True, text=True)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn(message, result.stderr)
                self.assertFalse(out.exists())
            self.assertFalse(in_repo.exists())
            result = subprocess.run(command + ['--release','--key',str(key),'--tag','v0.8.5','--out',str(Path(temp)/'out')], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            meta = json.loads((Path(temp)/'out/release-info.json').read_text(encoding='utf-8'))
            self.assertEqual(meta['tag'], 'v0.8.5')
            self.assertEqual(meta['source_repo'], '1nh0/arbora')
            self.assertEqual(meta['release_repo'], '1nh0/arbora')


if __name__ == '__main__':
    unittest.main()
