#!/usr/bin/env python3
"""Dashcam Sender app builder: extends the vendored idrive7-apps kit build.py with
factory-verified BMW iDrive 7 Drive Recorder RHMI container types:
  - listWithPreview (LT_State_Regular_ContentHidden + ContentPreview LT_PreviewTable_1Graphic)
  - videoPlayer (LT_State_DriveRecorder_Playback + Camera1View + DriveRecorder progressBar +
                 Video speedlock + ChildState -> toolBar)
  - toolBar (type="toolBar" with toolBarButton items using BMW gid:// or bundled PNG icons)
  - popUp (LT_State_PopupSmall, stackConsumer="false")
  - menu (LT_State_Wide)
  - oapAppSettings.startUpGroups injection (e.g. [929] for mgu_driverec group access)
  - static toolbar PNG resources from apps/<id>/toolbar_icons/*.png copied into .tgz and .mgu
"""
import json
import os
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.abspath(os.path.join(HERE, '..'))
KIT_TOOLS = os.path.join(REPO_ROOT, 'vendor', 'cauliflowermossgrape-idrive7-apps', 'kit', 'tools')
sys.path.insert(0, KIT_TOOLS)

import build as kit_build  # noqa: E402

kit_build.ROOT = REPO_ROOT
kit_build.APPS = os.path.join(REPO_ROOT, 'apps')
kit_build.DIST = os.path.join(REPO_ROOT, 'dist')
kit_build.SDK = os.path.join(REPO_ROOT, 'oap-sdk')

# Factory-verified BMW iDrive 7 widgets beyond kit_build.WIDGETS.
kit_build.WIDGETS['separator'] = ('separator', None, {2: 1})
kit_build.WIDGETS['popupbutton'] = ('button', None, {3: 3})
kit_build.WIDGETS['overlaytext'] = ('label', 'LT_Table_Overlay_4Row_1TextDyn', {3: 0})


