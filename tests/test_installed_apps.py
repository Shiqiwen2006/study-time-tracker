"""Application picker safety/identity tests using synthetic executables only."""
import base64
import io
import json
from pathlib import Path
import struct

import pytest
from PIL import Image

from studytime import installed_apps as inventory
from studytime.config import BROWSERS, BROWSER_EXECUTABLES, Config, app_id


def executable(path, subsystem=2, dll=False):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    blob = bytearray(512)
    blob[:2] = b'MZ'
    struct.pack_into('<I', blob, 60, 128)
    blob[128:132] = b'PE\0\0'
    struct.pack_into('<H', blob, 148, 240)
    struct.pack_into('<H', blob, 150, 0x2000 if dll else 0)
    struct.pack_into('<H', blob, 152, 0x20B)
    struct.pack_into('<H', blob, 220, subsystem)
    path.write_bytes(blob)
    return str(path)


def test_gui_verification_reads_pe_header_and_rejects_console_dll_and_missing(tmp_path):
    assert inventory.is_gui_executable(executable(tmp_path / 'Editor.exe'))
    assert not inventory.is_gui_executable(executable(tmp_path / 'Tool.exe', subsystem=3))
    assert not inventory.is_gui_executable(executable(tmp_path / 'Disguised.exe', dll=True))
    assert not inventory.is_gui_executable(str(tmp_path / 'missing.exe'))
    invalid = tmp_path / 'text.exe'
    invalid.write_text('not an executable', encoding='utf-8')
    assert not inventory.is_gui_executable(str(invalid))


@pytest.mark.parametrize('filename', ['unins000.exe', 'uninstall.exe', 'setup.exe', 'Update.exe',
                                    'CrashReporter.exe', 'app-helper.exe', 'backgroundService.exe',
                                    'wscript.exe', 'rundll32.exe', 'AndrowsLauncher.exe'])
def test_helpers_and_command_wrappers_are_not_selectable_even_if_gui(tmp_path, filename):
    path = executable(tmp_path / filename)
    assert not inventory.is_app_candidate('Example application', path)


@pytest.mark.parametrize('filename', ['chrome.exe', 'msedge.exe', 'brave.exe', 'vivaldi.exe',
                                    '360chrome.exe', 'QQBrowser.exe', 'Opera.exe', 'Arc.exe',
                                    'librewolf.exe', 'msedgewebview2.exe'])
def test_browser_variants_are_never_whole_application_candidates(tmp_path, filename):
    path = executable(tmp_path / filename)
    assert inventory.is_browser_executable(path)
    assert not inventory.is_app_candidate('Web browser', path)


def test_icon_metadata_parser_handles_quoted_commas_and_resource_index(tmp_path):
    path = str(tmp_path / 'Company, Inc' / 'Application.exe')
    assert inventory.parse_icon_location(f'"{path}",-123') == (path, -123)
    assert inventory.parse_icon_location(f'"{path}"') == (path, 0)


def test_same_executable_from_multiple_sources_is_one_candidate(tmp_path, monkeypatch):
    path = executable(tmp_path / 'Editor.exe')
    monkeypatch.setattr(inventory, '_file_description', lambda path: 'Metadata Editor')
    rows = inventory._canonical_rows([
        {'name': 'Editor.exe', 'path': path, 'source': 'app_paths'},
        {'name': 'My Editor', 'path': path, 'source': 'start_menu'},
        {'name': 'My Editor 3.0', 'path': path, 'source': 'uninstall'},
    ])
    assert len(rows) == 1
    assert rows[0]['name'] == 'My Editor'
    assert rows[0]['sources'] == ['app_paths', 'start_menu', 'uninstall']
    assert rows[0]['enabled'] is False
    assert rows[0]['added'] is False


def test_recommended_name_is_recognized_but_never_automatically_enabled(tmp_path):
    path = executable(tmp_path / 'Code.exe')
    rows = inventory._canonical_rows([{'name': 'Visual Studio Code', 'path': path, 'source': 'start_menu'}])
    assert rows[0]['name'] == 'VS Code'
    assert rows[0]['suggested'] is True
    assert rows[0]['enabled'] is False


