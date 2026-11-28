"""SignCore host API. Run this instead of mock_t2s.py to serve both contracts."""
import argparse
import hashlib
import json
import logging
import re
import sqlite3
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

import mock_t2s as legacy
from bridge import MmsBridge, MmsError

PREFIX = '/api/sign/v1'
CONTENT = re.compile(r'/content/([0-9a-f]{64})(/status)?$')


class Problem(Exception):
    def __init__(self, status, code, message):
        super().__init__(message)
        self.status, self.code = status, code


def invalid(message):
    raise Problem(400, 'INVALID_TEXT', message)


def host_segments(text, scene):
    segments = legacy.translate(text, scene, 6.0)['segments']
    if scene != 'pm':
        return segments
    # The two hosts share greetings. A recognized PM term always keeps its own meaning.
    common = [term for term in legacy.load_vocab('course') if term['gloss'] in
              {'HELLO', 'THANKS', 'GOODBYE', 'SORRY', 'NEVER_MIND', 'YOURE_WELCOME'}]
    result = []
    for segment in segments:
        if segment.get('reason') == 'not_in_vocab':
            parts = legacy.match_terms(segment['text'], common, 'course')
            if any(part['mode'] == 'sign' for part in parts):
                result.extend(parts)
                continue
        result.append(segment)
    return result


def generate(req, bridge):
    if not isinstance(req, dict):
        invalid('请求必须是 JSON 对象')
    text = req.get('text')
    if not isinstance(text, str) or not 1 <= len(text.strip()) <= 2000:
        invalid('text 需要 1 至 2000 个字符，不能全为空白')
    text = text.strip()
    ctx = req.get('context')
    if not isinstance(ctx, dict) or ctx.get('source') not in ('course', 'delivery'):
        invalid('context.source 应为 course 或 delivery')
    scene = 'course' if ctx['source'] == 'course' else 'pm'
    options = req.get('options', {})
    if not isinstance(options, dict) or any(k not in ('subtitle', 'autoplay') or type(v) is not bool for k,v in options.items()):
        invalid('options 仅接受布尔值 subtitle 和 autoplay')
    segments = host_segments(text, scene)
    if not segments:
        invalid('没有可处理的文本片段')
    try:
        animation = bridge.realize(segments)
    except MmsError as exc:
        unavailable = exc.code == 'mms_unavailable'
        raise Problem(503 if unavailable else 502, 'ASSET_NOT_FOUND' if unavailable else 'GENERATION_FAILED', str(exc)) from exc
    cues, warnings = [], []
    for row in animation['rows']:
        if row['seg'] is None:
            continue
        cue = {k:row[k] for k in ('seg','start_frame','end_frame','role','gloss')}
        cue['text'] = segments[row['seg']]['text']
        cues.append(cue)
        if row['role'] == 'missing':
            warnings.append({'code':'UNSUPPORTED_GLOSS','seg':row['seg'],'text':cue['text'],'reason':row['reason']})
    data = dict(status='ready', source=ctx['source'], original_text=text,
                coverage='empty' if len(warnings)==len(cues) else 'partial' if warnings else 'full',
                subtitle={'enabled':options.get('subtitle',True),'segments':cues}, autoplay=options.get('autoplay',False),
                player=dict(engine='MMS-Player', avatar='Gloria', asset_url=animation['url'], mms_url=animation['mms_url'],
                            character_url='/mms-character/gloria.glb', **{k:animation[k] for k in ('rows','fps','frame_start','frame_count','seconds')}),
                warnings=warnings)
    data['content_id'] = hashlib.sha256(json.dumps(data,ensure_ascii=False,sort_keys=True).encode()).hexdigest()
    return data


class Handler(legacy.Handler):
    def api(self, method, route):
        try:
            code, payload = self.dispatch(method, route)
        except Problem as exc:
            return self._json(exc.status, {'success':False,'data':None,'error':{'code':exc.code,'message':str(exc)}})
        except Exception:
            logging.exception('Sign API failed')
            return self._json(500, {'success':False,'data':None,'error':{'code':'INTERNAL_ERROR','message':'服务内部错误，请检查服务端日志'}})
        self._json(code, {'success':True,'data':payload,'error':None})

    def dispatch(self, method, route):
        bridge = self.server.bridge
        if method == 'GET' and route == '/health':
            st = bridge.status()
            problems = list(st['problems'])
            for rel in ('three.module.min.js','addons/loaders/GLTFLoader.js'):
                if not (bridge.three_dir / rel).is_file():
                    problems.append('缺少 Three.js 文件 '+rel)
            if problems:
                raise Problem(503,'ASSET_NOT_FOUND','；'.join(problems))
            return 200, {'available':True,'glosses':len(st['glosses'])}
        if method == 'POST' and route == '/generate':
            if self.headers.get_content_type() != 'application/json':
                invalid('请发送 application/json')
            try:
                size = int(self.headers.get('Content-Length','0'))
                if not 0 < size <= 65536:
                    invalid('请求体为空或超过 64 KiB')
                req = json.loads(self.rfile.read(size).decode('utf-8'))
            except (ValueError, RecursionError):
                invalid('请求体必须是 UTF-8 JSON')
            data = generate(req, bridge)
            with sqlite3.connect(self.server.catalog) as db:
                db.execute('INSERT OR IGNORE INTO content VALUES (?,?)',(data['content_id'],json.dumps(data,ensure_ascii=False)))
            return 200, data
        match = CONTENT.fullmatch(route)
        if method == 'GET' and match:
            with sqlite3.connect(self.server.catalog) as db:
                row = db.execute('SELECT manifest FROM content WHERE id=?',(match[1],)).fetchone()
            if row:
                data = json.loads(row[0]); player = data['player']
                if not bridge.character_glb or any(not (bridge.out_dir / Path(player[k]).name).is_file() for k in ('asset_url','mms_url')):
                    raise Problem(503,'ASSET_NOT_FOUND','内容资源缺失，请检查服务资产并重新生成')
                return 200, ({k:data[k] for k in ('content_id','status','coverage')} if match[2] else data)
        raise Problem(404,'CONTENT_NOT_FOUND','找不到该内容或接口，请检查服务地址、内容 ID 和缓存目录')

    def do_GET(self):
        path = urlsplit(self.path).path
        if path.startswith(PREFIX+'/'):
            return self.api('GET', path[len(PREFIX):])
        super().do_GET()

    def do_POST(self):
        path = urlsplit(self.path).path
        if path.startswith(PREFIX+'/'):
            return self.api('POST', path[len(PREFIX):])
        super().do_POST()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', default=18260, type=int)
    for name in ('blender-exe','mms-player-dir','mms-dict-dir'):
        parser.add_argument('--'+name)
    parser.add_argument('--state-dir', required=True, type=Path)
    args = parser.parse_args()
    state = args.state_dir.resolve()
    state.mkdir(parents=True,exist_ok=True)
    catalog = state/'content.sqlite3'
    with sqlite3.connect(catalog) as db:
        db.execute('CREATE TABLE IF NOT EXISTS content(id TEXT PRIMARY KEY, manifest TEXT NOT NULL)')
    bridge = MmsBridge(args.blender_exe,args.mms_player_dir,args.mms_dict_dir,state/'animations')
    legacy.BRIDGE = bridge
    with ThreadingHTTPServer((args.host,args.port), Handler) as server:
        server.bridge, server.catalog = bridge, catalog
        server.serve_forever()


if __name__ == '__main__':
    main()