def build_ui_extended(spec, language='en', hmi='ID7'):
    """Generate application.xml + uiDescription.json supporting BMW native
    LT_State_Regular_ContentHidden (with ContentPreview), LT_State_DriveRecorder_Playback,
    toolBar, LT_State_PopupSmall, and LT_State_Wide."""
    if hmi != 'ID7':
        return _orig_build_ui(spec, language=language, hmi=hmi)

    app = spec['id']
    nid = kit_build.Ids()
    strings = {kit_build.sid(app, 'TITLE'): spec['title']}
    xml = ['<?xml version="1.0" encoding="UTF-8"?>', '<application>']
    ui = {'schemaVersion': '1.3.0', 'containers': {}}
    screens = list(spec.get('screens', []))

    # Pre-assign container IDs so parentState / ChildState cross-references resolve cleanly.
    state_ids = {}
    for scr in screens:
        state_ids[scr['name']] = nid()
    main_id = state_ids[screens[0]['name']] if screens else None

    def text_row(key, text, cell='Text'):
        s = kit_build.sid(app, key)
        strings[s] = text
        return {cell: {'value': s, 'type': 'StringId'}}

    def comp(kind, name, rows=None, extra_props=None, cells=None):
        ctype, widget, props = kit_build.WIDGETS[kind]
        cid = nid()
        p = dict(props)
        if extra_props:
            for k, v in extra_props.items():
                p[int(k)] = v
        open_tag = f'            <component id="{cid}" type="{ctype}"'
        if widget:
            open_tag += f' widget="{widget}"'
        if p:
            x = [open_tag + '>']
            x += [f'                <property id="{k}" value="{v}"/>' for k, v in p.items()]
            x.append('            </component>')
        else:
            x = [open_tag + '/>']
        c = {'type': ctype, 'name': name}
        pj = {}
        if 1 in p:
            pj['Enabled'] = {'value': p[1], 'type': 'UInt'}
        if 2 in p:
            pj['Visible'] = {'value': p[2], 'type': 'UInt'}
        if 3 in p:
            pj['Focusable'] = {'value': p[3], 'type': 'UInt'}
        if 4 in p:
            pj['Preview'] = {'value': p[4], 'type': 'UInt'}
        if pj:
            c['properties'] = pj
        if rows is not None:
            c['rows'] = rows
        if cells is not None:
            c['cells'] = cells
        return cid, x, c

    def build_list_items(raw_items, preview_id=None):
        out = []
        for it in raw_items:
            kindi, name = it[0], it[1]
            label = it[2] if len(it) > 2 else ''
            extra = dict(it[3]) if len(it) > 3 and isinstance(it[3], dict) else {}
            if extra.pop('preview', False) and preview_id is not None:
                extra[4] = preview_id
            if kindi == 'separator':
                out.append(comp('separator', name, rows=[{}], extra_props=extra))
            elif kindi == 'twocol':
                rows = [
                    {
                        'Text1stCol': {'value': kit_build.hmi_text(label), 'type': 'Text'},
                        'Text2ndCol': {'value': '', 'type': 'Text'},
                    }
                ]
                out.append(comp(kindi, name, rows=rows, extra_props=extra))
            elif kindi == 'tworow':
                rows = [
                    {
                        'Text1stRow': {'value': kit_build.hmi_text(label), 'type': 'Text'},
                        'Text2ndRow': {'value': '', 'type': 'Text'},
                    }
                ]
                out.append(comp(kindi, name, rows=rows, extra_props=extra))
            else:
                rows = [text_row(name, label)] if label else [{'Text': {'value': '', 'type': 'Text'}}]
                out.append(comp(kindi, name, rows=rows, extra_props=extra))
        return out

    for scr in screens:
        cid = state_ids[scr['name']]
        kind = scr.get('kind', 'menu')

        if kind == 'toolBar':
            parent_name = scr.get('parentState')
            parent_id = state_ids.get(parent_name, main_id)
            cont = {
                'type': 'toolBar',
                'name': scr['name'],
                'properties': {'ParentState': {'value': parent_id, 'type': 'UInt'}},
                'components': {},
            }
            x = [
                f'    <container id="{cid}" type="toolBar">',
                f'        <property id="9" value="{parent_id}"/>',
            ]
            tb_items = []
            for btn in scr.get('toolbarItems', []):
                btype = btn.get('type', 'toolBarButton')
                bwidget = btn.get('widget')
                bname = btn['name']
                blabel = btn.get('label', '')
                bicon = btn.get('icon')
                bvis = 0 if btn.get('visible') in (0, False) else 1
                ben = 0 if btn.get('enabled') in (0, False) else 1
                bid = nid()
                sid_key = kit_build.sid(app, bname)
                strings[sid_key] = blabel
                bx = [
                    f'            <component id="{bid}" type="{btype}"'
                    + (f' widget="{bwidget}">' if bwidget else '>'),
                    f'                <property id="2" value="{bvis}"/>',
                    '                <property id="3" value="1"/>',
                    f'                <property id="1" value="{ben}"/>',
                    '            </component>',
                ]
                cells = {'ToolbarText': {'value': sid_key, 'type': 'StringId'}}
                if bicon:
                    cells['ToolbarIcon'] = {'value': bicon, 'type': 'ResourceId'}
                bc = {
                    'type': btype,
                    'name': bname,
                    'properties': {
                        'Visible': {'value': bvis, 'type': 'UInt'},
                        'Focusable': {'value': 1, 'type': 'UInt'},
                        'Enabled': {'value': ben, 'type': 'UInt'},
                    },
                    'cells': cells,
                }
                tb_items.append((bid, bx, bc))
            gid = nid()
            x.append(f'        <layoutGroup id="{gid}" name="List">')
            x.append('            <property id="3" value="1"/>')
            for ccid, cx, cc in tb_items:
                x += cx
                cont['components'][str(ccid)] = cc
            x.append('        </layoutGroup>')
            x.append('    </container>')
            xml += x
            ui['containers'][str(cid)] = cont
            continue

        if kind == 'videoPlayer':
            # Exact factory-verified BMW iDrive 7 Drive Recorder playback container
            # (from oap_drive_recorder 7.87.0: LT_State_DriveRecorder_Playback).
            parent_name = scr.get('parentState')
            parent_id = state_ids.get(parent_name, main_id)
            tb_name = scr.get('toolbar')
            tb_id = state_ids.get(tb_name) if tb_name else None
            props = {'ParentState': {'value': parent_id, 'type': 'UInt'}}
            x = [
                f'    <container id="{cid}" type="player" widget="LT_State_DriveRecorder_Playback" history="false">',
                f'        <property id="9" value="{parent_id}"/>',
            ]
            if tb_id is not None:
                props['ChildState'] = {'value': tb_id, 'type': 'UInt'}
                x.append(f'        <property id="10" value="{tb_id}"/>')
            cont = {
                'type': 'player',
                'name': scr['name'],
                'properties': props,
                'components': {},
            }

            vid_id = nid()
            cam2_id = nid()
            cam4_id = nid()
            prog_id = nid()
            spd_id = nid()
            ttl_id = nid()

            spd_sid = kit_build.sid(app, scr['name'] + '_SPEEDLOCK')
            strings[spd_sid] = scr.get('speedlockText', 'Video playback is available while parked.')
            ttl_sid = kit_build.sid(app, scr['name'] + '_TITLE')
            strings[ttl_sid] = scr.get('title', 'Playback')

            g_cam1 = nid()
            x += [
                f'        <layoutGroup id="{g_cam1}" name="Camera1View">',
                f'            <component id="{vid_id}" type="label" widget="LT_Table_1Graphic">',
                '                <property id="2" value="1"/>',
                '                <property id="3" value="0"/>',
                '            </component>',
                '        </layoutGroup>',
            ]
            cont['components'][str(vid_id)] = {
                'type': 'label',
                'name': scr.get('videoName', 'PLAYBACK_VIDEO'),
                'properties': {
                    'Visible': {'value': 1, 'type': 'UInt'},
                    'Focusable': {'value': 0, 'type': 'UInt'},
                },
            }

            g_cam2 = nid()
            x += [
                f'        <layoutGroup id="{g_cam2}" name="Camera2View">',
                f'            <component id="{cam2_id}" type="label" widget="LT_Table_1Graphic">',
                '                <property id="2" value="1"/>',
                '                <property id="3" value="0"/>',
                '            </component>',
                '        </layoutGroup>',
            ]
            cont['components'][str(cam2_id)] = {
                'type': 'label',
                'name': 'PLAYBACK_CAM2',
                'properties': {
                    'Visible': {'value': 1, 'type': 'UInt'},
                    'Focusable': {'value': 0, 'type': 'UInt'},
                },
            }

            g_cam4 = nid()
            x += [
                f'        <layoutGroup id="{g_cam4}" name="Camera4View">',
                f'            <component id="{cam4_id}" type="label" widget="LT_Table_1Graphic">',
                '                <property id="2" value="1"/>',
                '                <property id="3" value="0"/>',
                '            </component>',
                '        </layoutGroup>',
            ]
            cont['components'][str(cam4_id)] = {
                'type': 'label',
                'name': 'PLAYBACK_CAM4',
                'properties': {
                    'Visible': {'value': 1, 'type': 'UInt'},
                    'Focusable': {'value': 0, 'type': 'UInt'},
                },
            }

            g_prog = nid()
            x += [
                f'        <layoutGroup id="{g_prog}" name="DriveRecorder">',
                f'            <component id="{prog_id}" type="progressBar" widget="LT_Table_DriveRecorder_Progress">',
                '                <property id="2" value="1"/>',
                '            </component>',
                '        </layoutGroup>',
            ]
            cont['components'][str(prog_id)] = {
                'type': 'progressBar',
                'name': scr.get('progressName', 'PLAYBACK_PROGRESS'),
                'properties': {'Visible': {'value': 1, 'type': 'UInt'}},
                'rows': [
                    {
                        'TextLeft': {'value': '00:00', 'type': 'Text'},
                        'TextRight': {'value': '00:00', 'type': 'Text'},
                    }
                ],
            }

            g_spd = nid()
            x += [
                f'        <layoutGroup id="{g_spd}" name="Video">',
                f'            <component id="{spd_id}" type="label" widget="LT_Table_Speedlock">',
                '                <property id="2" value="1"/>',
                '            </component>',
                '        </layoutGroup>',
            ]
            cont['components'][str(spd_id)] = {
                'type': 'label',
                'name': scr.get('speedlockName', 'PLAYBACK_SPEEDLOCK'),
                'properties': {'Visible': {'value': 1, 'type': 'UInt'}},
                'rows': [{'Text': {'value': spd_sid, 'type': 'StringId'}}],
            }

            g_ttl = nid()
            x += [
                f'        <layoutGroup id="{g_ttl}" name="Titlebar">',
                f'            <component id="{ttl_id}" type="title"/>',
                '        </layoutGroup>',
                '    </container>',
            ]
            cont['components'][str(ttl_id)] = {
                'type': 'title',
                'name': scr['name'] + '_TITLE',
                'rows': [{'Text': {'value': ttl_sid, 'type': 'StringId'}}],
            }

            xml += x
            ui['containers'][str(cid)] = cont
            continue

        if kind == 'popUp':
            widget = scr.get('widget', 'LT_State_PopupSmall')
            cont = {'type': 'popUp', 'name': scr['name'], 'components': {}}
            touch_attr = ' touchClosable="true"' if scr.get('touchClosable') else ''
            x = [f'    <container id="{cid}" type="popUp" widget="{widget}" stackConsumer="false"{touch_attr}>']
            items = build_list_items(scr.get('items', []))
            gid = nid()
            x.append(f'        <layoutGroup id="{gid}" name="List">')
            x.append('            <property id="3" value="1"/>')
            for ccid, cx, cc in items:
                x += cx
                cont['components'][str(ccid)] = cc
            x.append('        </layoutGroup>')
            x.append('    </container>')
            xml += x
            ui['containers'][str(cid)] = cont
            continue

        if kind == 'listWithPreview':
            # Native BMW split-screen list with live right-hand JPEG graphic preview
            # (matches oap_drive_recorder's DriveRecorder_Recordings screen).
            cont = {'type': 'state', 'name': scr['name'], 'components': {}}
            x = [f'    <container id="{cid}" type="state" widget="LT_State_Regular_ContentHidden">']
            if cid != main_id and scr.get('parent', True):
                parent_name = scr.get('parentState')
                parent_id = state_ids.get(parent_name, main_id)
                x.append(f'        <property id="9" value="{parent_id}"/>')
                cont['properties'] = {'ParentState': {'value': parent_id, 'type': 'UInt'}}

            prev_id = nid()
            prev_name = scr.get('previewName', scr['name'] + '_PREVIEW')
            g_prev = nid()
            x += [
                f'        <layoutGroup id="{g_prev}" name="ContentPreview">',
                f'            <component id="{prev_id}" type="preview" widget="LT_PreviewTable_1Graphic"/>',
                '        </layoutGroup>',
            ]
            cont['components'][str(prev_id)] = {
                'type': 'preview',
                'name': prev_name,
            }

            items = build_list_items(scr.get('items', []), preview_id=prev_id)
            g_list = nid()
            x.append(f'        <layoutGroup id="{g_list}" name="List">')
            x.append('            <property id="3" value="1"/>')
            for ccid, cx, cc in items:
                x += cx
                cont['components'][str(ccid)] = cc
            x.append('        </layoutGroup>')

            tid = nid()
            g_ttl = nid()
            x += [
                f'        <layoutGroup id="{g_ttl}" name="Titlebar">',
                f'            <component id="{tid}" type="title"/>',
                '        </layoutGroup>',
                '    </container>',
            ]
            cont['components'][str(tid)] = {
                'type': 'title',
                'name': scr['name'] + '_TITLE',
                'rows': [text_row(scr['name'] + '_TITLE', scr.get('title', spec['title']))],
            }
            xml += x
            ui['containers'][str(cid)] = cont
            continue

        # Standard state screen (LT_State_Wide for menu/settings, LT_State_Regular_ContentHidden otherwise)
        widget = 'LT_State_Wide' if kind in ('settings', 'menu') else 'LT_State_Regular_ContentHidden'
        cont = {'type': 'state', 'name': scr['name'], 'components': {}}
        x = [f'    <container id="{cid}" type="state" widget="{widget}">']
        if cid != main_id and scr.get('parent', True):
            parent_name = scr.get('parentState')
            parent_id = state_ids.get(parent_name, main_id)
            x.append(f'        <property id="9" value="{parent_id}"/>')
            cont['properties'] = {'ParentState': {'value': parent_id, 'type': 'UInt'}}
        items = build_list_items(scr.get('items', []))
        tid = nid()
        title_comp = (
            tid,
            [f'            <component id="{tid}" type="title"/>'],
            {
                'type': 'title',
                'name': scr['name'] + '_TITLE',
                'rows': [text_row(scr['name'] + '_TITLE', scr.get('title', spec['title']))],
            },
        )
        for gname, gitems in [('List', items), ('Titlebar', [title_comp])]:
            gid = nid()
            x.append(f'        <layoutGroup id="{gid}" name="{gname}">')
            if gname != 'Titlebar':
                x.append('            <property id="3" value="1"/>')
            for ccid, cx, cc in gitems:
                x += cx
                cont['components'][str(ccid)] = cc
            x.append('        </layoutGroup>')
        x.append('    </container>')
        xml += x
        ui['containers'][str(cid)] = cont

    xml.append('</application>')
    return '\n'.join(xml) + '\n', ui, strings, state_ids


