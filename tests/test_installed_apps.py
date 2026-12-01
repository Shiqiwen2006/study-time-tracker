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


@pytest.mark.parametrize('extra,visible', [
    ({}, True), ({'SystemComponent': 0}, True), ({'SystemComponent': 1}, False),
    ({'SystemComponent': '1'}, False), ({'ParentKeyName': 'Parent'}, False),
    ({'ParentDisplayName': 'Parent'}, False), ({'ReleaseType': 'Security Update'}, False),
    ({'ReleaseType': 'Hotfix'}, False), ({'ReleaseType': 'Update'}, False),
    ({'ReleaseType': 'Service Pack'}, False), ({'ReleaseType': 'Application'}, True),
])
def test_uninstall_visibility_matches_product_not_executable_presence(extra, visible):
    assert inventory._visible_uninstall_product({'DisplayName': 'Installed product', **extra}) is visible
    assert inventory._visible_uninstall_product({'DisplayName': '', **extra}) is False


def product(name, key='registration-1', **metadata):
    return {'record_type': 'product', 'product_key': key, 'source': 'uninstall',
            'name': name, 'path': '', **metadata}


def test_product_without_executable_remains_visible_and_explains_manual_selection():
    rows = inventory._canonical_rows([product('A design application', version='3.2', publisher='A publisher')])
    assert len(rows) == 1
    row = rows[0]
    assert row['id'].startswith('product:')
    assert row['path'] == row['exe'] == ''
    assert row['trackable'] is row['selectable'] is row['enabled'] is row['added'] is False
    assert row['manual_select'] is True
    assert '主程序' in row['blocked_reason']
    assert row['version'] == '3.2' and row['publisher'] == 'A publisher'


@pytest.mark.parametrize('name', ['Microsoft Visual C++ 2022 Redistributable (x64)',
                                'Microsoft Windows Desktop Runtime 9.0', 'Windows SDK',
                                'Microsoft Edge WebView2 Runtime', '某软件运行库'])
def test_runtime_products_are_shown_but_cannot_use_their_icon_as_tracking_exe(tmp_path, name):
    icon = executable(tmp_path / 'SharedPanel.exe')
    rows = inventory._canonical_rows([
        product(name, icon_location=icon),
        {'name': name, 'path': icon, 'source': 'uninstall', 'product_key': 'registration-1', 'icon_only': True},
    ])
    assert len(rows) == 1
    assert rows[0]['path'] == ''
    assert rows[0]['manual_select'] is False
    assert rows[0]['is_browser'] is False
    assert '运行库' in rows[0]['blocked_reason']
    assert inventory._icon_resource(rows[0]) == [(icon, 0)]


@pytest.mark.parametrize('filename', ['unins000.exe', 'setup.exe', 'Update.exe', 'javaw.exe', 'rundll32.exe'])
def test_product_maintenance_or_shared_host_icon_never_becomes_app_path(tmp_path, filename):
    icon = executable(tmp_path / filename)
    rows = inventory._canonical_rows([
        product('Installed editor', icon_location=icon),
        {'name': 'Installed editor', 'path': icon, 'source': 'uninstall',
         'product_key': 'registration-1', 'icon_only': True},
    ])
    assert len(rows) == 1 and rows[0]['id'].startswith('product:')
    assert rows[0]['path'] == '' and rows[0]['trackable'] is False


def test_unrelated_gui_icon_is_not_promoted_to_tracking_path(tmp_path, monkeypatch):
    icon = executable(tmp_path / 'SharedControlPanel.exe')
    monkeypatch.setattr(inventory, '_file_description', lambda path: 'Shared control panel')
    rows = inventory._canonical_rows([
        product('An actual editor', icon_location=icon),
        {'name': 'An actual editor', 'path': icon, 'source': 'uninstall',
         'product_key': 'registration-1', 'icon_only': True},
    ])
    assert len(rows) == 1 and rows[0]['path'] == ''


