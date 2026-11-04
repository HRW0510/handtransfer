"""Strict request bodies for the content operations already present in OpenAPI v1."""
from typing import Annotated, List, Optional

from pydantic import BaseModel, ConfigDict, Field, model_validator


class StrictModel(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)


class PatchModel(StrictModel):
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


class CoursePatch(PatchModel):
    title: str = Field(min_length=1)


class LessonWrite(StrictModel):
    title: str = Field(min_length=1)
    planned_minutes: int = Field(ge=1)


class LessonPatch(PatchModel):
    title: Optional[str] = Field(default=None, min_length=1)
    planned_minutes: Optional[int] = Field(default=None, ge=1)


class QuizStep(StrictModel):
    id: str = Field(min_length=1)
    text: str


PageId = Annotated[str, Field(min_length=1)]


class QuizWrite(StrictModel):
    title: str = Field(min_length=1)
    instruction: str
    content: str
    code: str
    steps: List[QuizStep]
    ppt_page_ids: List[PageId]


class QuizPatch(PatchModel):
    title: Optional[str] = Field(default=None, min_length=1)
    instruction: Optional[str] = None
    content: Optional[str] = None
    code: Optional[str] = None
    steps: Optional[List[QuizStep]] = None
    ppt_page_ids: Optional[List[PageId]] = None
