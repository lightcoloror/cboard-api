#!/usr/bin/env python3
"""Offline RTX 5070 Ti GPU multimodal visual indexer for all 3,436 Mulberry SVG parts.

Generates:
  1. api/data/mulberryVisualFingerprints.json.gz (Florence-2 literal visualDesc + mustNotRepresent)
  2. api/data/mulberryVisualSiglipInt8.bin + mulberryVisualSiglipMeta.json (768-dim per-row int8)
  3. api/data/mulberryVisualDescBgeInt8.bin + mulberryVisualDescBgeMeta.json (512-dim per-row int8)
"""

import argparse
import gzip
import json
import os
import re
import sys
import time
from pathlib import Path

GPU_DEPS_DIR = os.environ.get("GPU_DEPS_DIR", "")
if GPU_DEPS_DIR and Path(GPU_DEPS_DIR).exists():
    sys.path.insert(0, GPU_DEPS_DIR)

os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

import numpy as np
import torch
from PIL import Image
from transformers import AutoImageProcessor, AutoModel, AutoModelForCausalLM, AutoProcessor, AutoTokenizer
from transformers.dynamic_module_utils import get_class_from_dynamic_module


ROOT_DIR = Path(__file__).resolve().parents[1]
DATA_DIR = ROOT_DIR / "api" / "data"
DEFAULT_INDEX_PATH = DATA_DIR / "mulberrySymbolPartIndex.json"
DEFAULT_PNG_DIR = Path(os.environ.get("MULBERRY_PNG_DIR", str(DATA_DIR / "mulberry-png-cache")))
DEFAULT_FLORENCE_DIR = os.environ.get("FLORENCE_MODEL_DIR", "microsoft/Florence-2-base-ft")
DEFAULT_FLORENCE_PROC_DIR = os.environ.get("FLORENCE_PROC_DIR", "")
DEFAULT_BGE_DIR = os.environ.get("BGE_MODEL_DIR", "BAAI/bge-small-zh-v1.5")
DEFAULT_SIGLIP_ID = os.environ.get("SIGLIP_MODEL_ID", "google/siglip-base-patch16-224")


HOMONYM_RULES = [
    {
        "when_en": re.compile(r"\bbat\b", re.I),
        "branch_a": re.compile(r"\b(wing|animal|mammal|vampire|fly|hanging|night)\b", re.I),
        "neg_a": ["球拍", "棒球棍", "baseball bat"],
        "neg_b": ["蝙蝠", "animal bat"],
    },
    {
        "when_en": re.compile(r"\bmouse\b", re.I),
        "branch_a": re.compile(r"\b(computer|click|cursor|cord|wire|scroll|tech)\b", re.I),
        "neg_a": ["老鼠", "仓鼠", "rodent"],
        "neg_b": ["鼠标", "电脑鼠标", "computer mouse"],
    },
    {
        "when_en": re.compile(r"\bcrane\b", re.I),
        "branch_a": re.compile(r"\b(bird|wing|beak|feather|animal)\b", re.I),
        "neg_a": ["起重机", "吊车", "construction crane"],
        "neg_b": ["仙鹤", "鹤", "bird crane"],
    },
    {
        "when_en": re.compile(r"\bwatch\b", re.I),
        "branch_a": re.compile(r"\b(strap|wrist|clock|dial|time|hand)\b", re.I),
        "neg_a": ["看电视", "观看", "watch tv"],
        "neg_b": ["手表", "腕表", "wristwatch"],
    },
    {
        "when_en": re.compile(r"\bnail\b", re.I),
        "branch_a": re.compile(r"\b(finger|toe|hand|polish|manicure)\b", re.I),
        "neg_a": ["铁钉", "钉子", "hammer"],
        "neg_b": ["指甲", "fingernail"],
    },
    {
        "when_en": re.compile(r"\bbow\b", re.I),
        "branch_a": re.compile(r"\b(ribbon|hair|knot|tie|gift)\b", re.I),
        "neg_a": ["鞠躬", "弓箭", "小提琴", "archery"],
        "neg_b": ["蝴蝶结", "ribbon bow"],
    },
    {
        "when_en": re.compile(r"\bspring\b", re.I),
        "branch_a": re.compile(r"\b(coil|spiral|metal|bounce)\b", re.I),
        "neg_a": ["春天", "春季", "温泉"],
        "neg_b": ["弹簧", "coil spring"],
    },
    {
        "when_en": re.compile(r"\bfan\b", re.I),
        "branch_a": re.compile(r"\b(blade|windmill|air|cool|electric)\b", re.I),
        "neg_a": ["粉丝", "球迷", "sports fan"],
        "neg_b": ["电风扇", "扇子"],
    },
    {
        "when_en": re.compile(r"\bletter\b", re.I),
        "branch_a": re.compile(r"\b(envelope|mail|stamp|paper|post)\b", re.I),
        "neg_a": ["字母", "alphabet"],
        "neg_b": ["信封", "信件", "mail"],
    },
    {
        "when_en": re.compile(r"\bruler\b", re.I),
        "branch_a": re.compile(r"\b(measure|cm|inch|scale|tick|stationery|line)\b", re.I),
        "neg_a": ["国王", "统治者", "king"],
        "neg_b": ["尺子", "直尺", "measuring ruler"],
    },
    {
        "when_en": re.compile(r"\bplant\b", re.I),
        "branch_a": re.compile(r"\b(leaf|leaves|pot|flower|stem|root|sprout)\b", re.I),
        "neg_a": ["工厂", "factory"],
        "neg_b": ["植物", "盆栽"],
    },
    {
        "when_en": re.compile(r"\btrunk\b", re.I),
        "branch_a": re.compile(r"\b(tree|bark|wood|branch|elephant)\b", re.I),
        "neg_a": ["行李箱", "后备箱", "suitcase"],
        "neg_b": ["树干", "象鼻"],
    },
]


