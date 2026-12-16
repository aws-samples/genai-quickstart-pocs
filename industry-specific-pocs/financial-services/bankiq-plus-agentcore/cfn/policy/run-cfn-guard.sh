#!/bin/bash
# Policy-as-code check for the BankIQ+ CloudFormation templates (offline, no AWS calls).
#
# Usage: run-cfn-guard.sh <cfn-guard binary> <aws-guard-rules-registry checkout>
#
# Runs every template in cfn/templates against
#   1. the AWS Guard Rules Registry "wa-Security-Pillar" rule set, and
#   2. the repo-local rules in origin-protection.guard (self-tested with
#      `cfn-guard test` against origin-protection-tests.yaml).
# A FAIL is accepted only if "<template> <RULE>" is listed in accepted-findings.txt
# together with the reason. Any other FAIL, or a failing rule self-test, fails the run.
# The CI workflow pins the cfn-guard release and the registry commit.
set -euo pipefail

GUARD=${1:?path to cfn-guard}
REGISTRY=${2:?path to aws-guard-rules-registry checkout}
HERE=$(cd "$(dirname "$0")" && pwd)
TEMPLATES="$HERE/../templates"

RULES=()
while IFS= read -r f; do RULES+=(-r "$REGISTRY/$f"); done < <(
  python3 -c '
import json, sys
for m in json.load(open(sys.argv[1]))["mappings"]:
    print(m["guardFilePath"])' "$REGISTRY/mappings/rule_set_wa-Security-Pillar.json")
RULES+=(-r "$HERE/origin-protection.guard")

echo "=== rule self-tests ==="
"$GUARD" test -r "$HERE/origin-protection.guard" -t "$HERE/origin-protection-tests.yaml"

OUT=$(mktemp)
trap 'rm -f "$OUT"' EXIT
for t in "$TEMPLATES"/*.yaml; do
  echo "=== $(basename "$t") ===" | tee -a "$OUT"
  # cfn-guard exits non-zero when any rule fails; the result lines are judged below.
  "$GUARD" validate -d "$t" "${RULES[@]}" --show-summary all --output-format single-line-summary | tee -a "$OUT" || true
done

python3 - "$OUT" "$HERE/accepted-findings.txt" <<'PY'
import re, sys
tpl = None
fails, passes, skips = [], 0, 0
for line in open(sys.argv[1]):
    m = re.match(r'^=== (.*) ===', line)
    if m:
        tpl = m.group(1)
        continue
    m = re.match(r'^\S+\.guard/(\S+)\s+(PASS|FAIL|SKIP)\s*$', line)
    if m:
        if m.group(2) == 'FAIL':
            fails.append((tpl, m.group(1)))
        elif m.group(2) == 'PASS':
            passes += 1
        else:
            skips += 1
accepted = set()
for line in open(sys.argv[2]):
    line = line.split('#', 1)[0].split()
    if len(line) == 2:
        accepted.add(tuple(line))
new = [f for f in fails if f not in accepted]
print(f"\ncfn-guard summary: {passes} PASS, {skips} SKIP, {len(fails)} FAIL "
      f"({len(fails) - len(new)} accepted in accepted-findings.txt, {len(new)} new)")
for t, r in new:
    print(f"NEW FAIL: {t} {r}")
stale = accepted - set(fails)
for t, r in sorted(stale):
    print(f"note: {t} {r} is in accepted-findings.txt but no longer fails")
sys.exit(1 if new else 0)
PY