def test_invalid_and_network_targets_are_rejected_without_probing_network(tmp_path, monkeypatch):
    seen = []
    real_verify = inventory.is_gui_executable
    monkeypatch.setattr(inventory, 'is_gui_executable', lambda path: seen.append(path) or real_verify(path))
    path = executable(tmp_path / 'Main.exe')
    rows = inventory._canonical_rows([
        {'name': 'Network app', 'path': r'\\remote-server\share\App.exe'},
        {'name': 'Missing', 'path': str(tmp_path / 'missing.exe')},
        {'name': '卸载 Main', 'path': path},
    ])
    assert rows == []
    assert not any('remote-server' in value for value in seen)


def test_registered_install_probe_is_bounded_and_product_specific(tmp_path):
    executable(tmp_path / 'Editor64.exe')
    executable(tmp_path / 'uninstall.exe')
    executable(tmp_path / 'DifferentProduct.exe')
    executable(tmp_path / 'documents' / 'Editor.exe')
    rows = inventory._installation_candidates('Editor', str(tmp_path))
    assert {Path(row['path']).name for row in rows} == {'Editor64.exe'}


def test_msix_upgrade_deduplicates_by_family_and_chooses_newest_executable(tmp_path):
    old = executable(tmp_path / 'WindowsApps' / 'Example.App_1.0.0.0_x64__publisher' / 'app' / 'Editor.exe')
    new = executable(tmp_path / 'WindowsApps' / 'Example.App_2.0.0.0_x64__publisher' / 'app' / 'Editor.exe')
    rows = inventory._canonical_rows([
        {'name': 'Editor', 'path': old, 'source': 'start_menu'},
        {'name': 'Editor', 'path': new, 'source': 'msix', 'package_family': 'Example.App_publisher'},
    ])
    assert len(rows) == 1
    assert rows[0]['path'] == new
    assert rows[0]['id'] == app_id(old)
    assert rows[0]['package_family'] == 'Example.App_publisher'


def test_wps_version_upgrade_is_a_single_stable_module(tmp_path):
    old = executable(tmp_path / 'WPS Office' / '12.2.1' / 'office6' / 'wps.exe')
    new = executable(tmp_path / 'WPS Office' / '13.3.2' / 'office6' / 'wps.exe')
    rows = inventory._canonical_rows([
        {'name': 'WPS Office', 'path': old, 'source': 'recommended'},
        {'name': 'WPS Office', 'path': new, 'source': 'uninstall'},
    ])
    assert len(rows) == 1
    assert rows[0]['path'] == new


def test_existing_state_is_overlaid_without_rescanning_or_mutating_cached_metadata(tmp_path, monkeypatch):
    path = executable(tmp_path / 'Editor.exe')
    cached = inventory._canonical_rows([{'name': 'Editor', 'path': path, 'source': 'start_menu'}])
    calls = []
    monkeypatch.setattr(inventory, '_scan_cache', (0, []))
    monkeypatch.setattr(inventory, '_scan', lambda: calls.append(True) or cached)
    first = inventory.list_installed_apps([{'path': path, 'name': 'My name', 'category': 'My category', 'enabled': False}])
    assert first[0]['added'] is True
    assert first[0]['enabled'] is False
    assert first[0]['name'] == 'My name'
    assert not any(key.startswith('_') for key in first[0])
    first[0]['sources'].append('not a real source')
    second = inventory.list_installed_apps([{'path': path, 'name': 'New name', 'enabled': True}])
    assert calls == [True]
    assert second[0]['name'] == 'New name'
    assert second[0]['enabled'] is True
    assert second[0]['sources'] == ['start_menu']


def test_manually_added_portable_gui_is_present_even_without_installation_metadata(tmp_path, monkeypatch):
    path = executable(tmp_path / 'Portable' / 'MyEditor.exe')
    monkeypatch.setattr(inventory, '_scan_cache', (0, []))
    monkeypatch.setattr(inventory, '_scan', lambda: [])
    rows = inventory.list_installed_apps([{'path': path, 'name': 'Portable editor', 'enabled': True}])
    assert len(rows) == 1
    assert rows[0]['path'] == path
    assert rows[0]['added'] is True
    assert rows[0]['sources'] == ['existing']
    assert rows[0]['name'] == 'Portable editor'


