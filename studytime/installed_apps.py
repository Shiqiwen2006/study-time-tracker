"""Local, bounded Windows application inventory and transient program icons.

Only installation metadata, shortcuts, PE headers, manifests and icon resources
are read. Candidate executables are never launched. No inventory or icon cache
is written to disk, and no document or browser-profile directory is searched.
"""
from __future__ import annotations

import base64
from concurrent.futures import ThreadPoolExecutor
import ctypes
from ctypes import wintypes as W
from functools import lru_cache
import io
import json
import os
from pathlib import Path
import re
import struct
import subprocess
import sys
import threading
import time

from .config import BROWSER_EXECUTABLES, app_id, is_browser_executable, package_family_from_path
from .discovery import classify, discover_apps


_WRAPPERS = {
    'rundll32.exe', 'wscript.exe', 'cscript.exe', 'cmd.exe', 'powershell.exe',
    'pwsh.exe', 'msiexec.exe', 'regsvr32.exe', 'explorer.exe', 'control.exe',
    'applicationframehost.exe', 'dllhost.exe', 'androwslauncher.exe',
    'squirrel.exe', 'ksolaunch.exe', 'javaw.exe', 'java.exe', 'python.exe',
    'pythonw.exe', 'node.exe', 'wish.exe',
}
_HELPER = re.compile(
    r'(?i)(?:^unins\d*$|uninstall|uninst|^setup(?:32|64)?$|^install(?:er)?$|'
    r'updater?|crash|reporter|telemetry|maintenance|repair|helper|'
    r'(?:^|[-_. ])service(?:$|[-_. ])|^.*service(?:32|64)?$|'
    r'^.*broker$|^.*daemon$|^.*notification.*$|^.*native[-_]?host$)'
)
_NON_APP_LABEL = re.compile(
    r'(?i)(?:uninstall|卸载|安装向导|安装程序|修复工具|更新日志|release notes|'
    r'error reporter|错误报告|crash reporter|帮助文档|用户手册)'
)
_SOURCE_PRIORITY = {'existing': 0, 'recommended': 1, 'msix': 2,
                    'start_menu': 3, 'app_paths': 4, 'uninstall': 5}
_cache_lock = threading.RLock()
_scan_cache: tuple[float, list[dict]] = (0.0, [])
_SCAN_CACHE_SECONDS = 30


def parse_icon_location(value: str) -> tuple[str, int]:
    """Parse registry/shortcut icon metadata without treating it as a command."""
    value = os.path.expandvars(str(value or '').strip())
    index = 0
    match = re.search(r',\s*(-?\d+)\s*$', value)
    if match:
        index, value = int(match.group(1)), value[:match.start()]
    return value.strip().strip('"'), index


def is_gui_executable(path: str) -> bool:
    """Check the actual PE header; no DLL, console, alias or missing file passes."""
    try:
        candidate = Path(path)
        if not candidate.is_absolute() or candidate.suffix.lower() != '.exe' or not candidate.is_file():
            return False
        with candidate.open('rb') as stream:
            dos = stream.read(64)
            if len(dos) != 64 or dos[:2] != b'MZ':
                return False
            offset = struct.unpack_from('<I', dos, 60)[0]
            if not 64 <= offset <= 16 * 1024 * 1024:
                return False
            stream.seek(offset)
            header = stream.read(96)
        return (len(header) >= 94 and header[:4] == b'PE\0\0'
                and struct.unpack_from('<H', header, 20)[0] >= 70
                and not struct.unpack_from('<H', header, 22)[0] & 0x2000
                and struct.unpack_from('<H', header, 24)[0] in (0x10B, 0x20B)
                and struct.unpack_from('<H', header, 92)[0] == 2)
    except (OSError, ValueError, struct.error):
        return False


def is_app_candidate(name: str, path: str) -> bool:
    stem = Path(path).stem
    exe = Path(path).name.lower()
    return (exe not in BROWSER_EXECUTABLES and exe not in _WRAPPERS
            and not _HELPER.search(stem) and not _NON_APP_LABEL.search(str(name))
            and is_gui_executable(path))


