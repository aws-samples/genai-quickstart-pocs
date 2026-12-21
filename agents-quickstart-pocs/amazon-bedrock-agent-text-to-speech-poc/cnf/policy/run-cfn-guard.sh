#!/bin/bash
# Policy-as-code check for the text-to-speech EC2 template (offline, no AWS calls).
#
# Usage: run-cfn-guard.sh <cfn-guard binary> <aws-guard-rules-registry checkout>
#
# Runs the template against
#   1. the AWS Guard Rules Registry "wa-Security-Pillar" rule set, and
#   2. the repo-local rules in ec2-streamlit.guard (self-tested with
#      `cfn-guard test` against ec2-streamlit-tests.yaml).
# A FAIL is accepted only if "<template> <RULE>" is listed in accepted-findings.txt
# together with the reason. Any other FAIL, or a failing rule self-test, fails the run.
set -euo pipefail

GUARD=${1:?path to cfn-guard}
REGISTRY=${2:?path to aws-guard-rules-registry checkout}
HERE=$(cd "$(dirname "$0")" && pwd)
TEMPLATE="$HERE/../ec2-streamlit-termplate.yaml"

RULES=()
while IFS= read -r f; do RULES+=(-r "$REGISTRY/$f"); done < <(
  python3 -c '
import json, sys
for m in json.load(open(sys.argv[1]))["mappings"]:
    print(m["guardFilePath"])' "$REGISTRY/mappings/rule_set_wa-Security-Pillar.json")
RULES+=(-r "$HERE/ec2-streamlit.guard")

echo "=== rule self-tests ==="
"$GUARD" test -r "$HERE/ec2-streamlit.guard" -t "$HERE/ec2-streamlit-tests.yaml"

OUT=$(mktemp)
trap 'rm -f "$OUT"' EXIT
echo "=== $(basename "$TEMPLATE") ===" | tee -a "$OUT"
# cfn-guard exits non-zero when any rule fails; the result lines are judged below.
"$GUARD" validate -d "$TEMPLATE" "${RULES[@]}" --show-summary all --output-format single-line-summary | tee -a "$OUT" || true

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
for t, r in sorted(accepted - set(fails)):
    print(f"note: {t} {r} is in accepted-findings.txt but no longer fails")
sys.exit(1 if new else 0)
PY
