"""Local release artifacts and the feed-last handoff. No network or publication."""
import hashlib
import json
from pathlib import Path
import shlex

from crx import DEFAULT_RELEASE_REPO, build_crx, feed_url, repository, verify_crx
from make_update_feed import crx_url, make_feed


REPO_ROOT = Path(__file__).resolve().parents[1]


def validate_release_arguments(parser, args):
    if args.release:
        if args.check or not args.key or not args.tag or not args.out:
            parser.error('--release requires --key, --tag and --out; cannot use --check')
        key = args.key.resolve()
        if key.is_relative_to(REPO_ROOT):
            # Checked before the key is read; *.pem in .gitignore is only a backstop.
            parser.error('The signing key must be outside the repository checkout')
        if key.is_relative_to(args.out.resolve()):
            parser.error('The signing key must be outside the output directory')
        try:
            repository(args.release_repo)
            repository(args.source_repo)
            if args.source_tag == '' or any(ord(c) < 32 for c in args.tag + (args.source_tag or '')):
                raise ValueError('Invalid tag')
        except ValueError:
            parser.error('Invalid repository or release tag')
    elif any((args.key, args.tag, args.source_tag)):
        parser.error('--key, --tag and --source-tag require --release')


def release_artifacts(zip_path, platform, args):
    """Sign the reviewed normal ZIP; write metadata and the feed in local output."""
    zip_path = Path(zip_path)
    out = Path(args.out)
    source_tag = args.tag if args.source_tag is None else args.source_tag
    data = build_crx(zip_path, args.key, platform=platform, release_repo=args.release_repo)
    info = verify_crx(data)
    filename = f'arbora-{platform}-{info["version"]}.crx'
    crx_path, feed_path = out / filename, out / f'{platform}-updates.xml'
    metadata_path = out / 'release-info.json'
    for path in (crx_path, feed_path, metadata_path):
        if path.resolve() == args.key.resolve():
            raise ValueError('Release output cannot overwrite a signing key')
    out.mkdir(parents=True, exist_ok=True)
    crx_path.write_bytes(data)
    feed_path.write_bytes(make_feed(crx_path, platform, args.tag, args.release_repo))
    metadata = {
        'platform': platform, 'version': info['version'], 'extension_id': info['extension_id'],
        'crx_file': filename, 'crx_sha256': info['sha256'], 'feed_file': feed_path.name,
        'tag': args.tag, 'source_tag': source_tag, 'source_repo': args.source_repo,
        'release_repo': args.release_repo, 'zip_file': zip_path.name,
        'zip_sha256': hashlib.sha256(zip_path.read_bytes()).hexdigest(),
        'feed_sha256': hashlib.sha256(feed_path.read_bytes()).hexdigest(),
    }
    metadata_path.write_text(json.dumps(metadata, indent=2) + '\n', encoding='utf-8')
    print(f'CRX SHA-256: {metadata["crx_sha256"]}')
    print(f'ZIP SHA-256: {metadata["zip_sha256"]}')
    print(f'Feed SHA-256: {metadata["feed_sha256"]}')
    print(f'Extension ID: {info["extension_id"]}')
    print(f'1. Release {filename} and {zip_path.name} in {args.source_repo} under {source_tag}.')
    print(f'2. A separate process uploads this same CRX, unchanged and never rebuilt, '
          f'to {args.release_repo} under {args.tag}.')
    public_url = crx_url(args.release_repo, args.tag, filename)
    print('3. Check the public CRX link and compare its SHA-256 with release-info.json:')
    print('   python tools/check_update_feed.py --release-repo '
          + shlex.quote(args.release_repo) + ' --crx-only ' + shlex.quote(public_url))
    print(f'4. Only after that hash matches, replace {feed_path.name} on update-feed in '
          f'{args.release_repo}. The feed goes LAST: browsers act when it changes.')
    print(f'Feed URL: {feed_url(platform, args.release_repo)}')
    return metadata
