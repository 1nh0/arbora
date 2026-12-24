"""Packaging must exclude test instrumentation and private files even if colocated."""
from pathlib import Path
import contextlib,importlib.util,io,json,tempfile,unittest
from unittest.mock import patch
from zipfile import ZipFile
ROOT=Path(__file__).resolve().parents[3]
spec=importlib.util.spec_from_file_location('android_package',ROOT/'tools/package_android.py')
package=importlib.util.module_from_spec(spec);spec.loader.exec_module(package)
class PackageSafety(unittest.TestCase):
    def test_allowlist_excludes_probe_and_private_assets(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory);src=root/'source';src.mkdir()
            for name in package.REQUIRED:(src/name).parent.mkdir(parents=True,exist_ok=True);(src/name).write_bytes((package.SRC/name).read_bytes())
            for name in ['fake-signing-key.pem','session.private.json','installation-probe.js','passive-probe.html','unexpected.txt']:
                (src/name).write_text('SYNTHETIC EXCLUSION SENTINEL')
            with patch.object(package,'ROOT',root),patch.object(package,'SRC',src),contextlib.redirect_stdout(io.StringIO()):package.build()
            with ZipFile(root/'dist/arbora-android-v0.10.12.zip') as archive:
                self.assertEqual(set(archive.namelist()),set(package.REQUIRED))
                self.assertTrue(all(b'SYNTHETIC EXCLUSION SENTINEL' not in archive.read(n) for n in archive.namelist()))
                self.assertEqual(json.loads(archive.read('manifest.json'))['version'],'0.10.12')
if __name__=='__main__':unittest.main()