def dedupe_terms(terms):
    seen = set()
    out = []
    for t in terms:
        clean = str(t or "").strip()
        if clean and clean not in seen:
            seen.add(clean)
            out.append(clean)
    return out


def derive_must_not_represent(part, visual_desc):
    part_id = str(part.get("partId") or "").lower()
    file_name = str(part.get("file") or "").lower()
    en = str(part.get("en") or "").lower()
    zh = str(part.get("zh") or "")
    domain = str(part.get("domain") or "").lower()
    vis = str(visual_desc or "").lower()
    combined = f"{part_id} {file_name} {en} {domain} {vis}"

    negatives = []

    is_boxing = (
        file_name == "box_,_to.svg"
        or "boxing" in combined
        or "boxer" in combined
        or "punch" in combined
        or "拳击" in zh
    )
    if is_boxing:
        negatives.extend(["盒", "盒子", "纸箱", "收纳盒", "眼镜盒", "药盒", "storage box", "box container"])

    is_eyewear = any(k in combined for k in ("eyeglasses", "spectacles", "sunglasses", "glasses case")) or (
        re.search(r"\bglasses\b", en) and "glass_" not in part_id and "wine" not in combined
    )
    is_drinking_glass = (
        not is_eyewear
        and any(k in combined for k in ("wine_glass", "tumbler", "goblet", "drinking glass", "glass of", "pint", "beer glass"))
    ) or (re.search(r"\bglass\b", en) and not is_eyewear and "window" not in en and "magnifying" not in combined)

    if is_drinking_glass:
        negatives.extend(["眼镜", "眼镜盒", "隐形眼镜", "eyeglasses", "glasses case"])

    is_eye_organ = (
        re.search(r"\b(eye|eyes|eyeball|pupil|iris|eyelid)\b", en)
        and not is_eyewear
        and "glasses" not in vis
    )
    if is_eye_organ:
        negatives.extend(["眼镜", "眼镜盒", "eyeglasses"])

    if is_eyewear and "case" not in combined and "box" not in combined:
        negatives.extend(["眼镜盒", "杯子", "玻璃杯", "glasses case"])

    contains_fruit_or_gift = any(
        w in vis for w in ("apple", "banana", "orange", "fruit", "gift", "present", "money", "coin", "soccer", "basketball")
    )
    is_water_or_med = any(
        w in f"{en} {zh}" for w in ("water", "drink", "medicine", "pill", "tablet", "水", "喝", "药")
    )
    if contains_fruit_or_gift and not is_water_or_med:
        negatives.extend(["白开水", "喝水", "吃药"])

    for rule in HOMONYM_RULES:
        if rule["when_en"].search(en):
            if rule["branch_a"].search(combined):
                negatives.extend(rule["neg_a"])
            else:
                negatives.extend(rule["neg_b"])

    return dedupe_terms(negatives)


