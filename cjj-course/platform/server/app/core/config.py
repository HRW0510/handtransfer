import os
from dataclasses import dataclass


@dataclass(frozen=True)
class Settings:
    environment: str = 'production'
    dev_identity: bool = False
    database_url: str = ''
    port: int = 8010
    pptx_storage_root: str = ''
    pptx_max_file_bytes: int = 40 * 1024 * 1024
    pptx_max_body_bytes: int = 41 * 1024 * 1024
    pptx_max_parts: int = 1
    pptx_max_part_header_bytes: int = 8 * 1024
    pptx_receive_seconds: int = 30
    dev_caption_ingest: bool = False

    def __post_init__(self):
        if self.environment not in ('development', 'test', 'production'):
            raise ValueError('Invalid environment')
        if self.dev_identity and self.environment != 'development':
            raise ValueError('Fictional identity requires explicit development environment')
        if (self.pptx_max_parts not in (0, 1) or
                min(self.pptx_max_file_bytes, self.pptx_max_body_bytes,
                    self.pptx_max_part_header_bytes, self.pptx_receive_seconds) < 1):
            raise ValueError('Invalid PPTX receive limits')

    @classmethod
    def from_env(cls):
        flag = os.getenv('CLASSROOM_DEV_IDENTITY', 'false')
        if flag not in ('true', 'false'):
            raise ValueError('CLASSROOM_DEV_IDENTITY must be true or false')
        caption_flag = os.getenv('CLASSROOM_DEV_CAPTION_INGEST', 'false')
        if caption_flag not in ('true', 'false'):
            raise ValueError('CLASSROOM_DEV_CAPTION_INGEST must be true or false')
        return cls(os.getenv('CLASSROOM_ENV', 'production'), flag == 'true',
                   os.getenv('CLASSROOM_DATABASE_URL', ''), int(os.getenv('CLASSROOM_PORT', '8010')),
                   pptx_storage_root=os.getenv('CLASSROOM_PPTX_STORAGE_ROOT', ''),
                   dev_caption_ingest=caption_flag == 'true',
                   **{field: int(os.getenv('CLASSROOM_' + field.upper(), str(cls.__dataclass_fields__[field].default)))
                      for field in ('pptx_max_file_bytes', 'pptx_max_body_bytes', 'pptx_max_parts',
                                    'pptx_max_part_header_bytes', 'pptx_receive_seconds')})
