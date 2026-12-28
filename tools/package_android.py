#!/usr/bin/env python3
"""Package only the Arbora Android extension at archive root; no Windows application assets."""
from pathlib import Path
import json
import re
import argparse
from zipfile import ZipFile,ZipInfo,ZIP_DEFLATED
ROOT=Path(__file__).resolve().parents[1]
SRC=ROOT/'apps/android'
REQUIRED=['manifest.json','resources.js','background.js','dashboard.html','dashboard.css','dashboard.js','release-notices.js','arbora-session-core.global.js','manager-session-model.js','manager-session-runtime.js','manager-session-store.js','manager-session-service.js','manager-background.js','manager-ui.js','manager-tree-ui.js','sync-crypto.js','sync-files.js','tab-favicons.js','sync-document.js','sync-location.js','sync-store.js','sync-engine.js','sync-restore.js','open-parts.js','same-page.js','sync-worker.js','sync-ui.js','debug-log.js','tab-journal.js','arbora-ui.js','popup-size.js','theme.js','access.html','access.js','icons/icon16.png','icons/icon32.png','icons/icon48.png','icons/icon128.png',*[f'icons/trees/{name}.svg' for name in ('bookmark','briefcase','globe','home','star')]]
def build(check=False, out_dir=None):
    for file in REQUIRED:
        assert (SRC/file).is_file(),f'Missing Android source {file}'
    manifest=json.loads((SRC/'manifest.json').read_text(encoding='utf-8'))
    assert manifest['version']=='0.10.12' and manifest['manifest_version']==3
    assert set(manifest['permissions'])=={'system.cpu','system.memory','tabs','tabGroups','storage','favicon','alarms'}
    assert manifest['background']['service_worker']=='background.js'
    # Every worker import and page script must ship, or the packaged extension breaks at load.
    imported=set(re.findall(r"'([\w.-]+\.js)'",' '.join(re.findall(r'importScripts\(([^)]*)\)',(SRC/'background.js').read_text(encoding='utf-8')))))
    pages=set(re.findall(r'<script[^>]+src="([\w.-]+\.js)"',''.join((SRC/f).read_text(encoding='utf-8') for f in REQUIRED if f.endswith('.html'))))
    missing=sorted((imported|pages)-set(REQUIRED))
    assert not missing,f'Referenced but not packaged: {missing}'
    if check:
        print('PASS: Android extension manifest, dependencies, and packaging contract')
        return
    out=(Path(out_dir) if out_dir is not None else ROOT/'dist')/f'arbora-android-v{manifest["version"]}.zip'
    out.parent.mkdir(parents=True,exist_ok=True)
    with ZipFile(out,'w',compression=ZIP_DEFLATED,compresslevel=9) as z:
        # Only reviewed runtime assets belong in the deliverable. Local probes,
        # private exports and signing keys must never be swept into an archive.
        for name in sorted(REQUIRED):
            file=SRC/name
            info=ZipInfo(name,date_time=(2024,1,1,0,0,0));info.compress_type=ZIP_DEFLATED
            info.external_attr=0o100644<<16
            z.writestr(info,file.read_bytes())
    with ZipFile(out) as z:
        assert set(z.namelist())==set(REQUIRED)
        assert json.loads(z.read('manifest.json'))['version']=='0.10.12'
    print(f'Android package: {out} ({out.stat().st_size:,} bytes)')
    return out
if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--check',action='store_true')
    # Normal ZIP/check mode does not require cryptography.
    p.add_argument('--release',action='store_true')
    p.add_argument('--key',type=Path)
    p.add_argument('--tag')
    p.add_argument('--source-tag')
    p.add_argument('--source-repo',default='1nh0/arbora')
    p.add_argument('--release-repo',default='1nh0/arbora')
    p.add_argument('--out',type=Path)
    args=p.parse_args()
    if args.release:
        from release_artifacts import validate_release_arguments, release_artifacts
        validate_release_arguments(p,args)
        try:
            release_artifacts(build(out_dir=args.out),'android',args)
        except Exception:
            p.exit(1,'Android release packaging failed: check sources, options and signing key.\n')
    else:
        if any((args.key,args.tag,args.source_tag)):
            p.error('--key, --tag and --source-tag require --release')
        build(args.check,args.out)

