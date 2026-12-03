"""Read the approved contract without duplicating its JSON field definitions."""
import json
from pathlib import Path
from datetime import datetime
from decimal import Decimal
from jsonschema import Draft202012Validator, FormatChecker
from app.core.errors import Fault

SPEC = json.loads((Path(__file__).resolve().parents[3] / 'spec/openapi-v1.json').read_text(encoding='utf-8-sig'))
MAX_INTEGER = 9007199254740991


def wire(value):
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, Decimal):
        return float(value)
    if isinstance(value, int) and not isinstance(value, bool) and abs(value) > MAX_INTEGER:
        raise Fault(422, 'VALIDATION_ERROR')
    if isinstance(value, dict):
        return {k: wire(v) for k, v in value.items()}
    if isinstance(value, list):
        return [wire(v) for v in value]
    return value


def validate(name, value):
    schema = {'$ref': '#/components/schemas/' + name, 'components': SPEC['components']}
    if not Draft202012Validator(schema, format_checker=FormatChecker()).is_valid(wire(value)):
        raise Fault(422, 'VALIDATION_ERROR')
    return wire(value)


def entity(name, row, **extra):
    data = dict(row, **extra)
    return validate(name, {k: data[k] for k in SPEC['components']['schemas'][name]['properties'] if k in data})
