"""Shared constants for the conventional-commit CI checks.

Copied from the sibling repositories' ci/constants.py (identical in the seven
siblings that have a ci/ package; originally adapted from
github.com/matthew-dresden/prose-style). Only what the
two modules in this package use is kept: the version-bearing file list and the
conventional-commit parsing tables. The release pipeline unit re-adds what it
needs (release commit prefix, changelog sections, tag prefix), with tests.
"""

import re

# Version files managed exclusively by the release pipeline
VERSION_FILE_PATHS = ("package.json",)

# Conventional commit parsing
CONVENTIONAL_COMMIT_PATTERN = re.compile(
    r"^(feat|fix|chore|docs|style|refactor|test|perf|build|ci|revert|release|meta|module)"
    r"(\([a-zA-Z0-9_/-]+\))?(!)?:\s(.+)$"
)
MINOR_TYPES = frozenset(
    {"feat", "perf", "build", "ci", "revert", "release", "meta", "module"}
)
PATCH_TYPES = frozenset({"fix", "chore", "docs", "style", "refactor", "test"})
