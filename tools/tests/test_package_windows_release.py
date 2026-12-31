"""The Windows CRX must contain exactly the normal Windows package files."""
import argparse
import contextlib
import hashlib
import io
import json
import posixpath
import re
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
import crx
import package_windows
import release_artifacts


class WindowsReleaseTests(unittest.TestCase):
    def test_windows_package_and_release_file_sets(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root/'source'
            for name in package_windows.REQUIRED:
                target = source/name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(package_windows.SRC/name, target)
            for name in ('fake-signing-key.pem','session.private.json','installation-probe.js','tests/probe.js'):
                target = source/name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text('SYNTHETIC EXCLUSION SENTINEL')
            key = root/'throwaway.pem'
            key_bytes = rsa.generate_private_key(public_exponent=65537, key_size=2048).private_bytes(
                serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())
            key.write_bytes(key_bytes)
            source_manifest = (source/'manifest.json').read_bytes()
            args = argparse.Namespace(key=key, out=root/'release', tag='v0.11.0', source_tag=None,
                                      source_repo='1nh0/arbora', release_repo='example/releases')
            output = io.StringIO()
            with patch.object(package_windows, 'SRC', source), contextlib.redirect_stdout(output):
                normal = package_windows.build(out_dir=root/'normal')
                staged = package_windows.build(out_dir=args.out)
                meta = release_artifacts.release_artifacts(staged, 'windows', args)
            self.assertEqual(normal.read_bytes(), staged.read_bytes())
            self.assertEqual(source_manifest, (source/'manifest.json').read_bytes())
            with zipfile.ZipFile(normal) as archive:
                files = {name:archive.read(name) for name in archive.namelist()}
            self.assertEqual(set(files), set(package_windows.REQUIRED))
            self.assertNotIn('update_url', json.loads(files['manifest.json']))
            data = (args.out/meta['crx_file']).read_bytes()
            info = crx.verify_crx(data)
            self.assertEqual(set(files), set(info['files']))
            for name in files:
                self.assertNotIn(b'SYNTHETIC EXCLUSION SENTINEL', files[name])
                if name != 'manifest.json':
                    self.assertEqual(files[name], info['files'][name])
            expected = json.loads(files['manifest.json'])
            expected['update_url'] = crx.feed_url('windows', 'example/releases')
            expected['optional_host_permissions'] = ['https://github.com/*', 'https://release-assets.githubusercontent.com/*']
            self.assertEqual(info['manifest'], expected)
            self.assertEqual(meta['crx_sha256'], hashlib.sha256(data).hexdigest())
            self.assertEqual(meta['source_tag'], args.tag)
            self.assertEqual(meta['platform'], 'windows')
            self.assertEqual(meta, json.loads((args.out/'release-info.json').read_text(encoding='utf-8')))
            self.assertIn('/v0.11.0/arbora-windows-0.11.0.crx', (args.out/'windows-updates.xml').read_text(encoding='utf-8'))
            for path in args.out.iterdir():
                self.assertNotIn(key_bytes, path.read_bytes())
                self.assertNotIn(b'-----BEGIN PRIVATE KEY-----', path.read_bytes())
            self.assertNotIn('gh ', output.getvalue())
            self.assertEqual([line[:2] for line in output.getvalue().splitlines() if line[:2] in ('1.', '2.', '3.', '4.')], ['1.', '2.', '3.', '4.'])

    def test_allowlist_matches_runtime_files(self):
        """A Windows issue that adds a runtime file must also add it to the list."""
        listed = set(package_windows.REQUIRED)
        # Every relative module import, script, stylesheet or image in a packaged file
        # must resolve to a packaged file.
        reference = re.compile(r'''(?:\bfrom\s*|\bimport\s*\(?\s*|\b(?:src|href)\s*=\s*)['"](\.{1,2}/[^'"?#]+)['"]''')
        for name in listed:
            if not name.endswith(('.js', '.html', '.css')):
                continue
            text = (package_windows.SRC/name).read_text(encoding='utf-8')
            for target in reference.findall(text):
                resolved = posixpath.normpath(posixpath.join(posixpath.dirname(name), target))
                with self.subTest(file=name, reference=target):
                    self.assertIn(resolved, listed)
        tracked = subprocess.run(['git', 'ls-files', '-z', '--', 'manifest.json', 'resources.js', 'src', 'icons'],
                                 cwd=package_windows.SRC, capture_output=True, check=True).stdout
        runtime = {path for path in tracked.decode('utf-8').split('\0')
                   if path and not path.endswith('.gitkeep')}
        self.assertEqual(listed, runtime)

    def test_cli(self):
        command = [sys.executable, str(Path(package_windows.__file__))]
        for options in (['--release'], ['--tag','unused'], ['--release','--check']):
            result = subprocess.run(command+options, capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            key = root/'throwaway.pem'
            key.write_bytes(rsa.generate_private_key(public_exponent=65537, key_size=2048).private_bytes(
                serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
            result = subprocess.run(command+['--release','--key',str(key),'--tag','0.8.1','--source-tag','windows-0.8.1','--out',str(root/'out')], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            meta = json.loads((root/'out/release-info.json').read_text(encoding='utf-8'))
            self.assertEqual(meta['source_tag'], 'windows-0.8.1')
            self.assertEqual(meta['tag'], '0.8.1')
            self.assertEqual(meta['source_repo'], '1nh0/arbora')
            self.assertEqual(meta['release_repo'], '1nh0/arbora')


if __name__ == '__main__':
    unittest.main()