def quantize_per_row_int8(arr: np.ndarray):
    arr = np.asarray(arr, dtype=np.float32)
    norms = np.linalg.norm(arr, axis=1, keepdims=True)
    norms = np.where(norms > 1e-12, norms, 1.0)
    arr = arr / norms
    abs_max = np.max(np.abs(arr), axis=1)
    scales = np.where(abs_max > 1e-8, abs_max / 127.0, 1e-8).astype(np.float64)
    q = np.clip(np.rint(arr / scales[:, None]), -127, 127).astype(np.int8)
    if not np.all(np.isfinite(scales)):
        raise ValueError("Non-finite quantization scale detected")
    return q, scales


def clean_caption(text: str) -> str:
    s = str(text or "").replace("<s>", "").replace("<pad>", "").replace("</s>", "").strip()
    s = re.sub(r"\s+", " ", s)
    return s


def load_pil_images(paths):
    imgs = []
    for p in paths:
        with Image.open(p) as im:
            imgs.append(im.convert("RGB"))
    return imgs


def load_florence_processor(florence_dir: Path, proc_dir: Path | None):
    candidates = [p for p in (florence_dir, proc_dir) if p and Path(p).exists()]
    local_only = len(candidates) > 0
    for target in (candidates or ["microsoft/Florence-2-base-ft"]):
        target_str = str(target)
        try:
            return AutoProcessor.from_pretrained(target_str, trust_remote_code=True, local_files_only=local_only)
        except (OSError, TypeError):
            if (Path(target_str) / "tokenizer.json").exists() or not local_only:
                imgp = AutoImageProcessor.from_pretrained(target_str, trust_remote_code=True, local_files_only=local_only)
                tok = AutoTokenizer.from_pretrained(target_str, use_fast=True, local_files_only=local_only)
                ProcCls = get_class_from_dynamic_module("processing_florence2.Florence2Processor", target_str)
                return ProcCls(image_processor=imgp, tokenizer=tok)
    raise RuntimeError(f"Could not load Florence-2 processor from {florence_dir} or {proc_dir}")


def generate_florence_captions(florence_dir: Path, proc_dir: Path | None, image_paths, parts, batch_size: int = 32):
    device = "cuda" if torch.cuda.is_available() else "cpu"
    dtype = torch.float16 if device == "cuda" else torch.float32
    print(f"[Florence-2] Loading {florence_dir} (proc={proc_dir}) on {device} ({dtype})...", flush=True)
    processor = load_florence_processor(florence_dir, proc_dir)
    local_model = Path(florence_dir).exists()
    model = AutoModelForCausalLM.from_pretrained(
        str(florence_dir),
        trust_remote_code=True,
        attn_implementation="eager",
        torch_dtype=dtype,
        local_files_only=local_model,
    ).to(device).eval()

    captions = []
    prompt = "<CAPTION>"
    total = len(image_paths)
    t0 = time.time()
    for start in range(0, total, batch_size):
        end = min(start + batch_size, total)
        imgs = load_pil_images(image_paths[start:end])
        prompts = [prompt] * len(imgs)
        inputs = processor(text=prompts, images=imgs, return_tensors="pt", padding=True)
        model_inputs = {}
        for k, v in inputs.items():
            if torch.is_floating_point(v):
                model_inputs[k] = v.to(device=device, dtype=dtype)
            else:
                model_inputs[k] = v.to(device=device)
        with torch.inference_mode():
            gen_ids = model.generate(
                input_ids=model_inputs["input_ids"],
                pixel_values=model_inputs["pixel_values"],
                max_new_tokens=48,
                num_beams=1,
                do_sample=False,
                use_cache=False,
            )
        raw_texts = processor.batch_decode(gen_ids, skip_special_tokens=False)
        for idx, raw in enumerate(raw_texts):
            cap = clean_caption(raw)
            if not cap:
                part = parts[start + idx]
                cap = f"Simple icon depicting {part.get('en') or part.get('zh') or part.get('partId')}"
            captions.append(cap)
        if end % 512 == 0 or end == total:
            print(f"[Florence-2] {end}/{total} ({time.time() - t0:.1f}s)", flush=True)

    del model
    if device == "cuda":
        torch.cuda.empty_cache()
    return captions


