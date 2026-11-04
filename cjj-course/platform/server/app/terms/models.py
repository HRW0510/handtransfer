"""Strict OpenAPI request bodies for versioned terms and professional review."""
from typing import List, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, model_validator


MAX_SAFE_INTEGER = 9007199254740991


class StrictModel(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)


class Source(StrictModel):
    ppt_page_id: str = Field(min_length=1)
    deck_version: int = Field(ge=1, le=MAX_SAFE_INTEGER)
    region_id: str = Field(min_length=1)
    quote: str


class TermWrite(StrictModel):
    name: str = Field(min_length=1)
    english: str
    code: str
    aliases: List[str]
    explanation: str
    sources: List[Source]


class TermPatch(StrictModel):
    name: Optional[str] = Field(default=None, min_length=1)
    english: Optional[str] = None
    code: Optional[str] = None
    aliases: Optional[List[str]] = None
    explanation: Optional[str] = None
    sources: Optional[List[Source]] = None
    inclusion: Optional[Literal['candidate', 'included', 'ignored']] = None

    @model_validator(mode='before')
    @classmethod
    def reject_explicit_null(cls, value):
        if isinstance(value, dict) and any(item is None for item in value.values()):
            raise ValueError('PATCH properties are not nullable')
        return value

    @model_validator(mode='after')
    def not_empty(self):
        if not self.model_fields_set:
            raise ValueError('at least one property is required')
        return self


class Review(StrictModel):
    decision: Literal['confirmed', 'rejected']
