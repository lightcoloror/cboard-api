#!/usr/bin/env python3
"""Offline BGE domain-outlier and structural semantic audit for Mulberry parts."""

from __future__ import annotations

import argparse
import json
import os
import re
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np

SKIP_CENTROID_DOMAINS = frozenset({'countryFlags', 'countryMaps', 'alphabet', 'number'})
SKIP_WEN_DOMAINS = frozenset({
    'countryFlags',
    'countryMaps',
    'communicationSigns',
    'alphabet',
    'workAndSchoolEducation'
})
ALLOWED_MIXED_ACRONYMS = (
    'GoTalk',
    'Tech Speak',
    'Listen To Me',
    'IntelliKeys',
    'CD',
    'DVD',
    'TV',
    'IT',
    'BBC',
    'Wii',
    'Chat',
    'Scan',
    'SLR',
    'LCD'
)
TRAIL_PUNCT_RE = re.compile(r'[。！？!?.:：;；,，…]+$')


def strip_allowed_acronyms(text: str) -> str:
    cleaned = text
    for token in ALLOWED_MIXED_ACRONYMS:
        cleaned = re.sub(rf'\b{re.escape(token)}\b', ' ', cleaned, flags=re.IGNORECASE)
    return cleaned


def run_audit(index_path: Path, bin_path: Path, meta_path: Path) -> dict[str, Any]:
    with open(index_path, 'r', encoding='utf-8') as f:
        index_data = json.load(f)
    with open(meta_path, 'r', encoding='utf-8') as f:
        meta = json.load(f)

    dim = int(meta['dim'])
    part_ids = meta['partIds']
    vecs_i8 = np.fromfile(bin_path, dtype=np.int8)
    vecs = vecs_i8.reshape(len(part_ids), dim).astype(np.float32)
    norms = np.linalg.norm(vecs, axis=1, keepdims=True) + 1e-12
    vecs = vecs / norms
    id_to_row = {pid: i for i, pid in enumerate(part_ids)}

    parts = index_data.get('parts', [])
    by_domain: dict[str, list[dict[str, Any]]] = defaultdict(list)
    tier_counts: dict[str, int] = defaultdict(int)

    for part in parts:
        tier_counts[part.get('trustTier', 'unknown')] += 1
        dom = part.get('domain')
        if dom not in SKIP_CENTROID_DOMAINS and part.get('partId') in id_to_row:
            by_domain[dom].append(part)

    # 1. Domain centroid BGE cosine outliers among crowdin_unreviewed (non-override)
    domain_outliers: list[dict[str, Any]] = []
    for dom, dom_parts in sorted(by_domain.items()):
        if len(dom_parts) < 8:
            continue
        mat = np.stack([vecs[id_to_row[p['partId']]] for p in dom_parts])
        centroid = mat.mean(axis=0)
        centroid /= np.linalg.norm(centroid) + 1e-12
        sims = mat @ centroid
        mean_sim = float(sims.mean())
        std_sim = float(sims.std() + 1e-6)
        for p, sim in zip(dom_parts, sims):
            if p.get('trustTier') == 'crowdin_unreviewed' and not p.get('hasOverride'):
                sim_val = float(sim)
                z = (sim_val - mean_sim) / std_sim
                if sim_val < 0.56 or z < -1.8:
                    domain_outliers.append({
                        'partId': p['partId'],
                        'file': p['file'],
                        'domain': dom,
                        'en': p.get('en', ''),
                        'zh': p.get('zh', ''),
                        'cosineToDomainCentroid': round(sim_val, 4),
                        'zScore': round(z, 3)
                    })
    domain_outliers.sort(key=lambda item: item['cosineToDomainCentroid'])

    # 2, 3, 4. Structural checks on crowdin_unreviewed & trailing punctuation across all parts
    mixed_latin_cjk: list[dict[str, Any]] = []
    trailing_punctuation: list[dict[str, Any]] = []
    wen_transliterations: list[dict[str, Any]] = []
    zh_groups: dict[str, list[dict[str, Any]]] = defaultdict(list)

    for p in parts:
        zh = str(p.get('zh') or '')
        dom = str(p.get('domain') or '')
        if TRAIL_PUNCT_RE.search(zh):
            trailing_punctuation.append({
                'partId': p['partId'],
                'file': p['file'],
                'domain': dom,
                'trustTier': p.get('trustTier'),
                'en': p.get('en', ''),
                'zh': zh
            })

        if p.get('trustTier') != 'crowdin_unreviewed' or p.get('hasOverride'):
            continue

        if re.search(r'[\u4e00-\u9fff]', zh):
            stripped = strip_allowed_acronyms(zh)
            if dom != 'alphabet' and re.search(r'[A-Za-z]', stripped):
                mixed_latin_cjk.append({
                    'partId': p['partId'],
                    'file': p['file'],
                    'domain': dom,
                    'en': p.get('en', ''),
                    'zh': zh
                })

        if zh.endswith('文') and dom not in SKIP_WEN_DOMAINS:
            wen_transliterations.append({
                'partId': p['partId'],
                'file': p['file'],
                'domain': dom,
                'en': p.get('en', ''),
                'zh': zh
            })

        zh_groups[zh].append(p)

    duplicate_zh_collisions: list[dict[str, Any]] = []
    for zh_text, group in sorted(zh_groups.items()):
        lemmas = {re.sub(r'^to\s+', '', str(g.get('en') or '').strip().lower()) for g in group}
        if len(lemmas) >= 2 and len(zh_text) >= 2:
            doms = sorted({str(g.get('domain') or '') for g in group})
            if any(not d.startswith('country') and d not in {'alphabet', 'number'} for d in doms):
                duplicate_zh_collisions.append({
                    'zh': zh_text,
                    'domains': doms,
                    'parts': [
                        {'partId': g['partId'], 'file': g['file'], 'domain': g['domain'], 'en': g['en']}
                        for g in group
                    ]
                })

    return {
        'generatedAt': datetime.now(timezone.utc).isoformat(),
        'totalParts': len(parts),
        'trustTierCounts': dict(sorted(tier_counts.items())),
        'summary': {
            'domainOutliers': len(domain_outliers),
            'mixedLatinCjk': len(mixed_latin_cjk),
            'trailingPunctuation': len(trailing_punctuation),
            'wenTransliterations': len(wen_transliterations),
            'duplicateZhCollisions': len(duplicate_zh_collisions)
        },
        'findings': {
            'domainOutliers': domain_outliers,
            'mixedLatinCjk': mixed_latin_cjk,
            'trailingPunctuation': trailing_punctuation,
            'wenTransliterations': wen_transliterations,
            'duplicateZhCollisions': duplicate_zh_collisions
        }
    }


def main() -> int:
    repo_root = Path(__file__).resolve().parent.parent
    parser = argparse.ArgumentParser(description='Audit Mulberry Crowdin labels using offline BGE vectors.')
    parser.add_argument('--index', default=str(repo_root / 'api/data/mulberrySymbolPartIndex.json'))
    parser.add_argument('--bin', default=str(repo_root / 'api/data/mulberrySymbolPartBgeInt8.bin'))
    parser.add_argument('--meta', default=str(repo_root / 'api/data/mulberrySymbolPartBgeMeta.json'))
    parser.add_argument('--out', default='')
    args = parser.parse_args()

    report = run_audit(Path(args.index), Path(args.bin), Path(args.meta))
    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        with open(out_path, 'w', encoding='utf-8') as f:
            json.dump(report, f, ensure_ascii=False, indent=2)
    print(json.dumps({
        'totalParts': report['totalParts'],
        'trustTierCounts': report['trustTierCounts'],
        'summary': report['summary']
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
