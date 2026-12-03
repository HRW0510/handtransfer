"""Read the approved OpenAPI contract without duplicating field definitions."""
import json
from datetime import datetime
from decimal import Decimal
from pathlib import Path

from jsonschema import Draft202012Validator, FormatChecker

from app.core.errors import Fault

SPEC = json.loads((Path(__file__).resolve().parents[3] /
                   'spec/openapi-v1.json').read_text(encoding='utf-8-sig'))
MAX_INTEGER = 9007199254740991


def wire(value):
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, Decimal):
        return float(value)
    if isinstance(value, int) and not isinstance(value, bool) and abs(value) > MAX_INTEGER:
        raise Fault(422, 'VALIDATION_ERROR')
    if isinstance(value, dict):
        return {key: wire(item) for key, item in value.items()}
    if isinstance(value, list):
        return [wire(item) for item in value]
    return value


def validate(name, value):
    schema = {'$ref': '#/components/schemas/' + name, 'components': SPEC['components']}
    if not Draft202012Validator(schema, format_checker=FormatChecker()).is_valid(wire(value)):
        raise Fault(422, 'VALIDATION_ERROR')
    return wire(value)


def entity(row):
    data = dict(row)
    return validate('Feedback', {
        key: data[key] for key in SPEC['components']['schemas']['Feedback']['properties']
        if key in data
    })
