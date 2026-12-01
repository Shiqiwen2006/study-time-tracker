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
import hashlib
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

from .config import BROWSERS, BROWSER_EXECUTABLES, app_id, is_browser_executable, package_family_from_path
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
_COMPONENT_LABEL = re.compile(
    r'(?i)(?:redistributable|\b(?:runtime|run[ -]time|SDK|targeting pack|host fx resolver)\b|'
    r'运行库|运行时|可再发行|开发工具包|\bWebView2\b|\bWindows.*(?:driver|驱动)\b|'
    r'\bMicrosoft Visual C\+\+\b)'
)
_BROWSER_LABEL = re.compile(
    r'(?i)(?:\b(?:Google Chrome|Microsoft Edge|Mozilla Firefox|Brave|Vivaldi|Opera|Chromium|'
    r'LibreWolf|Waterfox|Thorium|Floorp|Arc Browser|Zen Browser)\b|'
    r'360.*浏览器|QQ浏览器|搜狗.*浏览器|夸克|联想浏览器)'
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
    $seenFamilies = @{}
    Get-AppxPackage | Where-Object { -not $_.IsFramework -and -not $_.IsResourcePackage } | ForEach-Object {
      $package = $_
      $family = $package.PackageFamilyName
      $seenFamilies[$family] = $true
      $startIds = @($startNames.Keys | Where-Object { $_.StartsWith($family + '!', [StringComparison]::OrdinalIgnoreCase) } | Sort-Object)
      $manifest = $null
      try { $manifest = Get-AppxPackageManifest -Package $package.PackageFullName -ErrorAction Stop } catch { }
      # Keep every registered non-framework, non-resource package. Lack of a
      # Start entry does not prove that a package is absent from Settings.
      $systemComponent = [bool]$package.NonRemovable -and $startIds.Count -eq 0
      $productName = if ($manifest) { [string]$manifest.Package.Properties.DisplayName } else { '' }
      if (-not $productName -or $productName -like 'ms-resource:*') {
        $productName = if ($startIds.Count -gt 0) { $startNames[$startIds[0]] } else { $package.Name }
      }
      $productLogo = if ($manifest) { [string]$manifest.Package.Properties.Logo } else { '' }
      $productLogoPath = if ($productLogo -and $package.InstallLocation) { Join-Path $package.InstallLocation $productLogo } else { '' }
      $publisher = if ($manifest) { [string]$manifest.Package.Properties.PublisherDisplayName } else { '' }
      if (-not $publisher -or $publisher -like 'ms-resource:*') { $publisher = [string]$package.Publisher }
      $rows.Add(@{record_type='package';product_key=$family;name=$productName;path='';source='msix';package_family=$family;logo=$productLogoPath;version=[string]$package.Version;publisher=$publisher;system_component=$systemComponent;aliases=@($startIds | ForEach-Object { $startNames[$_] })})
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
        $rows.Add(@{name=$name;path=(Join-Path $package.InstallLocation $executable);source='msix';package_family=$family;logo=$logoPath;product_key=$family})
      }
    }
    # Preserve visible packaged Start entries even when package metadata cannot
    # be read. An AUMID is metadata, never an executable or a command to run.
    foreach ($aumid in $startNames.Keys) {
      if ($aumid -notmatch '^([^!]+)!(.+)$') { continue }
      $family = $Matches[1]
      if ($seenFamilies.ContainsKey($family)) { continue }
      $rows.Add(@{record_type='package';product_key=$family;name=$startNames[$aumid];path='';source='start_menu';package_family=$family;aliases=@($startNames[$aumid])})
    }
    ConvertTo-Json -InputObject @($rows.ToArray()) -Compress -Depth 4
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

    registrations = set()
    for hive, hive_name in ((winreg.HKEY_CURRENT_USER, 'HKCU'), (winreg.HKEY_LOCAL_MACHINE, 'HKLM')):
        for view in (winreg.KEY_WOW64_64KEY, winreg.KEY_WOW64_32KEY):
            for section in ('App Paths', 'Uninstall'):
                location = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\' + section
                try:
                    with winreg.OpenKey(hive, location, 0, winreg.KEY_READ | view) as root:
                        for index in range(winreg.QueryInfoKey(root)[0]):
                            try:
                                subkey = winreg.EnumKey(root, index)
                                with winreg.OpenKey(root, subkey) as key:
                                    if section == 'App Paths':
                                        executable, _ = parse_icon_location(value(key, ''))
                                        rows.append({'name': Path(executable).stem, 'path': executable, 'source': 'app_paths'})
                                        continue
                                    metadata = {field: value(key, field) for field in (
                                        'DisplayName', 'DisplayVersion', 'Publisher', 'DisplayIcon',
                                        'InstallLocation', 'SystemComponent', 'ParentKeyName',
                                        'ParentDisplayName', 'ReleaseType')}
                                    if not _visible_uninstall_product(metadata):
                                        continue
                                    name = str(metadata['DisplayName']).strip()
                                    # HKCU registrations can be mirrored into both registry views.
                                    # Different subkeys, versions or install roots remain distinct.
                                    fingerprint = (hive_name, subkey.casefold(), tuple(str(metadata[field]) for field in metadata))
                                    if fingerprint in registrations:
                                        continue
                                    registrations.add(fingerprint)
                                    product_key = f'{hive_name}\\{subkey}|{view}'
                                    icon, icon_index = parse_icon_location(metadata['DisplayIcon'])
                                    icon_location = f'"{icon}",{icon_index}' if icon else ''
                                    install = os.path.expandvars(str(metadata['InstallLocation']).strip('" '))
                                    rows.append({'record_type': 'product', 'product_key': product_key,
                                                 'name': name, 'path': '', 'source': 'uninstall',
                                                 'version': str(metadata['DisplayVersion']),
                                                 'publisher': str(metadata['Publisher']),
                                                 'icon_location': icon_location, 'install_location': install})
                                    if Path(icon).suffix.lower() == '.exe':
                                        rows.append({'name': name, 'path': icon, 'source': 'uninstall',
                                                     'icon_location': icon_location, 'product_key': product_key,
                                                     'icon_only': True})
                                    if install:
                                        rows.extend({**candidate, 'product_key': product_key}
                                                    for candidate in _installation_candidates(name, install, icon, icon_index))
                            except (OSError, ValueError, TypeError):
                                continue
                except OSError:
                    continue
    return rows


