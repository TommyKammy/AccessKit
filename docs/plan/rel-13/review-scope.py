"""List the last change per path at REL-12 or all checkpoint changes for R-06.

Neither an identical blob nor a Git author identifies a reviewer or model.
Use a complete local history. No network, file materialization or model inference.
"""
import argparse
import collections
import subprocess

CHECKPOINTS = {
    "DOC-17": "e7ed7bcde065f0e5f71398980a3f3e2752147036",
    "#103": "ab926d798ab0892f7f16d496b88c6391dfbd9f20",
    "#104": "30c28f12d4eab028107ff5a0336305cbb803cca6",
    "#105": "e35bfe8eca8f51d578731d7ff16960611267d0d8",
    "#106": "e997cd51ee06c00a06bf88283c9eb51cd5f42267",
    "#107": "b0c8e83011a041825922fd29b6d96fc3a5980072",
    "REL-08": "80ec071c4ea72ef9b491b4a6c540e0c195deac59",
    "REL-12": "23a07c32fccb500d1ff964e39c59c7893ffd9901",
}


def group(path):
    if path.startswith("packages/") and "/src/" in path:
        return "製品ソース"
    if path.startswith("examples/reference-host/src/"):
        return "参照ホストのソース"
    if path.startswith(("test/", "integration/", "scripts/", ".github/")):
        return "試験・統合・スクリプト・CI"
    if path.startswith(("packages/", "examples/")):
        return "製品・参照例の試験とその他のファイル"
    if path.startswith(("docs/plan/v0.1/", "poc/")):
        return "凍結パック・試作"
    if path.startswith("docs/"):
        return "文書・記録・検証手順"
    return "ルート・配布設定"


def entries_at(commit):
    raw = subprocess.check_output(["git", "ls-tree", "-rz", commit])
    entries = {}
    for record in raw.decode().split("\0")[:-1]:
        entry, path = record.split("\t", 1)
        entries[path] = entry
    return entries


def r06_inventory():
    # Preserve earlier changes even when a reviewed fix touched the same file.
    checkpoints = {
        "DOC-17": CHECKPOINTS["DOC-17"],
        "RV-03": "83838fc4d0eec48f9010da3159a6c90b4efc7c2f",
        **{label: CHECKPOINTS[label] for label in ("#103", "#104", "#105", "#106", "#107", "REL-08")},
        "REL-11": "7dec486fbaa0b9869349e2fac1da76893ab883d4",
        "REL-12": CHECKPOINTS["REL-12"],
        "REL-13-record": "cd83330e035431ed42ce10354f361e917638e6a2",
        "R-08-09": "33709422b745ffde81685e4f0fc98673a1aa5dc4",
        "Project": "c65c351b019527bf0da5605431ea6fbda87e811e",
    }
    previous, changes = {}, collections.defaultdict(list)
    parent = None
    for label, commit in checkpoints.items():
        if parent:
            subprocess.run(["git", "merge-base", "--is-ancestor", parent, commit], check=True)
        entries = entries_at(commit)
        for path in previous.keys() | entries.keys():
            if previous.get(path) == entries.get(path):
                continue
            action = "+" if path not in previous else "-" if path not in entries else "~"
            changes[path].append(action + label)
        previous, parent = entries, commit

    print("path", "entry", "changes", sep="\t")
    for path in sorted(changes):
        print(path, previous.get(path, "-"), ",".join(changes[path]), sep="\t")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--r06", action="store_true", help="list changes through the Project regression, including removals")
    mode.add_argument("--paths", action="store_true", help="list each file instead of totals")
    args = parser.parse_args()
    if args.r06:
        r06_inventory()
        return
    previous, last = {}, {}
    for label, commit in CHECKPOINTS.items():
        entries = entries_at(commit)
        for path, entry in entries.items():
            if previous.get(path) != entry:
                last[path] = label
        previous = entries

    counts = collections.defaultdict(collections.Counter)
    for path in sorted(previous):
        if args.paths:
            print(last[path], previous[path], path, sep="\t")
        else:
            counts[group(path)][last[path]] += 1
            counts["計"][last[path]] += 1
    if not args.paths:
        print("| 区分 |", " | ".join(CHECKPOINTS), "| 計 |")
        print("|---|" + "---:|" * (len(CHECKPOINTS) + 1))
        for name in sorted(counts, key=lambda g: (g == "計", g)):
            row = counts[name]
            print("|", name, "|", " | ".join(str(row[k]) for k in CHECKPOINTS), "|", sum(row.values()), "|")


if __name__ == "__main__":
    main()