def test_product_merge_preserves_trackable_id_and_all_searchable_names(tmp_path):
    path = executable(tmp_path / 'Code.exe')
    rows = inventory._canonical_rows([
        {'name': 'Visual Studio Code', 'path': path, 'source': 'start_menu'},
        product('Microsoft Visual Studio Code (User)', publisher='Microsoft Corporation', version='1.95'),
        {'name': 'Microsoft Visual Studio Code (User)', 'path': path, 'source': 'uninstall',
         'product_key': 'registration-1', 'icon_only': True},
    ])
    assert len(rows) == 1
    assert rows[0]['id'] == app_id(path)
    assert rows[0]['name'] == 'VS Code'
    assert rows[0]['trackable'] is rows[0]['selectable'] is True
    assert set(rows[0]['aliases']) == {'VS Code', 'Visual Studio Code', 'Microsoft Visual Studio Code (User)'}
    assert rows[0]['publisher'] == 'Microsoft Corporation'
    assert rows[0]['sources'] == ['start_menu', 'uninstall']


def test_separate_product_registrations_with_same_name_and_icon_are_not_lost(tmp_path):
    path = executable(tmp_path / 'Editor.exe')
    rows = inventory._canonical_rows([
        {'name': 'Editor', 'path': path, 'source': 'start_menu'},
        product('Editor', 'registration-x64', version='2.0'),
        product('Editor', 'registration-x86', version='1.0'),
        {'name': 'Editor', 'path': path, 'source': 'uninstall', 'product_key': 'registration-x64'},
        {'name': 'Editor', 'path': path, 'source': 'uninstall', 'product_key': 'registration-x86'},
    ])
    assert len(rows) == 2
    assert len({row['id'] for row in rows}) == 2
    assert sum(row['trackable'] for row in rows) == 1
    assert {row['version'] for row in rows} == {'1.0', '2.0'}
    blocked = next(row for row in rows if not row['trackable'])
    assert blocked['path'] == '' and blocked['manual_select'] is False
    assert '共享程序入口' in blocked['blocked_reason']


def test_unresolved_package_has_stable_id_across_upgrade_and_keeps_start_name():
    first = {'record_type': 'package', 'product_key': 'Example.App_publisher',
             'package_family': 'Example.App_publisher', 'source': 'msix',
             'name': 'Example application', 'path': '', 'version': '1.0.0.0',
             'aliases': ['开始菜单中的应用名称']}
    before = inventory._canonical_rows([first])[0]
    after = inventory._canonical_rows([first, {**first, 'version': '2.0.0.0'}])
    assert len(after) == 1
    assert after[0]['id'] == before['id'] and before['id'].startswith('package:')
    assert after[0]['version'] == '2.0.0.0'
    assert after[0]['trackable'] is False and after[0]['manual_select'] is True
    assert '开始菜单中的应用名称' in after[0]['aliases']


def test_msix_package_metadata_merges_into_existing_gui_identity(tmp_path):
    path = executable(tmp_path / 'WindowsApps' / 'Example.App_2.0.0.0_x64__publisher' / 'Editor.exe')
    rows = inventory._canonical_rows([
        {'record_type': 'package', 'name': 'Example Settings name', 'product_key': 'Example.App_publisher',
         'package_family': 'Example.App_publisher', 'source': 'msix', 'version': '2.0.0.0'},
        {'name': 'Editor', 'path': path, 'source': 'msix', 'package_family': 'Example.App_publisher'},
    ])
    assert len(rows) == 1 and rows[0]['id'] == app_id(path)
    assert rows[0]['version'] == '2.0.0.0'
    assert rows[0]['aliases'] == ['Editor', 'Example Settings name']


def test_registered_system_package_without_start_entry_is_visible_but_cannot_be_linked(tmp_path, monkeypatch):
    path = executable(tmp_path / 'AUserApp.exe')
    cached = fake_inventory(monkeypatch, [{
        'record_type': 'package', 'name': 'Example.SystemComponent',
        'product_key': 'Example.SystemComponent_publisher', 'package_family': 'Example.SystemComponent_publisher',
        'source': 'msix', 'system_component': True,
    }])
    ident = cached[0]['id']
    rows = inventory.list_installed_apps([{'path': path, 'inventory_id': ident, 'enabled': True}])
    component = next(row for row in rows if row['id'] == ident)
    assert component['category'] == '系统组件'
    assert component['path'] == ''
    assert component['manual_select'] is component['trackable'] is component['added'] is component['enabled'] is False
    assert '系统组件 · 无独立应用入口' in component['blocked_reason']