def _visible_uninstall_product(metadata: dict) -> bool:
    """Apply ARP visibility rules; retain runtimes and products without an EXE."""
    component = str(metadata.get('SystemComponent', '')).strip()
    release = str(metadata.get('ReleaseType', '')).strip().casefold()
    return bool(str(metadata.get('DisplayName', '')).strip()
                and component != '1'
                and not metadata.get('ParentKeyName')
                and not metadata.get('ParentDisplayName')
                and release not in {'update', 'hotfix', 'security update', 'update rollup', 'service pack'})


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


def _clean_label(value) -> str:
    return re.sub(r'[\x00-\x1f]', '', str(value or '')).strip()[:200]


def _aliases(*values) -> list[str]:
    result = {}
    for value in values:
        for item in value if isinstance(value, (list, tuple)) else [value]:
            label = _clean_label(item)
            if label:
                result.setdefault(label.casefold(), label)
    return list(result.values())


def _name_key(value: str) -> str:
    value = re.sub(r'\b\d+(?:\.\d+)+(?:[a-z0-9.-]*)\b|\((?:x64|x86|64-bit|32-bit)\)', '', value.casefold())
    return re.sub(r'[^\w]+', '', value)


def _plausible_icon_target(name: str, path: str) -> bool:
    """An icon resource alone is not evidence that an unrelated EXE is the app."""
    label, stem = _name_key(name), _name_key(Path(path).stem)
    stem = re.sub(r'(?:x64|x86|64|32)$', '', stem)
    if len(stem) >= 3 and (stem in label or label in stem):
        return True
    description = _name_key(_file_description(path))
    return bool(len(label) >= 3 and description and (label in description or description in label))


def _browser_family(exe: str, name: str = '') -> str:
    if exe in BROWSERS:
        return BROWSERS[exe]
    if not _HELPER.search(name):
        if re.match(r'(?i)^Google Chrome(?:$|[ (])', name):
            return 'chrome'
        if re.match(r'(?i)^Microsoft Edge(?:$|[ (])', name):
            return 'edge'
    return 'unsupported'


def _browser_reason(family: str) -> str:
    if family == 'unsupported':
        return '该浏览器暂不支持统计；Chrome / Edge 可通过扩展按网站或本地文档规则统计。'
    return '浏览器通过扩展按网站或本地文档规则统计，不能按整个应用添加。'