def encode_siglip_images(siglip_id: str, image_paths, batch_size: int = 64):
    device = "cuda" if torch.cuda.is_available() else "cpu"
    dtype = torch.float16 if device == "cuda" else torch.float32
    local_siglip = Path(siglip_id).exists()
    print(f"[SigLIP] Loading {siglip_id} on {device} ({dtype}, local={local_siglip})...", flush=True)
    processor = AutoProcessor.from_pretrained(siglip_id, local_files_only=local_siglip)
    model = AutoModel.from_pretrained(siglip_id, torch_dtype=dtype, local_files_only=local_siglip).to(device).eval()

    chunks = []
    total = len(image_paths)
    t0 = time.time()
    for start in range(0, total, batch_size):
        end = min(start + batch_size, total)
        imgs = load_pil_images(image_paths[start:end])
        inputs = processor(images=imgs, return_tensors="pt")
        pixel_values = inputs["pixel_values"].to(device=device, dtype=dtype)
        with torch.inference_mode():
            feats = model.get_image_features(pixel_values=pixel_values)
            if hasattr(feats, "pooler_output"):
                feats = feats.pooler_output
            feats = feats.float()
            feats = feats / feats.norm(dim=-1, keepdim=True).clamp(min=1e-12)
        chunks.append(feats.cpu().numpy())
        if end % 512 == 0 or end == total:
            print(f"[SigLIP] {end}/{total} ({time.time() - t0:.1f}s)", flush=True)

    del model
    if device == "cuda":
        torch.cuda.empty_cache()
    return np.vstack(chunks).astype(np.float32)


def encode_bge_visual_descriptions(bge_dir: Path, parts, captions, batch_size: int = 64):
    device = "cuda" if torch.cuda.is_available() else "cpu"
    dtype = torch.float16 if device == "cuda" else torch.float32
    local_bge = Path(bge_dir).exists()
    print(f"[BGE] Loading {bge_dir} on {device} ({dtype}, local={local_bge})...", flush=True)
    tokenizer = AutoTokenizer.from_pretrained(str(bge_dir), local_files_only=local_bge)
    model = AutoModel.from_pretrained(str(bge_dir), torch_dtype=dtype, local_files_only=local_bge).to(device).eval()

    texts = []
    for part, cap in zip(parts, captions):
        zh = str(part.get("zh") or "").strip()
        en = str(part.get("en") or "").strip()
        texts.append(f"{zh} | {en} | {cap}")

    chunks = []
    total = len(texts)
    t0 = time.time()
    for start in range(0, total, batch_size):
        end = min(start + batch_size, total)
        enc = tokenizer(
            texts[start:end],
            padding=True,
            truncation=True,
            max_length=160,
            return_tensors="pt",
        )
        enc = {k: v.to(device) for k, v in enc.items()}
        with torch.inference_mode():
            out = model(**enc)
            cls_emb = out.last_hidden_state[:, 0, :].float()
            cls_emb = cls_emb / cls_emb.norm(dim=-1, keepdim=True).clamp(min=1e-12)
        chunks.append(cls_emb.cpu().numpy())
        if end % 512 == 0 or end == total:
            print(f"[BGE] {end}/{total} ({time.time() - t0:.1f}s)", flush=True)

    del model
    if device == "cuda":
        torch.cuda.empty_cache()
    return np.vstack(chunks).astype(np.float32)


