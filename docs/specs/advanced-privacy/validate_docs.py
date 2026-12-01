"""Validate this documentation bundle; does not execute product code or request URLs."""

from __future__ import annotations

import hashlib
import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import unquote, urlsplit


def anchors(markdown: str) -> set[str]:
    result: set[str] = set()
    seen: dict[str, int] = {}
    fence = None
    for line in markdown.splitlines():
        marker = re.match(r"^\s*(`{3,}|~{3,})", line)
        if marker:
            kind = marker.group(1)[0]
            fence = None if fence == kind else kind if fence is None else fence
            continue
        if fence is not None:
            continue
        match = re.match(r"^#{1,6}\s+(.+?)\s*#*\s*$", line)
        if match:
            text = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", match.group(1))
            slug = re.sub(r"[^\w\- ]", "", text.lower()).replace(" ", "-")
            count = seen.get(slug, 0)
            seen[slug] = count + 1
            result.add(slug if count == 0 else f"{slug}-{count}")
    return result


def main() -> int:
    root = Path(__file__).resolve().parent
    errors: list[str] = []
    files = sorted(root.rglob("*.md"))
    source_files = [path for path in files if path.name != "VALIDATION.md"]
    local_links = 0
    external_links: set[str] = set()
    immutable_github: set[str] = set()
    for lane in ("shielded", "network", "confidential"):
        for name in ("ENGINEERING.md", "DEVELOPMENT.md", "RESEARCH.md"):
            if not (root / lane / name).is_file():
                errors.append(f"missing lane deliverable: {lane}/{name}")
    for path in files:
        content = path.read_text(encoding="utf-8-sig")
        if re.search(r"^(?:<{7}|={7}|>{7})(?:\s|$)", content, re.MULTILINE):
            errors.append(f"conflict marker: {path.relative_to(root)}")
        fence = None
        for line in content.splitlines():
            marker = re.match(r"^\s*(`{3,}|~{3,})", line)
            if marker:
                kind = marker.group(1)[0]
                fence = None if fence == kind else kind if fence is None else fence
        if fence is not None:
            errors.append(f"unclosed code fence: {path.relative_to(root)}")
        for target in re.findall(r"(?<!!)\[[^\]]+\]\(([^)]+)\)", content):
            target = target.strip().removeprefix("<").removesuffix(">")
            parsed = urlsplit(target)
            if parsed.scheme or parsed.netloc:
                external_links.add(target)
                if parsed.netloc == "github.com" and re.search(
                    r"/(?:blob|tree|commit)/[0-9a-f]{40}(?:/|$)", parsed.path
                ):
                    immutable_github.add(target)
                continue
            local_links += 1
            destination = (path.parent / unquote(parsed.path)).resolve() if parsed.path else path
            if not destination.exists():
                errors.append(f"missing link {path.relative_to(root)} -> {target}")
            elif parsed.fragment and destination.suffix.lower() == ".md":
                headings = anchors(destination.read_text(encoding="utf-8-sig"))
                if unquote(parsed.fragment) not in headings:
                    errors.append(f"missing anchor {path.relative_to(root)} -> {target}")
    report = {
        "schema": "ghostpay.advanced-privacy-doc-validation/v1",
        "checked_at_utc": datetime.now(timezone.utc).isoformat(),
        "baseline": "0934ea094cb1db90293b74d2d1e9d9324e09a883",
        "markdown_files_checked": len(files),
        "local_links_checked": local_links,
        "distinct_external_links_recorded_not_fetched": len(external_links),
        "distinct_immutable_github_links": len(immutable_github),
        "errors": errors,
        "document_sha256": {
            path.relative_to(root).as_posix(): hashlib.sha256(path.read_bytes()).hexdigest()
            for path in source_files
        },
        "limits": [
            "Structural local-link/anchor/fence checks only; no external URL status validation.",
            "No runtime tests, upstream builds, benchmarks or cryptographic qualification.",
            "Validation.md excluded from digest map to avoid a recursive evidence hash.",
        ],
    }
    if len(sys.argv) == 3 and sys.argv[1] == "--report":
        output = Path(sys.argv[2]).resolve()
        if output.parent != root or output.name != "validation.json":
            raise ValueError("report must be the validation.json file in the documentation bundle")
        output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({key: value for key, value in report.items() if key != "document_sha256"}, indent=2))
    return 1 if errors else 0


if __name__ == "__main__":
    raise SystemExit(main())
