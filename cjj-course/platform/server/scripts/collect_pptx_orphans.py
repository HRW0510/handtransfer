"""Remove expired unreferenced files from one configured development store."""
import argparse
import json

import psycopg

from app.core.config import Settings
from app.core.db import Database
from app.pptx.storage import collect_orphans


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', required=True)
    parser.add_argument('--grace-seconds', type=int, required=True)
    args = parser.parse_args()
    try:
        settings = Settings.from_env()
        removed = collect_orphans(Database(settings.database_url), settings,
                                  root=args.root, grace_seconds=args.grace_seconds)
    except (ValueError, OSError, psycopg.Error):
        parser.exit(1, 'PPTX collection failed. Check the development scope, grace period, and storage access.\n')
    print(json.dumps(removed))


if __name__ == '__main__':
    main()