_orig_build_ui = kit_build.build_ui
kit_build.build_ui = build_ui_extended

_orig_make_icon = kit_build.make_icon
_orig_gz_header_free = kit_build.gz_header_free
_current_app_id = [None]


def make_icon_with_extras(spec, out_path):
    """Copy toolbar_icons/*.png into package images, inject startUpGroups into
    source/package.json, and remove unnecessary toolbar_icons.pack."""
    _orig_make_icon(spec, out_path)
    app_id = spec['id']
    _current_app_id[0] = app_id

    # Copy toolbar PNGs into package resources so ResourceIds resolve at runtime.
    res_src = os.path.join(kit_build.APPS, app_id, 'toolbar_icons')
    if os.path.isdir(res_src):
        img_dir = os.path.dirname(out_path)
        for fname in sorted(os.listdir(res_src)):
            if fname.endswith('.png'):
                shutil.copy(os.path.join(res_src, fname), os.path.join(img_dir, fname))

    # Remove auto-packed toolbar_icons.pack created by kit_build's subdir loop.
    stage_src = os.path.join(kit_build.DIST, app_id, 'source')
    stale_pack = os.path.join(stage_src, 'javascript', 'toolbar_icons.pack')
    if os.path.exists(stale_pack):
        os.remove(stale_pack)

    # Inject optional oapAppSettings.startUpGroups (e.g. [929] for mgu_driverec).
    groups = spec.get('startUpGroups')
    pkg_path = os.path.join(stage_src, 'package.json')
    if groups and os.path.isfile(pkg_path):
        with open(pkg_path, 'r', encoding='utf-8') as f:
            pkg = json.load(f)
        pkg.setdefault('oapAppSettings', {})['startUpGroups'] = [int(g) for g in groups]
        with open(pkg_path, 'w', encoding='utf-8', newline='\n') as f:
            json.dump(pkg, f, indent=2)
            f.write('\n')


def gz_header_free_with_resources(path):
    """Also copy toolbar_icons/*.png into stage/rhmiData/resources/ before packing .mgu."""
    app_id = _current_app_id[0]
    if app_id:
        res_src = os.path.join(kit_build.APPS, app_id, 'toolbar_icons')
        stage_res = os.path.join(kit_build.DIST, app_id, 'rhmiData', 'resources')
        if os.path.isdir(res_src) and os.path.isdir(stage_res):
            for fname in sorted(os.listdir(res_src)):
                if fname.endswith('.png'):
                    shutil.copy(os.path.join(res_src, fname), os.path.join(stage_res, fname))
    return _orig_gz_header_free(path)


kit_build.make_icon = make_icon_with_extras
kit_build.gz_header_free = gz_header_free_with_resources

if __name__ == '__main__':
    kit_build.main()