def test_real_png_resource_is_reduced_and_returned_without_disk_cache(tmp_path):
    path = tmp_path / 'logo.png'
    Image.new('RGBA', (128, 128), (30, 110, 210, 180)).save(path)
    before = set(tmp_path.iterdir())
    uri = inventory._cached_icon(str(path), path.stat().st_mtime_ns, 0, 48)
    assert uri.startswith('data:image/png;base64,')
    raw = base64.b64decode(uri.split(',', 1)[1])
    with Image.open(io.BytesIO(raw)) as image:
        assert image.size == (48, 48)
        assert image.mode == 'RGBA'
    assert set(tmp_path.iterdir()) == before


def test_msix_qualified_logo_is_resolved_only_within_declared_asset_directory(tmp_path):
    assets = tmp_path / 'Assets'
    assets.mkdir()
    preferred = assets / 'Square44x44Logo.targetsize-48.png'
    preferred.write_bytes(b'not decoded by this metadata test')
    (assets / 'unrelated.png').write_bytes(b'ignored')
    choices = inventory._icon_resource({'path': str(tmp_path / 'App.exe'), '_logo': str(assets / 'Square44x44Logo.png')})
    assert choices[0] == (str(preferred), 0)
    assert not any('unrelated' in value for value, _ in choices)


def test_no_icon_resource_is_a_normal_fallback(tmp_path):
    path = executable(tmp_path / 'Editor.exe')
    assert inventory._row_icon({'path': path}) is None


def test_browser_rules_have_one_shared_source_and_do_not_enable_other_tab_bridges():
    assert inventory.BROWSER_EXECUTABLES is BROWSER_EXECUTABLES
    assert BROWSER_EXECUTABLES == frozenset(BROWSERS)
    assert {exe for exe, bridge in BROWSERS.items() if bridge != 'unsupported'} == {'chrome.exe', 'msedge.exe'}


@pytest.mark.parametrize('filename', ['vivaldi.exe', '360chrome.exe', 'qqbrowser.exe', 'arc.exe'])
def test_new_browser_apps_cannot_be_added_through_settings(tmp_path, filename):
    config = Config(tmp_path / 'data')
    with pytest.raises(ValueError, match='浏览器'):
        config.update_apps([{'path': str(tmp_path / filename), 'name': 'Browser'}])
    assert config.snapshot()['apps'] == []


def test_legacy_browser_rows_stay_disabled_without_blocking_unrelated_saves(tmp_path):
    directory = tmp_path / 'data'
    directory.mkdir()
    legacy = {'id': 'old-browser-id', 'path': str(tmp_path / 'Vivaldi.exe'),
              'exe': 'vivaldi.exe', 'name': 'Previously selected browser',
              'category': '旧配置', 'enabled': True}
    (directory / 'settings.json').write_text(json.dumps({'apps': [legacy]}), encoding='utf-8')
    config = Config(directory)
    assert config.snapshot()['apps'][0]['enabled'] is False
    editor = {'path': str(tmp_path / 'Editor.exe'), 'name': 'Editor', 'enabled': True}
    # A frontend may still submit the old enabled=True row with an unrelated edit.
    config.update_apps([legacy, editor])
    saved = config.snapshot()['apps']
    assert len(saved) == 2
    assert next(row for row in saved if row['exe'] == 'vivaldi.exe')['enabled'] is False
    assert next(row for row in saved if row['exe'] == 'editor.exe')['enabled'] is True
    assert Config(directory).snapshot()['apps'] == saved
    config.update_apps([editor])
    with pytest.raises(ValueError, match='浏览器'):
        config.update_apps([legacy, editor])  # Once removed, it is a new forbidden addition.


@pytest.fixture
def picker_service(tmp_path):
    from studytime.service import Service
    service = Service(tmp_path / 'service-data', tmp_path, test_mode=True)
    yield service
    service.store.close()