def _metadata_row(candidate: dict) -> dict:
    package = candidate.get('record_type') == 'package'
    key = str(candidate.get('product_key') or candidate.get('package_family') or
              '|'.join(str(candidate.get(field, '')) for field in ('name', 'publisher', 'install_location', 'icon_location')))
    ident = ('package:' if package else 'product:') + hashlib.sha256(key.casefold().encode('utf-8')).hexdigest()[:24]
    name = _clean_label(candidate.get('name'))
    icon_path, _ = parse_icon_location(candidate.get('icon_location', ''))
    system_component = bool(candidate.get('system_component'))
    component = system_component or bool(_COMPONENT_LABEL.search(name))
    browser = not component and (is_browser_executable(icon_path) or bool(_BROWSER_LABEL.search(name)))
    browser_family = _browser_family(Path(icon_path).name.lower(), name) if browser else ''
    if system_component:
        reason = '系统组件 · 无独立应用入口，不能作为整个应用添加或手动关联。'
    elif component:
        reason = '这是运行库、开发组件或驱动等安装产品，没有可独立统计的前台应用窗口。'
    elif browser:
        reason = _browser_reason(browser_family)
    elif package:
        reason = '此应用使用打包入口或主程序暂不可读取，不能直接添加；可以手动选择可访问的主程序。'
    else:
        reason = '未找到可独立统计的前台主程序，可以手动选择该软件的主程序。'
    row = {'id': ident, 'name': name, 'path': '', 'exe': '', 'category': '系统组件' if system_component else '已安装产品',
           'suggested': False, 'enabled': False, 'added': False,
           'trackable': False, 'selectable': False, 'manual_select': not (component or browser),
           'is_browser': bool(browser), 'browser_family': browser_family,
           'browser_supported': browser_family in ('chrome', 'edge'), 'blocked_reason': reason,
           'sources': [str(candidate.get('source', 'msix' if package else 'uninstall'))],
           'aliases': _aliases(name, candidate.get('aliases', [])),
           'version': _clean_label(candidate.get('version')), 'publisher': _clean_label(candidate.get('publisher')),
           'icon': None, '_icon_location': candidate.get('icon_location', ''),
           '_logo': candidate.get('logo', ''), '_product_key': key, '_component': component}
    if candidate.get('package_family'):
        row['package_family'] = candidate['package_family']
    return row


def _merge_product(row: dict, product: dict) -> None:
    row['sources'] = sorted(set(row['sources'] + product['sources']))
    row['aliases'] = _aliases(row['aliases'], product['aliases'])
    row['_icon_location'] = row['_icon_location'] or product['_icon_location']
    row['_logo'] = row['_logo'] or product['_logo']
    row['version'] = product.get('version') or row.get('version', '')
    row['publisher'] = product.get('publisher') or row.get('publisher', '')


