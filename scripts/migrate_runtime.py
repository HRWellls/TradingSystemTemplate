"""Copy a legacy config and snapshot to a new private runtime directory."""

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from trading_system.configuration import validate_config, versioned_config
from trading_system.config_editor import _replace_bytes
from trading_system.repositories.snapshots import migrate_snapshot_schema


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="包含旧配置和快照的目录")
    parser.add_argument("destination", type=Path, help="新运行目录")
    args = parser.parse_args()
    raw = json.loads((args.source / "config.json").read_text(encoding="utf-8"))
    config = versioned_config(raw)
    snapshot = json.loads((args.source / "portfolio-snapshot.json").read_text(encoding="utf-8"))
    snapshot = migrate_snapshot_schema(snapshot, validate_config(raw)[0])
    snapshot["schemaVersion"] = 1
    args.destination.mkdir(mode=0o700, parents=True)
    written = []
    try:
        for name, data in (("config.json", config), ("portfolio-snapshot.json", snapshot)):
            file = args.destination / name
            _replace_bytes(file, (json.dumps(data, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode())
            written.append(file)
    except Exception:
        for file in written:
            file.unlink()
        args.destination.rmdir()
        raise
    print(f"已创建运行目录 {args.destination}")


if __name__ == "__main__":
    main()
