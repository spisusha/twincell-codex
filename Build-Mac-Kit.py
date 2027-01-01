"""Make a source-only Mac kit. No user data, profiles or compiled Windows files."""
from pathlib import Path
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED
import hashlib

root=Path(__file__).resolve().parent
files=['Install.command','MAC-START.txt','package.json']
files+=[f'src/{name}' for name in (
    'main.cjs','engine.cjs','preload.cjs','rpc.cjs','router.cjs',
    'oauth.cjs','usage.cjs','warmup.cjs','codex-config.cjs',
    'quota.cjs','renderer.js','index.html','style.css','optics.js','icon.png','tray-icon.png',
    'vendor/refractionMap.js','vendor/refractionMap.ts','vendor/LICENSE-OneMoreThink.txt')]
out=root/'TwinCell-Codex-Mac.zip'
with ZipFile(out,'w') as archive:
    for name in files:
        source=root/name
        assert source.resolve().is_relative_to(root) and not source.is_symlink()
        data=source.read_bytes()
        if name.endswith('.command'):
            data=data.replace(b'\r\n',b'\n')
            assert data.startswith(b'#!/bin/bash\n')
        info=ZipInfo('TwinCell Codex/'+name)
        info.create_system=3
        info.external_attr=(0o100755 if name.endswith('.command') else 0o100644)<<16
        archive.writestr(info,data,compress_type=ZIP_DEFLATED)
with ZipFile(out) as archive:
    assert archive.testzip() is None
    assert len(archive.infolist())==len(files)
    assert archive.getinfo('TwinCell Codex/Install.command').external_attr>>16==0o100755
    for name in archive.namelist():
        data=archive.read(name)
        assert not any(word in data for word in (b'@gmail.com',b'C:\\Users\\',b'BEGIN PRIVATE KEY'))
print(out,len(files),'files',hashlib.sha256(out.read_bytes()).hexdigest())
