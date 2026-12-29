"""Replay the archived model answers offline. No provider, credentials or database."""
import argparse
from collections import Counter
import csv
import hashlib
import json
from pathlib import Path
import re
import subprocess

ROOT = Path(__file__).resolve().parents[1]
EXPECTED_CAUSES = dict(O=236, A=181, L=163, P=137, M=122, K=61, H=59, G=54, B=4)
# Independent labels from the archive, not the output of the router.
OPPOSITES = {"关门": {"开门", "开门动作"}, "关": {"打开盒子"}, "打开": {"关盒", "关闭盒子"}}
RISK_TARGETS = set(OPPOSITES) | {"不舒服", "我很热", "帮忙", "调亮", "调暗"}
# Entire archive strata, selected from the source, independent of routing output.
STATE_TARGETS = {"解锁", "开启", "关掉", "关闭", "拿掉盖子", "解开纽扣", "解开束缚",
                 "解开安全带", "切换开关", "打开计算机文件夹"}
# A second, explicit sample of original medical, symptom and care-role labels.
# No category hint is available at the HTTP text-only entry point.
CARE_IDS = set(("G06-053 G06-063 G11-067 G11-082 G12-030 G13-030 G14-004 G14-032 G14-057 G17-056 "
                "G21-056 G22-016 G23-032 G25-098 G26-071 G29-067 G30-061 G32-052 G35-082 G37-016").split())
NEGATIVE_IDS = {"G01-008", "G01-037", "G04-072"}
NODE = """
const fs = require('node:fs');
const { routePictogram } = require('./api/helpers/pictogramRouting');
const { evaluateBlindIconicityGuesses } = require('./api/helpers/pictogramIconicityGate');
const rows = JSON.parse(fs.readFileSync(0, 'utf8'));
const output = rows.map(({label, guess, reviewedLabel}) => {
  const route = routePictogram({label});
  const guarded = routePictogram({label, libraryStatus: 'missing', reviewedLabel});
  const verdict = evaluateBlindIconicityGuesses({targetLabel:label, guesses:[guess]});
  return { ...route, guarded: guarded.recommendation, allowedAfterMiss: guarded.allowSingleImage,
           reversal: !verdict.passed && verdict.reason === 'opposite_action' };
});
process.stdout.write(JSON.stringify(output));
"""


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def require(condition, message):
    if not condition:
        raise ValueError(message)


