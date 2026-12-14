#!/usr/bin/env python3
"""Generate a Chromium update feed from a verified CRX. Never infer a tag."""
import argparse
from pathlib import Path
from urllib.parse import quote
import xml.etree.ElementTree as ET

from crx import DEFAULT_RELEASE_REPO, repository, verify_crx

NAMESPACE = 'http://www.google.com/update2/response'
ET.register_namespace('', NAMESPACE)


def crx_url(release_repo, tag, filename):
    if not tag or any(ord(c) < 32 for c in tag):
        raise ValueError('A nonempty release tag is required')
    return (f'https://github.com/{repository(release_repo)}/releases/download/'
            f'{quote(tag, safe="")}/{quote(filename, safe="")}')


def make_feed(crx_path, platform, tag, release_repo=DEFAULT_RELEASE_REPO):
    if platform not in ('android', 'windows'):
        raise ValueError('Unknown platform')
    crx_path = Path(crx_path)
    info = verify_crx(crx_path.read_bytes())
    expected = f'arbora-{platform}-{info["version"]}.crx'
    if crx_path.name != expected:
        raise ValueError('CRX filename must match platform and manifest version')
    root = ET.Element(f'{{{NAMESPACE}}}gupdate', {'protocol': '2.0'})
    app = ET.SubElement(root, f'{{{NAMESPACE}}}app', {'appid': info['extension_id']})
    ET.SubElement(app, f'{{{NAMESPACE}}}updatecheck', {
        'codebase': crx_url(release_repo, tag, crx_path.name),
        'version': info['version'], 'hash_sha256': info['sha256']})
    ET.indent(root, space='  ')
    return ET.tostring(root, encoding='UTF-8', xml_declaration=True) + b'\n'


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--crx', type=Path, required=True)
    parser.add_argument('--platform', choices=('android', 'windows'), required=True)
    parser.add_argument('--tag', required=True)
    parser.add_argument('--out', type=Path, required=True, help='Output directory')
    parser.add_argument('--release-repo', default=DEFAULT_RELEASE_REPO)
    args = parser.parse_args(argv)
    try:
        data = make_feed(args.crx, args.platform, args.tag, args.release_repo)
        args.out.mkdir(parents=True, exist_ok=True)
        out = args.out / f'{args.platform}-updates.xml'
        out.write_bytes(data)
        print(out)
    except Exception:
        parser.exit(1, 'Feed generation failed: check CRX, platform, tag and repository.\n')


if __name__ == '__main__':
    main()
