import uvicorn
from app.core.config import Settings

if __name__ == '__main__':
    settings = Settings.from_env()
    uvicorn.run('app.main:create_application', factory=True, host='127.0.0.1', port=settings.port)