def replay(taxonomy, blind):
    rows = []
    archive = {}
    for line in taxonomy.read_text(encoding="utf-8-sig").splitlines():
        if not re.match(r"^\|G\d{2}-\d{3}\|", line):
            continue
        _, key, cause, card, original, guess, current, _, _ = line.split("|")
        require(key not in archive, "Repeated taxonomy ID")
        archive[key] = (original, guess, cause)
        rows.append(dict(key=key, label=original, reviewedLabel=current, guess=guess))
    require(len(archive) == 1017 and Counter(v[2] for v in archive.values()) == EXPECTED_CAUSES,
            "Unexpected archive version or incomplete ledger")
    samples = json.loads((ROOT / "test/fixtures/aac-routing-history.json").read_text(encoding="utf-8"))["rows"]
    for key, label, first, _, _ in samples:
        original, guess, _ = archive[key]
        require(label in original.split("、") and first == guess, "Source mismatch " + key)
        rows.append(dict(key=key, label=label, guess=first))
    require(len(set(x[0] for x in samples)) == len(samples) == 32, "Sample IDs are not unique")
    with blind.open(encoding="utf-8-sig", newline="") as stream:
        answers = list(csv.DictReader(stream))
    valid = [x for x in answers if x["有效"] == "True"]
    require(len(answers) == 630 and len(valid) == 585, "Missing answers or wrong trial")
    identities = {(x["候选"], x["模型"], x["轮次"]) for x in answers}
    require(len(identities) == len(answers), "Duplicate blind trial")
    images = {}
    for x in valid:
        code = x["候选"]
        require(re.fullmatch(r"\d+[a-z]\d*", code), "Invalid candidate code")
        if code not in images:
            images[code] = digest(blind.parent / (code + "-72.png"))
        require(images[code] == x["图哈希"].lower(), "Candidate hash mismatch " + code)
        first = re.split(r"[,，、;；\n]", x["原话"], maxsplit=1)[0].strip()
        rows.append(dict(key=code, label=x["目标"], guess=first))
    require(len(images) == 30, "Incomplete candidate pool")
    result = subprocess.run(["node", "-e", NODE], input=json.dumps(rows).encode("utf-8"),
                            stdout=subprocess.PIPE, check=True, timeout=60, cwd=ROOT)
    output = json.loads(result.stdout)
    require(len(output) == len(rows), "Incomplete evaluation")
    end = len(archive) + len(samples)
    archived = output[:len(archive)]
    decisions = output[len(archive):end]
    trials = list(zip(rows[end:], output[end:]))
    changed = [(r, o) for r, o in zip(rows, archived) if r["label"] != r["reviewedLabel"]]
    punctuation = [r["key"] for r, _ in changed if r["label"].rstrip("：！") == r["reviewedLabel"]]
    drift = [o for r, o in changed if r["key"] not in punctuation]
    grammar = [o for r, o in zip(rows, archived) if archive[r["key"]][2] == "G"]
    states = [(r, o) for r, o in zip(rows, archived) if r["label"] in STATE_TARGETS]
    def missing_controls(ids, tag):
        require(ids.issubset(archive), "Missing control samples")
        return [r["key"] for r, o in zip(rows, archived) if r["key"] in ids and
                (tag not in o["risks"] or not o["requiresBlindAB"] or not o["requiresHumanReview"]
                 or (tag == "negation" and o["allowedAfterMiss"]))]
    care_misses = missing_controls(CARE_IDS, "medical")
    negative_misses = missing_controls(NEGATIVE_IDS, "negation")
    grammar_blocked = sum(o["guarded"] == "use_sentence_card" and not o["allowSingleImage"] for o in grammar)
    states_blocked = sum(o["strategy"] == "dual_state" and not o["allowedAfterMiss"]
                         and o["requiresBlindAB"] and o["requiresHumanReview"] for _, o in states)
    # G12-073 was rebound from 解开束缚 to 解开绳结. Check the priority rule
    # explicitly rather than treating a label conflict as an approved meaning.
    state_rechecks = [r["key"] for r, o in states if o["guarded"] == "verify_label"]
    direct_states = sum(o["guarded"] == "show_before_after" for _, o in states)
    mismatches = [s[0] for s, o in zip(samples, decisions)
                  if [o["bucket"], o["strategy"]] != s[3:] or o["allowSingleImage"] != (s[4] == "generate")]
    risks = [(r, o) for r, o in trials if r["label"] in RISK_TARGETS]
    actions = [(r, o) for r, o in trials if r["label"] in OPPOSITES]
    reversed_answers = [(r, o) for r, o in actions if r["guess"] in OPPOSITES[r["label"]]]
    correct_flags = sum(o["requiresBlindAB"] and o["requiresHumanReview"] for _, o in risks)
    state_blocks = sum(not o["allowSingleImage"] and o["strategy"] == "dual_state"
                       and o["guarded"] == "show_before_after" for _, o in actions)
    false_reversals = sum(o["reversal"] and r["guess"] not in OPPOSITES[r["label"]] for r, o in actions)
    reversals = sum(o["reversal"] for _, o in reversed_answers)
    summary = {
        "schema": "aac-routing-offline-v1",
        "inputs": {taxonomy.name: digest(taxonomy), blind.name: digest(blind)},
        "ledger": {"rows": len(archive), "causes": EXPECTED_CAUSES,
                   "labelOnlyBuckets": Counter(o["bucket"] for o in archived),
                   "grammarN": len(grammar), "sentenceCard": grammar_blocked,
                   "medicalCareN": len(CARE_IDS), "medicalCareMisses": care_misses,
                   "negationN": len(NEGATIVE_IDS), "negationMisses": negative_misses,
                   "stateN": len(states), "dualStateAndReview": states_blocked,
                   "showBeforeAfter": direct_states, "verifyBeforeTwoStates": state_rechecks,
                   "changedLabels": len(changed), "punctuationOnly": punctuation,
                   "otherEdits": len(drift), "verifyLabel": sum(o["guarded"] == "verify_label" for o in drift)},
        "policySample": {"n": len(samples), "matched": len(samples) - len(mismatches),
                         "mismatches": mismatches, "expectedBuckets": Counter(s[3] for s in samples)},
        "refine15b": {"total": len(answers), "valid": len(valid), "hashedImages": len(images),
                      "riskTargets": sorted(RISK_TARGETS), "riskN": len(risks), "riskFlagged": correct_flags,
                      "openCloseN": len(actions), "blockedSingleImage": state_blocks,
                      "oppositeN": len(reversed_answers), "oppositeRejected": reversals,
                      "falseReversalFlags": false_reversals,
                      "candidates": {code: {"n": sum(r["key"] == code for r, _ in actions),
                                             "oppositeN": sum(r["key"] == code for r, _ in reversed_answers),
                                             "rejected": sum(r["key"] == code and o["reversal"] for r, o in actions)}
                                     for code in sorted({r["key"] for r, _ in actions})}}
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    require(not mismatches and len(drift) == summary["ledger"]["verifyLabel"] == 159
            and len(punctuation) == 4, "Policy mismatch")
    require(len(risks) == correct_flags == 309 and len(actions) == state_blocks == 112, "Preflight miss")
    require(len(grammar) == grammar_blocked == 54 and len(states) == states_blocked == 12, "Archive stratum miss")
    require(direct_states == 11 and state_rechecks == ["G12-073"], "Wrong priority on cross-category record")
    require(len(CARE_IDS) == 20 and not care_misses and not negative_misses, "Missing high-risk tag")
    require(reversals == len(reversed_answers) == 41 and not false_reversals, "Wrong reversal decision")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("taxonomy", type=Path)
    parser.add_argument("blind", type=Path, help="refine15b blind.csv, with the matching *-72.png files")
    args = parser.parse_args()
    replay(args.taxonomy, args.blind)