def test_system_package_record_does_not_hide_a_separate_verified_foreground_exe(tmp_path):
    path = executable(tmp_path / 'WindowsApps' / 'Example.System_1.0.0.0_x64__publisher' / 'Panel.exe')
    rows = inventory._canonical_rows([
        {'record_type': 'package', 'name': 'Example.System', 'product_key': 'Example.System_publisher',
         'package_family': 'Example.System_publisher', 'source': 'msix', 'system_component': True},
        {'name': 'A foreground panel', 'path': path, 'source': 'msix', 'package_family': 'Example.System_publisher'},
    ])
    assert len(rows) == 2
    assert sum(row['trackable'] for row in rows) == 1
    assert next(row for row in rows if row['trackable'])['id'] == app_id(path)


@pytest.mark.parametrize('filename,name', [('chrome.exe', 'Google Chrome'), ('msedge.exe', 'Microsoft Edge'),
                                          ('firefox.exe', 'Mozilla Firefox')])
def test_browser_is_visible_but_never_directly_addable_or_overlaid(tmp_path, monkeypatch, filename, name):
    path = executable(tmp_path / filename)
    rows = fake_inventory(monkeypatch, [
        product(name, icon_location=path),
        {'name': name, 'path': path, 'source': 'start_menu'},
        {'name': name, 'path': path, 'source': 'uninstall', 'product_key': 'registration-1'},
    ])
    assert len(rows) == 1
    public = inventory.list_installed_apps([{'path': path, 'enabled': True, 'name': 'Legacy browser name'}])[0]
    assert public['name'] == name and public['is_browser'] is True
    assert public['trackable'] is public['selectable'] is public['enabled'] is public['added'] is False
    assert public['manual_select'] is False and '浏览器' in public['blocked_reason']
    assert public['browser_family'] == BROWSERS[filename]
    assert public['browser_supported'] is (filename in ('chrome.exe', 'msedge.exe'))
    assert not any(key.startswith('_') for key in public)


def test_browser_product_remains_disabled_when_its_executable_is_unresolved():
    row = inventory._canonical_rows([product('Google Chrome')])[0]
    assert row['is_browser'] is True
    assert row['path'] == '' and row['manual_select'] is False
    assert row['browser_family'] == 'chrome' and row['browser_supported'] is True


@pytest.mark.parametrize('name,family', [('Google Chrome', 'chrome'), ('Microsoft Edge', 'edge'),
                                       ('Mozilla Firefox', 'unsupported'), ('Brave', 'unsupported'),
                                       ('Microsoft Edge Update', 'unsupported')])
def test_unresolved_browser_product_reports_extension_support_truthfully(name, family):
    row = inventory._canonical_rows([product(name)])[0]
    assert row['is_browser']
    assert row['browser_family'] == family
    assert row['browser_supported'] is (family != 'unsupported')
    if family == 'unsupported':
        assert '暂不支持' in row['blocked_reason']


def test_metadata_only_icon_can_render_without_any_tracking_path(tmp_path):
    icon = tmp_path / 'product.png'
    Image.new('RGBA', (32, 32), (0, 100, 200, 255)).save(icon)
    row = inventory._canonical_rows([product('Installed product', icon_location=str(icon))])[0]
    assert row['path'] == ''
    assert inventory._row_icon(row).startswith('data:image/png;base64,')


def test_blocked_products_do_not_hide_configured_portable_apps(tmp_path, monkeypatch):
    path = executable(tmp_path / 'PortableEditor.exe')
    fake_inventory(monkeypatch, [product('Portable Editor'), product('Example Runtime', key='runtime')])
    rows = inventory.list_installed_apps([{'name': 'Portable Editor', 'path': path, 'enabled': True}])
    assert len(rows) == 3
    portable = next(row for row in rows if row['path'])
    assert portable['added'] and portable['enabled'] and portable['trackable']
    assert all(not row['added'] and not row['enabled'] for row in rows if not row['path'])