def _canonical_rows(candidates: list[dict]) -> list[dict]:
    rows = {}
    validation = {}
    products = {}
    trusted_paths = {os.path.normcase(os.path.abspath(os.path.expandvars(str(candidate.get('path', '')).strip('" '))))
                     for candidate in candidates if candidate.get('path')
                     and candidate.get('source') in {'existing', 'recommended', 'start_menu', 'app_paths', 'msix'}}
    for candidate in candidates:
        if candidate.get('record_type') in ('product', 'package'):
            product = _metadata_row(candidate)
            if not product['name']:
                continue
            if product['id'] in products:
                previous, _ = products[product['id']]
                newer = _version_key('_' + product['version'] + '_') > _version_key('_' + previous['version'] + '_')
                if newer:
                    product['aliases'] = _aliases(previous['aliases'], product['aliases'])
                    products[product['id']] = product, candidate
                else:
                    previous['aliases'] = _aliases(previous['aliases'], product['aliases'])
            else:
                products[product['id']] = product, candidate
            continue
        path = str(candidate.get('path', '')).strip('" ')
        name = str(candidate.get('name', '')).strip()
        if not path or path.startswith(('\\\\', '//')):
            continue  # Do not contact network shares during automatic discovery.
        path = os.path.abspath(os.path.expandvars(path))
        folded = os.path.normcase(path)
        if folded not in validation:
            validation[folded] = is_gui_executable(path)
        if (not validation[folded]
                or Path(path).name.lower() in _WRAPPERS or _HELPER.search(Path(path).stem)
                or _NON_APP_LABEL.search(name)
                or (candidate.get('source') == 'uninstall' and _COMPONENT_LABEL.search(name))):
            continue
        if (candidate.get('icon_only') and folded not in trusted_paths
                and not is_browser_executable(path) and not _plausible_icon_target(name, path)):
            continue
        browser = is_browser_executable(path)
        browser_family = _browser_family(Path(path).name.lower(), name) if browser else ''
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
               'trackable': not browser, 'selectable': not browser, 'manual_select': False,
               'is_browser': browser, 'browser_family': browser_family,
               'browser_supported': browser_family in ('chrome', 'edge'),
               'blocked_reason': _browser_reason(browser_family) if browser else '',
               'aliases': _aliases(display, name, candidate.get('aliases', [])),
               '_product_keys': [candidate['product_key']] if candidate.get('product_key') else [],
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
                row['aliases'] = _aliases(previous['aliases'], row['aliases'])
                row['_product_keys'] = sorted(set(previous['_product_keys'] + row['_product_keys']))
                row['_icon_location'] = row['_icon_location'] or previous['_icon_location']
                row['_logo'] = row['_logo'] or previous['_logo']
                rows[ident] = row
            else:
                previous['sources'] = sources
                previous['aliases'] = _aliases(previous['aliases'], row['aliases'])
                previous['_product_keys'] = sorted(set(previous['_product_keys'] + row['_product_keys']))
                previous['_icon_location'] = previous['_icon_location'] or row['_icon_location']
                previous['_logo'] = previous['_logo'] or row['_logo']
        else:
            rows[ident] = row
    # Product metadata is retained even without an executable. A single verified
    # app can absorb one ARP product; separate registrations are never silently
    # collapsed just because they share a display name or executable resource.
    claimed = set()
    for product, candidate in products.values():
        if product['_component']:
            rows[product['id']] = product
            continue
        package = candidate.get('record_type') == 'package'
        matching = [row for row in rows.values() if '_product_keys' in row and (
            product['_product_key'] in row['_product_keys'] or
            (package and row.get('package_family') == product.get('package_family')))]
        if not matching and not package:
            label = _name_key(product['name'])
            matching = [row for row in rows.values() if '_product_keys' in row and label
                        and label in {_name_key(alias) for alias in row['aliases']}]
            install = str(candidate.get('install_location') or '').strip('" ')
            if install:
                root = os.path.normcase(os.path.abspath(os.path.expandvars(install))).rstrip('\\/') + os.sep
                matching = [row for row in matching if os.path.normcase(row['path']).startswith(root)]
        if package and matching:
            for row in matching:
                _merge_product(row, product)
        elif len(matching) == 1 and matching[0]['id'] not in claimed:
            _merge_product(matching[0], product)
            claimed.add(matching[0]['id'])
        else:
            if matching:
                product['blocked_reason'] = '该安装产品包含多个或共享程序入口，请选择对应的具体应用条目。'
                product['manual_select'] = False
            rows[product['id']] = product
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
    if row.get('path'):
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
    """Return installed products and GUI apps with transient 48px icons.

    Known app configuration is overlaid on the cached inventory, so enable/name
    changes are visible immediately. New candidates are never enabled or saved.
    ``trackable``/``selectable`` guard direct addition; blocked products remain
    visible with Chinese explanations. ``aliases`` preserves Settings names.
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
        linked = {}
        for ident, previous in known.items():
            inventory_id = previous.get('inventory_id')
            if inventory_id and not is_browser_executable(str(previous['path'])):
                linked.setdefault(inventory_id, []).append((ident, previous))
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
            if row.get('trackable') and row['id'] in known:
                previous = known[row['id']]
                row.update(added=True, enabled=bool(previous.get('enabled', False)),
                           name=previous.get('name') or row['name'],
                           category=previous.get('category') or row['category'])
                if previous.get('inventory_id'):
                    row['inventory_id'] = previous['inventory_id']
            elif (not row.get('trackable') and row.get('manual_select')
                  and not row.get('is_browser') and row['id'] in linked):
                associations = linked[row['id']]
                row.update(added=True, enabled=any(bool(previous.get('enabled')) for _, previous in associations),
                           linked_app_id=associations[0][0], linked_app_ids=[ident for ident, _ in associations],
                           blocked_reason='已关联手动选择的主程序，统计状态以已添加应用为准。')
            result.append(row)
        return sorted(result, key=lambda row: (not row['suggested'], not row['added'], row['name'].casefold(), row['path'].casefold()))
