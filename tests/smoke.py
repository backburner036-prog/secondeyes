"""Repository smoke check: key files exist and are non-empty."""
import os, sys

FILES = ['README.md', 'AGENTS.md', 'FAQ.md', 'CHANGELOG.md']

def main():
    missing = [f for f in FILES if not (os.path.isfile(f) and os.path.getsize(f) > 0)]
    if missing:
        print("missing/empty:", ", ".join(missing)); return 1
    print("smoke ok:", ", ".join(FILES)); return 0

if __name__ == "__main__":
    sys.exit(main())
