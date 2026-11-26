#!/usr/bin/env python3
"""Licence audit for everything that goes into a released dataset or model (operator rule 2026-11-25: our datasets and our model are Apache-2.0).

    python3 -m scripts.ui_eval.licence_audit SOURCES.json [--out audit.json] [--md audit.md]

SOURCES.json is `{"sources": [{"id": str, "kind": "dataset"|"model"|"local", "license": str?, "why": str?}]}`. For a Hugging Face source the licence is read
from the Hub metadata (nothing is downloaded) and `license` may be omitted; a `local` source (our own captures, anything not on the Hub) must DECLARE its
licence, and one that declares none is `unknown`. Each source gets a class:

  apache-2.0            the licence is Apache-2.0: fine to train on and to ship inside an Apache-2.0 release
  permissive-notice     MIT / BSD / ISC / CC0 / Unlicense: compatible, but the notice must travel with the data (listed in the release NOTICE)
  blocked               a non-commercial, share-alike, copyleft or no-derivatives licence: not usable in an Apache-2.0 release
  unknown               no licence found: not usable until someone reads the card and declares it

`release_ok` is true only when no source is blocked or unknown. `strict_apache` is true when every source is Apache-2.0 itself. This audits what the
metadata SAYS; it is not legal advice, and it cannot see that a dataset's screenshots show someone else's software or personal data (a separate review).
"""
from __future__ import annotations

import argparse
import json
import sys
import urllib.request
from collections.abc import Callable
from pathlib import Path
from typing import Any

from scripts.ui_eval import hf_inspect as hf

PERMISSIVE = {"mit", "bsd-2-clause", "bsd-3-clause", "isc", "unlicense", "cc0-1.0", "zlib"}
BLOCKED_MARKERS = ("-nc", "-sa", "-nd", "gpl", "agpl", "lgpl", "research", "non-commercial", "openrail", "llama", "gemma")


def classify(licence: str | None) -> str:
    if not licence:
        return "unknown"
    name = licence.strip().lower()
    if name == "apache-2.0":
        return "apache-2.0"
    if name in PERMISSIVE:
        return "permissive-notice"
    if any(marker in name for marker in BLOCKED_MARKERS):
        return "blocked"
    return "unknown"  # an unfamiliar licence is read by a person before it is allowed


def fetch_hub_licence(repo_id: str, kind: str) -> tuple[str | None, str | None]:
    with urllib.request.urlopen(hf.api_url(repo_id, kind), timeout=30) as response:  # noqa: S310 - fixed https host
        doc = json.loads(response.read())
    summary = hf.summarize(doc)
    return summary["license"], (str(summary["gated"]) if summary["gated"] else None)


def audit(sources: list[dict[str, Any]], fetch: Callable[[str, str], tuple[str | None, str | None]] = fetch_hub_licence) -> dict[str, Any]:
    rows = []
    for source in sources:
        licence, gated = source.get("license"), None
        if source["kind"] != "local" and not licence:
            licence, gated = fetch(source["id"], source["kind"])
        klass = "blocked" if gated else classify(licence)
        rows.append({"id": source["id"], "kind": source["kind"], "license": licence, "class": klass, "gated": gated, "why": source.get("why", "")})
    return {
        "release_ok": all(r["class"] in ("apache-2.0", "permissive-notice") for r in rows),
        "strict_apache": all(r["class"] == "apache-2.0" for r in rows),
        "sources": rows,
    }


def render(result: dict[str, Any]) -> str:
    lines = [f"# Licence audit (release_ok={result['release_ok']}, strict_apache={result['strict_apache']})", "", "| source | kind | licence | class | note |", "| --- | --- | --- | --- | --- |"]
    for r in result["sources"]:
        lines.append(f"| {r['id']} | {r['kind']} | {r['license'] or '-'} | {r['class']}{' (gated)' if r['gated'] else ''} | {r['why']} |")
    notice = [r["id"] for r in result["sources"] if r["class"] == "permissive-notice"]
    if notice:
        lines += ["", "NOTICE must carry the original licence text and attribution for: " + ", ".join(notice)]
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("sources")
    parser.add_argument("--out")
    parser.add_argument("--md")
    args = parser.parse_args(argv)
    try:
        result = audit(json.loads(Path(args.sources).read_text())["sources"])
    except (OSError, ValueError, KeyError) as exc:
        print(f"licence_audit: {exc}", file=sys.stderr)
        return 2
    if args.out:
        Path(args.out).write_text(json.dumps(result, indent=1))
    if args.md:
        Path(args.md).write_text(render(result))
    print(render(result))
    return 0 if result["release_ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