def _powershell_inventory() -> list[dict]:
    # All interpolated values are read by this fixed script, never used as code.
    script = r'''
    [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    $ErrorActionPreference = 'SilentlyContinue'
    $rows = [System.Collections.Generic.List[object]]::new()
    $menus = @([Environment]::GetFolderPath('StartMenu'), [Environment]::GetFolderPath('CommonStartMenu'))
    $shell = New-Object -ComObject WScript.Shell
    foreach ($menu in $menus) {
      Get-ChildItem -LiteralPath $menu -Filter *.lnk -File -Recurse | ForEach-Object {
        $link = $shell.CreateShortcut($_.FullName)
        $isMaintenance = $link.Arguments -match '(?i)(?:^|\s)[/-]{1,2}(?:uninstall|repair|update|install)(?:\s|=|$)'
        if ($link.TargetPath -like '*.exe' -and -not $isMaintenance) {
          $rows.Add(@{name=$_.BaseName;path=$link.TargetPath;source='start_menu';icon_location=$link.IconLocation})
        }
      }
    }
    $startNames = @{}
    Get-StartApps | ForEach-Object { $startNames[$_.AppID] = $_.Name }
    Get-AppxPackage | Where-Object { -not $_.IsFramework -and -not $_.IsResourcePackage } | ForEach-Object {
      $package = $_
      try { $manifest = Get-AppxPackageManifest -Package $package.PackageFullName -ErrorAction Stop } catch { return }
      foreach ($application in $manifest.Package.Applications.Application) {
        $visual = $application.SelectSingleNode('./*[local-name()="VisualElements"]')
        if ($visual -and $visual.GetAttribute('AppListEntry') -eq 'none') { continue }
        $executable = $application.GetAttribute('Executable')
        if (-not $executable -or $executable -notlike '*.exe' -or $executable.Contains('$')) { continue }
        $aumid = $package.PackageFamilyName + '!' + $application.GetAttribute('Id')
        $name = $startNames[$aumid]
        if (-not $name -and $visual) { $name = $visual.GetAttribute('DisplayName') }
        if (-not $name -or $name -like 'ms-resource:*') { $name = $package.Name }
        $logo = if ($visual) { $visual.GetAttribute('Square44x44Logo') } else { '' }
        $logoPath = if ($logo) { Join-Path $package.InstallLocation $logo } else { '' }
        $rows.Add(@{name=$name;path=(Join-Path $package.InstallLocation $executable);source='msix';package_family=$package.PackageFamilyName;logo=$logoPath})
      }
    }
    ConvertTo-Json -InputObject @($rows.ToArray()) -Compress -Depth 3
    '''
    try:
        result = subprocess.run(
            ['powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
            capture_output=True, encoding='utf-8-sig', errors='replace', timeout=60,
            creationflags=0x08000000,
        )
        rows = json.loads(result.stdout or '[]')
        return rows if isinstance(rows, list) else []
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return []


def _registry_inventory() -> list[dict]:
    import winreg
    rows = []

    def value(key, name, default=''):
        try:
            return winreg.QueryValueEx(key, name)[0]
        except OSError:
            return default

    for hive in (winreg.HKEY_CURRENT_USER, winreg.HKEY_LOCAL_MACHINE):
        for view in (winreg.KEY_WOW64_64KEY, winreg.KEY_WOW64_32KEY):
            for section in ('App Paths', 'Uninstall'):
                location = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\' + section
                try:
                    with winreg.OpenKey(hive, location, 0, winreg.KEY_READ | view) as root:
                        for index in range(winreg.QueryInfoKey(root)[0]):
                            try:
                                with winreg.OpenKey(root, winreg.EnumKey(root, index)) as key:
                                    if section == 'App Paths':
                                        executable, _ = parse_icon_location(value(key, ''))
                                        rows.append({'name': Path(executable).stem, 'path': executable, 'source': 'app_paths'})
                                        continue
                                    name = str(value(key, 'DisplayName'))
                                    if not name or value(key, 'SystemComponent', 0) == 1:
                                        continue
                                    icon, icon_index = parse_icon_location(value(key, 'DisplayIcon'))
                                    if Path(icon).suffix.lower() == '.exe':
                                        rows.append({'name': name, 'path': icon, 'source': 'uninstall', 'icon_location': f'"{icon}",{icon_index}'})
                                    install = os.path.expandvars(str(value(key, 'InstallLocation')).strip('" '))
                                    if install:
                                        rows.extend(_installation_candidates(name, install, icon, icon_index))
                            except (OSError, ValueError, TypeError):
                                continue
                except OSError:
                    continue
    return rows


def _installation_candidates(name: str, location: str, icon: str = '', icon_index: int = 0) -> list[dict]:
    """Probe only registered install root/bin, and require a product-name match."""
    if location.startswith(('\\\\', '//')):
        return []
    root = Path(location)
    if not root.is_absolute() or not root.is_dir() or root == Path(root.anchor):
        return []
    label = re.sub(r'[^\w]+', '', name.casefold())
    result = []
    for folder in (root, root / 'bin', root / 'app', root / 'Application'):
        try:
            for candidate in list(folder.glob('*.exe'))[:128]:
                stem = re.sub(r'[^\w]+', '', candidate.stem.casefold())
                meaningful = re.sub(r'(?:x64|x86|64|32)$', '', stem)
                if len(meaningful) >= 3 and (meaningful in label or label in meaningful):
                    result.append({'name': name, 'path': str(candidate), 'source': 'uninstall',
                                   'icon_location': f'"{icon}",{icon_index}' if icon else ''})
        except OSError:
            continue
    return result


def _file_description(path: str) -> str:
    if sys.platform != 'win32':
        return ''
    try:
        version = ctypes.WinDLL('version', use_last_error=True)
        version.GetFileVersionInfoSizeW.argtypes = [W.LPCWSTR, ctypes.POINTER(W.DWORD)]
        version.GetFileVersionInfoSizeW.restype = W.DWORD
        version.GetFileVersionInfoW.argtypes = [W.LPCWSTR, W.DWORD, W.DWORD, ctypes.c_void_p]
        version.VerQueryValueW.argtypes = [ctypes.c_void_p, W.LPCWSTR, ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(W.UINT)]
        size = version.GetFileVersionInfoSizeW(path, None)
        if not size or size > 4 * 1024 * 1024:
            return ''
        buffer = ctypes.create_string_buffer(size)
        if not version.GetFileVersionInfoW(path, 0, size, buffer):
            return ''
        pointer, length = ctypes.c_void_p(), W.UINT()
        languages = ['040904b0', '040904e4']
        if version.VerQueryValueW(buffer, r'\VarFileInfo\Translation', ctypes.byref(pointer), ctypes.byref(length)) and length.value >= 4:
            language, codepage = struct.unpack('<HH', ctypes.string_at(pointer, 4))
            languages.insert(0, f'{language:04x}{codepage:04x}')
        for language in languages:
            for field in ('FileDescription', 'ProductName'):
                key = f'\\StringFileInfo\\{language}\\{field}'
                if version.VerQueryValueW(buffer, key, ctypes.byref(pointer), ctypes.byref(length)) and length.value:
                    text = ctypes.wstring_at(pointer, min(length.value, 256)).rstrip('\0').strip()
                    if text:
                        return text
    except (OSError, ValueError, AttributeError):
        pass
    return ''


def _version_key(path: str) -> tuple:
    match = re.search(r'(?i)(?:[\\/]|_)(' + r'\d+(?:\.\d+){2,}' + r')(?:[\\/]|_)', path)
    return tuple(map(int, match.group(1).split('.'))) if match else ()


def _canonical_rows(candidates: list[dict]) -> list[dict]:
    rows = {}
    validation = {}
    for candidate in candidates:
        path = str(candidate.get('path', '')).strip('" ')
        name = str(candidate.get('name', '')).strip()
        if not path or path.startswith(('\\\\', '//')):
            continue  # Do not contact network shares during automatic discovery.
        path = os.path.abspath(os.path.expandvars(path))
        folded = os.path.normcase(path)
        if folded not in validation:
            validation[folded] = is_gui_executable(path)
        if (not validation[folded] or is_browser_executable(path)
                or Path(path).name.lower() in _WRAPPERS or _HELPER.search(Path(path).stem)
                or _NON_APP_LABEL.search(name)):
            continue
        match = classify(name, path)
        source = str(candidate.get('source', 'uninstall'))
        if match:
            display, category, suggested = match
        else:
            display = (_file_description(path) if source == 'app_paths' else '') or name or Path(path).stem
            category, suggested = '其他应用', False
        display = re.sub(r'[\x00-\x1f]', '', display).strip()[:100]
        if not display:
            continue
        family = candidate.get('package_family') or package_family_from_path(path)
        ident = app_id(path, family)
        row = {'id': ident, 'name': display, 'path': path, 'exe': Path(path).name.lower(),
               'category': category, 'suggested': bool(suggested), 'enabled': False,
               'added': False, 'sources': [source], 'icon': None,
               '_icon_location': candidate.get('icon_location', ''), '_logo': candidate.get('logo', ''),
               '_priority': _SOURCE_PRIORITY.get(source, 9)}
        if family:
            row['package_family'] = family
        previous = rows.get(ident)
        if previous:
            sources = sorted(set(previous['sources'] + [source]))
            newer = _version_key(path) > _version_key(previous['path'])
            same_version = _version_key(path) == _version_key(previous['path'])
            better = row['_priority'] < previous['_priority'] or (row['_priority'] == previous['_priority'] and len(display) < len(previous['name']))
            if newer or (same_version and better):
                row['sources'] = sources
                row['_icon_location'] = row['_icon_location'] or previous['_icon_location']
                row['_logo'] = row['_logo'] or previous['_logo']
                rows[ident] = row
            else:
                previous['sources'] = sources
                previous['_icon_location'] = previous['_icon_location'] or row['_icon_location']
                previous['_logo'] = previous['_logo'] or row['_logo']
        else:
            rows[ident] = row
    return list(rows.values())


def _icon_resource(row: dict) -> list[tuple[str, int]]:
    candidates = []
    resource, index = parse_icon_location(row.get('_icon_location', ''))
    if resource:
        candidates.append((resource, index))
    logo = Path(row.get('_logo', ''))
    if row.get('_logo') and logo.is_absolute() and not str(logo).startswith(('\\\\', '//')):
        if logo.is_file():
            candidates.append((str(logo), 0))
        else:
            # MSIX manifests name a logical asset; installed files may carry a
            # scale/target-size qualifier. Inspect only that asset's directory.
            try:
                matches = sorted(logo.parent.glob(logo.stem + '.*' + logo.suffix))[:24]
                matches.sort(key=lambda p: ('targetsize-48' not in p.name.lower(), 'scale-100' not in p.name.lower(), len(p.name)))
                candidates.extend((str(path), 0) for path in matches)
            except OSError:
                pass
    candidates.append((row['path'], 0))
    return candidates


def _render_hicon(hicon, size: int):
    """Render on black/white mattes to preserve both old mask and alpha icons."""
    from PIL import Image
    user32, gdi32 = ctypes.WinDLL('user32'), ctypes.WinDLL('gdi32')
    gdi32.CreateCompatibleDC.argtypes = [W.HDC]
    gdi32.CreateCompatibleDC.restype = W.HDC
    gdi32.CreateDIBSection.argtypes = [W.HDC, ctypes.c_void_p, W.UINT, ctypes.POINTER(ctypes.c_void_p), W.HANDLE, W.DWORD]
    gdi32.CreateDIBSection.restype = W.HBITMAP
    gdi32.SelectObject.argtypes = [W.HDC, W.HGDIOBJ]
    gdi32.SelectObject.restype = W.HGDIOBJ
    gdi32.DeleteObject.argtypes = [W.HGDIOBJ]
    gdi32.DeleteDC.argtypes = [W.HDC]
    user32.DrawIconEx.argtypes = [W.HDC, ctypes.c_int, ctypes.c_int, W.HICON, ctypes.c_int, ctypes.c_int, W.UINT, W.HBRUSH, W.UINT]
    header = struct.pack('<IiiHHIIiiII', 40, size, -size, 1, 32, 0, size * size * 4, 0, 0, 0, 0)
    info = ctypes.create_string_buffer(header + b'\0' * 4)
    bits = ctypes.c_void_p()
    dc = gdi32.CreateCompatibleDC(None)
    bitmap = gdi32.CreateDIBSection(dc, info, 0, ctypes.byref(bits), None, 0) if dc else None
    if not dc or not bitmap or not bits.value:
        if bitmap:
            gdi32.DeleteObject(bitmap)
        if dc:
            gdi32.DeleteDC(dc)
        return None
    previous = gdi32.SelectObject(dc, bitmap)
    try:
        frames = []
        for value in (0, 255):
            ctypes.memset(bits, value, size * size * 4)
            if not user32.DrawIconEx(dc, 0, 0, hicon, size, size, 0, None, 3):
                return None
            frames.append(ctypes.string_at(bits, size * size * 4))
        black, white = frames
        rgba = bytearray(size * size * 4)
        for offset in range(0, len(rgba), 4):
            alpha = 255 - max(white[offset + channel] - black[offset + channel] for channel in range(3))
            alpha = max(0, min(255, alpha))
            if alpha:
                rgba[offset:offset + 4] = bytes([min(255, round(black[offset + channel] * 255 / alpha)) for channel in (2, 1, 0)] + [alpha])
        return Image.frombytes('RGBA', (size, size), bytes(rgba))
    finally:
        gdi32.SelectObject(dc, previous)
        gdi32.DeleteObject(bitmap)
        gdi32.DeleteDC(dc)


@lru_cache(maxsize=384)
def _cached_icon(path: str, modified: int, index: int, size: int) -> str | None:
    del modified  # Included in cache identity to invalidate changed resources.
    from PIL import Image
    result = None
    try:
        if Path(path).suffix.lower() in ('.png', '.ico'):
            with Image.open(path) as source:
                if source.width > 4096 or source.height > 4096:
                    return None
                result = source.convert('RGBA')
                result.thumbnail((size, size), Image.Resampling.LANCZOS)
        elif sys.platform == 'win32':
            user32 = ctypes.WinDLL('user32')
            user32.PrivateExtractIconsW.argtypes = [W.LPCWSTR, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.POINTER(W.HICON), ctypes.POINTER(W.UINT), W.UINT, W.UINT]
            user32.PrivateExtractIconsW.restype = W.UINT
            user32.DestroyIcon.argtypes = [W.HICON]
            handle, resource = W.HICON(), W.UINT()
            count = user32.PrivateExtractIconsW(path, index, size, size, ctypes.byref(handle), ctypes.byref(resource), 1, 0)
            if count not in (0, 0xFFFFFFFF) and handle:
                try:
                    result = _render_hicon(handle, size)
                finally:
                    user32.DestroyIcon(handle)
        if result is None:
            return None
        stream = io.BytesIO()
        result.save(stream, format='PNG', optimize=True)
        return 'data:image/png;base64,' + base64.b64encode(stream.getvalue()).decode('ascii')
    except (OSError, ValueError, AttributeError, OverflowError):
        return None


def _row_icon(row: dict) -> str | None:
    for resource, index in _icon_resource(row):
        if resource.startswith(('\\\\', '//')):
            continue
        try:
            path = Path(resource)
            if not path.is_file() or path.suffix.lower() not in ('.exe', '.dll', '.ico', '.png'):
                continue
            icon = _cached_icon(str(path), path.stat().st_mtime_ns, index, 48)
            if icon:
                return icon
        except OSError:
            continue
    return None


def _scan() -> list[dict]:
    with ThreadPoolExecutor(max_workers=2) as executor:
        powershell = executor.submit(_powershell_inventory)
        registry = executor.submit(_registry_inventory)
        candidates = powershell.result() + registry.result()
    # Preserve the curated discovery rules (including WPS modules and PDF apps)
    # without starting another PowerShell scan in parallel.
    candidates.extend({**row, 'source': 'recommended'} for row in discover_apps())
    rows = _canonical_rows(candidates)
    for row in rows:
        row['icon'] = _row_icon(row)
    return rows


def list_installed_apps(existing: list[dict] | None = None) -> list[dict]:
    """Return selectable GUI apps with stable identity and transient 48px icons.

    Known app configuration is overlaid on the cached inventory, so enable/name
    changes are visible immediately. New candidates are never enabled or saved.
    ``sources`` identifies metadata sources; ``added`` marks configured apps.
    """
    if sys.platform != 'win32':
        return []
    global _scan_cache
    with _cache_lock:
        if _scan_cache[0] <= 0 or time.monotonic() - _scan_cache[0] >= _SCAN_CACHE_SECONDS:
            rows = _scan()
            _scan_cache = (time.monotonic(), rows)
        known = {app_id(str(row.get('path', '')), row.get('package_family')): row
                 for row in existing or [] if row.get('path')}
        result = []
        candidates = list(_scan_cache[1])
        available = {row['id'] for row in candidates}
        # A manually selected portable GUI application may have no installer or
        # Start Menu entry. Keep it selectable when its actual file still exists.
        extras = _canonical_rows([{**row, 'source': 'existing'} for ident, row in known.items()
                                  if ident not in available])
        for row in extras:
            row['icon'] = _row_icon(row)
        candidates.extend(extras)
        for cached in candidates:
            row = {key: value[:] if isinstance(value, list) else value
                   for key, value in cached.items() if not key.startswith('_')}
            if row['id'] in known:
                previous = known[row['id']]
                row.update(added=True, enabled=bool(previous.get('enabled', False)),
                           name=previous.get('name') or row['name'],
                           category=previous.get('category') or row['category'])
            result.append(row)
        return sorted(result, key=lambda row: (not row['suggested'], not row['added'], row['name'].casefold(), row['path'].casefold()))
