#!/usr/bin/env python3
"""Package Windows runtime assets only, with optional signed release artifacts."""
import argparse
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / 'apps/windows'
REQUIRED = (Path(__file__).with_name('windows-package-files.txt')).read_text(encoding='utf-8').splitlines()


def build(check=False, out_dir=None):
    if len(REQUIRED) != len(set(REQUIRED)) or 'manifest.json' not in REQUIRED:
        raise ValueError('Invalid Windows package allowlist')
    for name in REQUIRED:
        path = SRC / name
        if not path.is_file() or path.is_symlink():
            raise ValueError(f'Missing or unsafe Windows runtime asset: {name}')
    manifest = json.loads((SRC / 'manifest.json').read_text(encoding='utf-8'))
    if manifest['manifest_version'] != 3:
        raise ValueError('Expected Manifest V3')
    references = [manifest['background']['service_worker'], manifest['side_panel']['default_path'],
                  *manifest['icons'].values()]
    if 'options_ui' in manifest:
        references.append(manifest['options_ui']['page'])
    if any(name not in REQUIRED for name in references):
        raise ValueError('Windows manifest references an asset outside the package allowlist')
    if check:
        print('PASS: Windows extension manifest and packaging contract')
        return
    out = (Path(out_dir) if out_dir is not None else ROOT / 'dist') / f'arbora-windows-v{manifest["version"]}.zip'
    out.parent.mkdir(parents=True, exist_ok=True)
    with ZipFile(out, 'w', compression=ZIP_DEFLATED, compresslevel=9) as archive:
        for name in sorted(REQUIRED):
            info = ZipInfo(name, date_time=(2024, 1, 1, 0, 0, 0))
            info.compress_type = ZIP_DEFLATED
            info.external_attr = 0o100644 << 16
            archive.writestr(info, (SRC / name).read_bytes())
    with ZipFile(out) as archive:
        assert set(archive.namelist()) == set(REQUIRED)
        assert json.loads(archive.read('manifest.json')) == manifest
    print(f'Windows package: {out} ({out.stat().st_size:,} bytes)')
    return out


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true')
    parser.add_argument('--release', action='store_true')
    parser.add_argument('--key', type=Path)
    parser.add_argument('--tag')
    parser.add_argument('--source-tag')
    parser.add_argument('--source-repo', default='1nh0/arbora')
    parser.add_argument('--release-repo', default='1nh0/arbora')
    parser.add_argument('--out', type=Path)
    args = parser.parse_args(argv)
    if args.release:
        from release_artifacts import validate_release_arguments, release_artifacts
        validate_release_arguments(parser, args)
        try:
            release_artifacts(build(out_dir=args.out), 'windows', args)
        except Exception:
            parser.exit(1, 'Windows release packaging failed: check sources, options and signing key.\n')
    else:
        if any((args.key, args.tag, args.source_tag)):
            parser.error('--key, --tag and --source-tag require --release')
        build(args.check, args.out)


if __name__ == '__main__':
    main()
