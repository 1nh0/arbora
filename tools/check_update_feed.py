#!/usr/bin/env python3
"""Check a published CRX or feed; injectable downloads keep tests offline."""
import argparse
import json
import urllib.request
from urllib.parse import urlsplit
import xml.etree.ElementTree as ET

from crx import DEFAULT_RELEASE_REPO, repository, verify_crx, version_tuple
from make_update_feed import NAMESPACE


def _download(url):
    with urllib.request.urlopen(url, timeout=30) as response:
        return response.read()


def _release_url(url, release_repo):
    parsed = urlsplit(url)
    prefix = f'/{repository(release_repo)}/releases/download/'
    if (parsed.scheme != 'https' or parsed.netloc != 'github.com'
            or not parsed.path.startswith(prefix) or parsed.query or parsed.fragment):
        raise ValueError('Expected a GitHub release asset in the release repository')


def check_crx(url, *, release_repo=DEFAULT_RELEASE_REPO, download=_download):
    _release_url(url, release_repo)
    info = verify_crx(download(url))
    return {key: info[key] for key in ('sha256', 'extension_id', 'version')}


def check_feed(url, *, installed=None, release_repo=DEFAULT_RELEASE_REPO, download=_download):
    _release_url(url, release_repo)
    root = ET.fromstring(download(url))
    ns = '{' + NAMESPACE + '}'
    if root.tag != ns + 'gupdate' or root.attrib != {'protocol': '2.0'}:
        raise ValueError('Invalid update manifest root')
    if len(root) != 1 or root[0].tag != ns + 'app' or set(root[0].attrib) != {'appid'}:
        raise ValueError('Expected one app')
    app = root[0]
    if len(app) != 1 or app[0].tag != ns + 'updatecheck':
        raise ValueError('Expected one updatecheck')
    update = app[0].attrib
    if len(app[0]) or set(update) != {'codebase', 'version', 'hash_sha256'}:
        raise ValueError('Missing or unexpected updatecheck attributes')
    _release_url(update['codebase'], release_repo)
    info = verify_crx(download(update['codebase']))
    if app.get('appid') != info['extension_id']:
        raise ValueError('Feed appid does not match CRX')
    if update['version'] != info['version']:
        raise ValueError('Feed version does not match CRX')
    if update['hash_sha256'] != info['sha256']:
        raise ValueError('Feed SHA-256 does not match CRX')
    if info['manifest'].get('update_url') != url:
        raise ValueError('CRX update_url does not match feed URL')
    if installed is not None and version_tuple(info['version']) <= version_tuple(installed):
        raise ValueError('Published CRX is not newer than installed version')
    return {key: info[key] for key in ('sha256', 'extension_id', 'version')}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('feed_url', nargs='?')
    parser.add_argument('--crx-only', metavar='URL')
    parser.add_argument('--installed', metavar='VERSION')
    parser.add_argument('--release-repo', default=DEFAULT_RELEASE_REPO)
    args = parser.parse_args(argv)
    if bool(args.feed_url) == bool(args.crx_only) or (args.crx_only and args.installed):
        parser.error('Use either a feed URL [--installed VERSION] or --crx-only URL')
    try:
        if args.crx_only:
            result = check_crx(args.crx_only, release_repo=args.release_repo)
        else:
            result = check_feed(args.feed_url, installed=args.installed, release_repo=args.release_repo)
        print(json.dumps(result, sort_keys=True))
    except Exception:
        parser.exit(1, 'Update check failed: check URL, feed identity, version, hash and CRX signature.\n')


if __name__ == '__main__':
    main()