def run_build(args):
    t_start = time.time()
    with open(args.index, "r", encoding="utf-8") as f:
        index_doc = json.load(f)
    parts = index_doc["parts"]
    if args.limit > 0:
        parts = parts[: args.limit]

    part_ids = [p["partId"] for p in parts]
    png_paths = [Path(args.png_dir) / f"{pid}.png" for pid in part_ids]
    missing = [str(p) for p in png_paths if not p.exists()]
    if missing:
        raise FileNotFoundError(f"Missing {len(missing)} PNG files, first: {missing[0]}")

    captions = generate_florence_captions(
        Path(args.florence_dir),
        Path(args.florence_proc_dir) if args.florence_proc_dir else None,
        png_paths,
        parts,
        batch_size=args.florence_batch,
    )
    siglip_vecs = encode_siglip_images(args.siglip_model, png_paths, batch_size=args.siglip_batch)
    bge_vecs = encode_bge_visual_descriptions(Path(args.bge_dir), parts, captions, batch_size=args.bge_batch)

    siglip_q, siglip_scales = quantize_per_row_int8(siglip_vecs)
    bge_q, bge_scales = quantize_per_row_int8(bge_vecs)

    fingerprints = {}
    non_empty_count = 0
    for part, cap in zip(parts, captions):
        if cap:
            non_empty_count += 1
        fingerprints[part["partId"]] = {
            "visualDesc": cap,
            "mustNotRepresent": derive_must_not_represent(part, cap),
        }

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    generated_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())

    siglip_bin_path = out_dir / "mulberryVisualSiglipInt8.bin"
    siglip_meta_path = out_dir / "mulberryVisualSiglipMeta.json"
    siglip_bin_path.write_bytes(siglip_q.tobytes())
    siglip_meta_path.write_text(
        json.dumps(
            {
                "version": "1.0",
                "generatedAt": generated_at,
                "model": args.siglip_model,
                "count": len(part_ids),
                "dim": int(siglip_q.shape[1]),
                "quantization": "per_row_int8",
                "partIds": part_ids,
                "scales": [round(float(s), 10) for s in siglip_scales],
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )

    bge_bin_path = out_dir / "mulberryVisualDescBgeInt8.bin"
    bge_meta_path = out_dir / "mulberryVisualDescBgeMeta.json"
    bge_bin_path.write_bytes(bge_q.tobytes())
    bge_meta_path.write_text(
        json.dumps(
            {
                "version": "1.0",
                "generatedAt": generated_at,
                "model": "bge-small-zh-v1.5",
                "count": len(part_ids),
                "dim": int(bge_q.shape[1]),
                "quantization": "per_row_int8",
                "partIds": part_ids,
                "scales": [round(float(s), 10) for s in bge_scales],
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )

    fp_path = out_dir / "mulberryVisualFingerprints.json.gz"
    fp_doc = {
        "version": "1.0",
        "generatedAt": generated_at,
        "count": len(part_ids),
        "florenceModel": str(args.florence_dir),
        "byPartId": fingerprints,
    }
    with gzip.open(fp_path, "wt", encoding="utf-8") as gz:
        json.dump(fp_doc, gz, ensure_ascii=False)

    print(
        f"[DONE] Indexed {len(part_ids)} parts in {time.time() - t_start:.1f}s | nonEmptyDesc={non_empty_count}/{len(part_ids)}",
        flush=True,
    )
    if args.limit > 0:
        for pid in part_ids:
            print(f"  SMOKE {pid}: {json.dumps(fingerprints[pid], ensure_ascii=False)}")
    sample_keys = {"box_to", "box___to", "box_,_to", "glasses", "glass", "wine_glass", "eye", "water", "window", "drinking_glass", "open_window"}
    for k in part_ids:
        if k.lower() in sample_keys:
            print(f"  SAMPLE {k}: {json.dumps(fingerprints[k], ensure_ascii=False)}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--index", default=str(DEFAULT_INDEX_PATH))
    parser.add_argument("--png-dir", default=str(DEFAULT_PNG_DIR))
    parser.add_argument("--out-dir", default=str(DATA_DIR))
    parser.add_argument("--florence-dir", default=str(DEFAULT_FLORENCE_DIR))
    parser.add_argument("--florence-proc-dir", default=str(DEFAULT_FLORENCE_PROC_DIR))
    parser.add_argument("--bge-dir", default=str(DEFAULT_BGE_DIR))
    parser.add_argument("--siglip-model", default=DEFAULT_SIGLIP_ID)
    parser.add_argument("--florence-batch", type=int, default=32)
    parser.add_argument("--siglip-batch", type=int, default=64)
    parser.add_argument("--bge-batch", type=int, default=64)
    parser.add_argument("--limit", type=int, default=0)
    args = parser.parse_args()
    run_build(args)


if __name__ == "__main__":
    main()
