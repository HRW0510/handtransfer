"""Offline checks for 010B drafts. Never connects to a database or changes fixtures.
Run: python -B platform/spec/validate_spec.py
Requires installed jsonschema (tested 4.x); no network resolution is allowed.
"""
import copy
import importlib.util
import json
import re
from pathlib import Path
from jsonschema import Draft202012Validator, FormatChecker

ROOT = Path(__file__).resolve().parents[1]
HERE = Path(__file__).resolve().parent

def read(p):
    return json.loads(p.read_text(encoding='utf-8-sig'))

api = read(HERE / 'openapi-v1.json')
schema = read(HERE / 'events-v1.schema.json')
fixture = read(ROOT / 'docs/fixtures/classroom-v0.1.json')

def walk(x):
    if isinstance(x, dict):
        yield x
        for v in x.values():
            yield from walk(v)
    elif isinstance(x, list):
        for v in x:
            yield from walk(v)

def resolve(doc, pointer):
    assert pointer.startswith('#/'), 'Only local refs allowed: ' + pointer
    value = doc
    for part in pointer[2:].split('/'):
        value = value[part.replace('~1', '/').replace('~0', '~')]
    return value

refs = 0
for doc in (api, schema):
    for node in walk(doc):
        if '$ref' in node:
            resolve(doc, node['$ref'])
            refs += 1
Draft202012Validator.check_schema(schema)
for name, sub in api['components']['schemas'].items():
    Draft202012Validator.check_schema(sub)
print(f'PASS JSON parse, {refs} local refs, Draft2020-12 metaschema checks')

ops = []
assert api['openapi'] == '3.1.0' and api['security'] == [{'session': []}]
for path, item in api['paths'].items():
    assert 'freeze' not in path and 'simulate' not in path
    for method, op in item.items():
        assert method in ('get', 'post', 'patch')
        ops.append(op['operationId'])
        params = [resolve(api, p['$ref']) if '$ref' in p else p for p in op['parameters']]
        assert set(re.findall(r'{([^}]+)}', path)) == {p['name'] for p in params if p['in'] == 'path'}
        assert all(p['required'] for p in params if p['in'] == 'path')
        assert len({(p['name'], p['in']) for p in params}) == len(params)
        assert op['x-permission'] and op['x-version-target']
        common = ('400', '401', '404', '503')
        codes = {
            'publishPageImages': common + ('403', '409', '413', '415', '422'),
            'getFrozenPageImage': common,
        }.get(op['operationId'], common + ('403', '409', '422', '428'))
        for code in codes:
            assert op['responses'][code]['$ref'] == '#/components/responses/Error'
        success = [(k, v) for k, v in op['responses'].items() if k.startswith('2')]
        assert len(success) == 1
        content = success[0][1]['content']
        if op['operationId'] == 'getFrozenPageImage':
            assert content['image/png']['schema'] == {'type': 'string', 'format': 'binary'}
            assert success[0][1]['headers']['Cache-Control']['schema']['const'] == 'private, no-store'
        else:
            assert content['application/json']['schema']['$ref']
        if method != 'get':
            headers = {p['name'] for p in params if p['in'] == 'header'}
            if op['operationId'] == 'publishPageImages':
                assert headers == {'X-CSRF-Token'}
                archive = op['requestBody']['content']['application/zip']
                assert archive['schema'] == {'type': 'string', 'format': 'binary'}
                assert archive['x-manifest-schema']['$ref'] == '#/components/schemas/PageImageManifest'
            else:
                assert {'If-Match', 'Idempotency-Key', 'X-CSRF-Token'} <= headers
            assert op['requestBody']['required']
assert len(ops) == len(set(ops))
print(f'PASS {len(ops)} operationIds unique, path parameters, ACL/version annotations, body/response/error/header coverage')
try:
    from openapi_spec_validator import validate
except ImportError:
    print('NOT RUN full OpenAPI specification validation (openapi_spec_validator not installed); above are explicit structural/semantic subset checks')
else:
    validate(api)
    print('PASS full OpenAPI specification validation')

