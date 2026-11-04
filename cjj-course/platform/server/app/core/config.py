import os
from dataclasses import dataclass


@dataclass(frozen=True)
class Settings:
    environment: str = 'production'
    dev_identity: bool = False
    database_url: str = ''
    port: int = 8010

    def __post_init__(self):
        if self.environment not in ('development', 'test', 'production'):
            raise ValueError('Invalid environment')
        if self.dev_identity and self.environment != 'development':
            raise ValueError('Fictional identity requires explicit development environment')

    @classmethod
    def from_env(cls):
        flag = os.getenv('CLASSROOM_DEV_IDENTITY', 'false')
        if flag not in ('true', 'false'):
            raise ValueError('CLASSROOM_DEV_IDENTITY must be true or false')
        return cls(os.getenv('CLASSROOM_ENV', 'production'), flag == 'true',
                   os.getenv('CLASSROOM_DATABASE_URL', ''), int(os.getenv('CLASSROOM_PORT', '8010')))