def test_registry_scan_retains_visible_products_and_deduplicates_only_mirrored_registration(monkeypatch):
    import winreg

    class Key:
        def __init__(self, data):
            self.data = data

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return None

    common = {
        'Runtime': {'DisplayName': 'Microsoft Windows Desktop Runtime', 'DisplayVersion': '9.0'},
        'NoExe': {'DisplayName': 'Unresolved program', 'Publisher': 'Example'},
        'Hidden': {'DisplayName': 'Hidden component', 'SystemComponent': 1},
        'Child': {'DisplayName': 'Child update', 'ParentKeyName': 'Runtime'},
    }

    def open_key(root, location, reserved=0, access=0):
        if isinstance(root, Key):
            return Key(root.data[location])
        if root != winreg.HKEY_CURRENT_USER or not location.endswith('Uninstall'):
            raise FileNotFoundError()
        data = dict(common)
        data['SeparateProduct'] = {'DisplayName': 'Same product', 'DisplayVersion':
                                   '2.0' if access & winreg.KEY_WOW64_64KEY else '1.0'}
        return Key(data)

    def query_value(key, field):
        if field not in key.data:
            raise FileNotFoundError()
        return key.data[field], winreg.REG_SZ

    monkeypatch.setattr(winreg, 'OpenKey', open_key)
    monkeypatch.setattr(winreg, 'QueryValueEx', query_value)
    monkeypatch.setattr(winreg, 'QueryInfoKey', lambda key: (len(key.data), 0, 0))
    monkeypatch.setattr(winreg, 'EnumKey', lambda key, index: list(key.data)[index])
    rows = inventory._registry_inventory()
    assert len(rows) == 4
    assert all(row['record_type'] == 'product' and row['path'] == '' for row in rows)
    assert len({row['product_key'] for row in rows}) == 4
    assert {row['name'] for row in rows} == {'Microsoft Windows Desktop Runtime', 'Unresolved program', 'Same product'}
    assert {row['version'] for row in rows if row['name'] == 'Same product'} == {'1.0', '2.0'}


def test_manually_linked_product_shows_added_state_without_becoming_tracking_source(tmp_path, monkeypatch):
    path = executable(tmp_path / 'DesignApp.exe')
    cached = fake_inventory(monkeypatch, [product('A design package')])
    inventory_id = cached[0]['id']
    configured = {'path': path, 'name': 'My design app', 'enabled': True, 'inventory_id': inventory_id}
    rows = inventory.list_installed_apps([configured])
    metadata = next(row for row in rows if row['id'] == inventory_id)
    app = next(row for row in rows if row['trackable'])
    assert metadata['added'] is metadata['enabled'] is True
    assert metadata['path'] == metadata['exe'] == ''
    assert metadata['trackable'] is metadata['selectable'] is False
    assert metadata['linked_app_id'] == app['id']
    assert metadata['linked_app_ids'] == [app['id']]
    assert app['inventory_id'] == inventory_id and app['added'] is True
    assert cached[0]['added'] is cached[0]['enabled'] is False
    disabled = inventory.list_installed_apps([{**configured, 'enabled': False}])
    assert next(row for row in disabled if row['id'] == inventory_id)['enabled'] is False
    removed = inventory.list_installed_apps([])
    assert len(removed) == 1 and removed[0]['added'] is False


@pytest.mark.parametrize('name', ['Google Chrome', 'Microsoft Windows Desktop Runtime'])
def test_manual_link_cannot_mark_browser_or_runtime_product_added(tmp_path, monkeypatch, name):
    path = executable(tmp_path / 'UserSelected.exe')
    inventory_id = fake_inventory(monkeypatch, [product(name)])[0]['id']
    rows = inventory.list_installed_apps([{'path': path, 'enabled': True, 'inventory_id': inventory_id}])
    metadata = next(row for row in rows if row['id'] == inventory_id)
    assert metadata['added'] is metadata['enabled'] is False
    assert metadata['trackable'] is False


def test_legacy_browser_config_cannot_claim_an_unresolved_application_product(tmp_path, monkeypatch):
    path = executable(tmp_path / 'Chrome.exe')
    inventory_id = fake_inventory(monkeypatch, [product('Unresolved application')])[0]['id']
    rows = inventory.list_installed_apps([{'path': path, 'enabled': True, 'inventory_id': inventory_id}])
    assert next(row for row in rows if row['id'] == inventory_id)['added'] is False