def fake_inventory(monkeypatch, candidates):
    rows = inventory._canonical_rows(candidates)
    monkeypatch.setattr(inventory, '_scan_cache', (0, []))
    monkeypatch.setattr(inventory, '_scan', lambda: rows)
    return rows


def test_picker_to_save_relist_and_foreground_mapping_preserves_identity_and_strips_icons(picker_service, tmp_path, monkeypatch):
    path = executable(tmp_path / 'Editor.exe')
    rows = fake_inventory(monkeypatch, [{'path': path, 'name': 'Editor', 'source': 'start_menu'}])
    rows[0]['icon'] = 'data:image/png;base64,test-only'
    chosen = picker_service.list_installed_apps()[0]
    assert chosen['added'] is False
    assert picker_service.save_apps([{**chosen, 'enabled': True}]) == {'ok': True}
    saved = picker_service.config.snapshot()['apps'][0]
    assert saved['id'] == chosen['id']
    assert not {'icon', 'sources', 'added', 'suggested'}.intersection(saved)
    relisted = picker_service.list_installed_apps()[0]
    assert relisted['added'] is True and relisted['enabled'] is True
    source = picker_service._source({'path': path, 'changed': 0})
    assert source['id'] == chosen['id']
    assert source['kind'] == 'app'


def test_msix_picker_save_and_relist_stay_added_after_package_upgrade(picker_service, tmp_path, monkeypatch):
    old = executable(tmp_path / 'WindowsApps' / 'Example.App_1.0.0.0_x64__publisher' / 'app' / 'Editor.exe')
    new = executable(tmp_path / 'WindowsApps' / 'Example.App_2.0.0.0_x64__publisher' / 'app' / 'Editor.exe')
    fake_inventory(monkeypatch, [{'path': old, 'name': 'Editor', 'source': 'msix', 'package_family': 'Example.App_publisher'}])
    chosen = picker_service.list_installed_apps()[0]
    assert picker_service.save_apps([{**chosen, 'name': 'My editor', 'enabled': True}])['ok']
    fake_inventory(monkeypatch, [{'path': new, 'name': 'Editor', 'source': 'msix', 'package_family': 'Example.App_publisher'}])
    relisted = picker_service.list_installed_apps()[0]
    assert relisted['added'] is True
    assert relisted['name'] == 'My editor'
    assert relisted['id'] == chosen['id']
    assert relisted['path'] == new
    assert picker_service._source({'path': new, 'changed': 0})['id'] == chosen['id']


def test_manifest_family_outside_standard_windowsapps_path_survives_save(picker_service, tmp_path, monkeypatch):
    path = executable(tmp_path / 'CustomPackageRoot' / 'Editor.exe')
    fake_inventory(monkeypatch, [{'path': path, 'name': 'Editor', 'source': 'msix', 'package_family': 'Example.App_publisher'}])
    chosen = picker_service.list_installed_apps()[0]
    assert chosen['id'] == app_id(path, 'Example.App_publisher')
    assert picker_service.save_apps([{**chosen, 'enabled': True}])['ok']
    saved = picker_service.config.snapshot()['apps'][0]
    assert saved['id'] == chosen['id']
    assert picker_service.list_installed_apps()[0]['added'] is True
    assert picker_service._source({'path': path, 'changed': 0})['id'] == chosen['id']


def test_legacy_browser_source_cannot_count_whole_app_or_borrow_chrome_tab(picker_service, tmp_path):
    path = str(tmp_path / 'Arc.exe')
    picker_service.config.data['apps'] = [{
        'id': 'legacy-browser', 'path': path, 'exe': 'arc.exe',
        'name': 'Arc', 'category': '旧配置', 'enabled': True,
    }]
    picker_service.browser.accept({'browser': 'chrome', 'domain': 'arxiv.org', 'focused': True})
    assert picker_service._source({'path': path, 'changed': 0}) is None
    assert picker_service.save_apps(picker_service.config.snapshot()['apps'])['ok']
    assert picker_service.config.snapshot()['apps'][0]['enabled'] is False
