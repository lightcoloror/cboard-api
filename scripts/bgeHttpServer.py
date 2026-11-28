#!/usr/bin/env python3
"""Lightweight HTTP BGE-small-zh-v1.5 embedding server using torch + transformers only."""

import sys

sys.dont_write_bytecode = True

import argparse
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("MKL_NUM_THREADS", "1")


def load_bge_encoder(model_path: str):
    import torch
    from transformers import AutoModel, AutoTokenizer

    torch.set_num_threads(1)
    tokenizer = AutoTokenizer.from_pretrained(model_path, local_files_only=True)
    model = AutoModel.from_pretrained(model_path, local_files_only=True)
    model.eval()

    def encode(texts):
        if isinstance(texts, str):
            texts = [texts]
        clean = [str(t or "").strip()[:120] for t in texts]
        with torch.no_grad():
            encoded = tokenizer(
                clean,
                padding=True,
                truncation=True,
                max_length=512,
                return_tensors="pt",
            )
            output = model(**encoded)
            cls_emb = output.last_hidden_state[:, 0]
            normed = torch.nn.functional.normalize(cls_emb, p=2, dim=1)
        return normed.cpu().tolist()

    return encode


def make_handler(encode_fn):
    class BgeHandler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def _send_json(self, code: int, payload: dict):
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path.rstrip("/") in ("", "/health"):
                self._send_json(200, {"status": "ok", "model": "bge-small-zh-v1.5", "dim": 512})
                return
            self._send_json(404, {"error": "not_found"})

        def do_POST(self):
            if self.path.rstrip("/") not in ("/embeddings", "/v1/embeddings"):
                self._send_json(404, {"error": "not_found"})
                return
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0 or length > 65536:
                self._send_json(400, {"error": "invalid_content_length"})
                return
            try:
                body = json.loads(self.rfile.read(length).decode("utf-8"))
            except Exception:
                self._send_json(400, {"error": "invalid_json"})
                return
            raw_input = body.get("input") if isinstance(body, dict) else None
            if isinstance(raw_input, list):
                texts = [str(x or "").strip()[:120] for x in raw_input[:16] if str(x or "").strip()]
            elif isinstance(raw_input, str) and raw_input.strip():
                texts = [raw_input.strip()[:120]]
            else:
                self._send_json(400, {"error": "input_required"})
                return
            if not texts:
                self._send_json(400, {"error": "input_required"})
                return
            vectors = encode_fn(texts)
            self._send_json(
                200,
                {
                    "object": "list",
                    "model": "bge-small-zh-v1.5",
                    "data": [
                        {"object": "embedding", "index": i, "embedding": vec}
                        for i, vec in enumerate(vectors)
                    ],
                },
            )

    return BgeHandler


def main():
    parser = argparse.ArgumentParser(description="Offline BGE HTTP Embedding Server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=19031)
    parser.add_argument("--model", required=True)
    args = parser.parse_args()

    encode_fn = load_bge_encoder(args.model)
    encode_fn("预热")
    server = ThreadingHTTPServer((args.host, args.port), make_handler(encode_fn))
    print(json.dumps({"ready": True, "host": args.host, "port": args.port, "dim": 512}), flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