checker = FormatChecker()
validator = Draft202012Validator(schema, format_checker=checker)
def validate_entity(name, data):
    sub = {'$ref': '#/components/schemas/' + name, 'components': api['components']}
    Draft202012Validator(sub, format_checker=checker).validate(data)

count = 0
for key in ('events', 'sign_failure_events'):
    for event in fixture[key]:
        validator.validate(event)
        assert type(event['seq']) is int and event['seq'] > 0 and event['seq'] == event['version']
        count += 1
for scene in fixture['scenes']:
    s = scene['snapshot']
    validate_entity('Snapshot', s)
    assert s['version'] == s['last_seq']
    validator.validate(dict(event_id='transport-' + scene['id'], classroom_id=s['classroom_id'], seq=s['last_seq'], version=s['version'], occurred_at=s['server_time'], type='classroom_snapshot', payload=s))
mapping = {'courses': 'Course', 'lessons': 'Lesson', 'ppt_pages': 'Page', 'terms': 'Term', 'term_packs': 'TermPack', 'quizzes': 'Quiz', 'publications': 'Publication', 'captions': 'Caption', 'feedback': 'Feedback', 'classrooms': 'Classroom'}
entities = 0
for key, name in mapping.items():
    for value in fixture['entities'][key]:
        validate_entity(name, value)
        entities += 1
print(f'PASS fixture {count} business events, {len(fixture["scenes"])} snapshots/transport snapshots, {entities} entities; structural differences: 0')
print('INFO users/memberships fixture are intentionally minimal mock identities; production identity policy is not inferred or validated from them')

bad = []
e = fixture['events'][0]
for edit in ('usage', 'type', 'seq', 'payload', 'time'):
    b = copy.deepcopy(e)
    if edit == 'usage': del b['payload']['term_usage']
    elif edit == 'type': b['type'] = 'quiz_scored'
    elif edit == 'seq': b['seq'] = True
    elif edit == 'payload': b['payload']['undeclared'] = 'x'
    else: b['occurred_at'] = 'yesterday'
    assert not validator.is_valid(b), edit
    bad.append(edit)
print(f'PASS {len(bad)} negative event cases (missing usage, unknown event, bool seq, extra payload, bad timestamp)')

# Cross-event behavior is tested with the existing read-only reducer, not inferred
# from JSON Schema. Mainline and sign-failure branches must stay isolated.
spec = importlib.util.spec_from_file_location('mock_reducer_010b', ROOT / 'mock/reducer.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
scenes = {s['id']: s['snapshot'] for s in fixture['scenes']}
event_map = {e['event_id']: e for e in fixture['events']}
for delivery in fixture['deliveries']:
    initial = next(s for s in scenes.values() if s['classroom_id'] == 'class-demo' and s['last_seq'] == delivery['initial_seq'])
    consumer = module.Consumer(initial)
    for eid in delivery['event_ids']:
        consumer.receive(event_map[eid], 1)
    if 'recover_snapshot_scene' in delivery:
        assert consumer.needs_snapshot
        consumer.snapshot(scenes[delivery['recover_snapshot_scene']], 1)
    assert consumer.state['last_seq'] == delivery['expected_last_seq']
    page = 'B' if consumer.state['status'] == 'live' and consumer.state['active_quiz_id'] else 'A'
    assert page == delivery['expected_page'] and not consumer.needs_snapshot
consumer = module.Consumer(scenes['not_started'])
consumer.receive(e, 1)
conflict = dict(e, event_id='conflicting-id')
consumer.receive(conflict, 1)
consumer.receive(fixture['events'][1], 1)
assert consumer.needs_snapshot and consumer.state['last_seq'] == 1
consumer.snapshot(consumer.state, 1)
assert not consumer.needs_snapshot
print('PASS 3 delivery scenarios and persistent conflict blocking/equal-cursor snapshot recovery using existing reducer')
print('NOT RUN SQL execution, database constraints/concurrency, production REST/WS, auth, real adapters or capacity')
