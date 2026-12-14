"""Source-preserving LTP adapter, reused from the validated native runner.

Upstream: HIT-SCIR/ltp pipeline, Jieba Tokenizer. No trained/custom word model,
identity inference, response cache or private-name dictionary mutation.
"""
import hashlib
import os
import re
from pathlib import Path

import jieba
import torch
from ltp import LTP


class NativeContextPredictor:
    def __init__(self):
        model_dir = Path(os.environ['TUYUJIA_LTP_MODEL_DIR'])
        dictionary = Path(os.environ['TUYUJIA_JIEBA_DICT'])
        cache_dir = Path(os.environ['TUYUJIA_LTP_CACHE_DIR'])
        cache_dir.mkdir(parents=True, exist_ok=True)
        torch.set_num_threads(2)
        torch.set_num_interop_threads(1)
        self.model = LTP(str(model_dir), local_files_only=True).to('cpu').eval()
        self.tokenizer = jieba.Tokenizer(str(dictionary))
        self.tokenizer.tmp_dir = str(cache_dir)
        self.tokenizer.cache_file = str(cache_dir / 'public-jieba.cache')
        self.tokenizer.initialize()
        self.revision = os.environ['TUYUJIA_LTP_MODEL_REVISION']
        with (model_dir / 'pytorch_model.bin').open('rb') as stream:
            self.weight_sha256 = hashlib.file_digest(stream, 'sha256').hexdigest()
        self.calls = 0
        self.raw_calls = 0

    @staticmethod
    def source_tokens(input_text, words, tags):
        tokens, cursor = [], 0
        if len(words) != len(tags):
            raise ValueError('native-token-alignment')
        for word, tag in zip(words, tags):
            start = input_text.find(word, cursor)
            if not word or start < 0 or input_text[cursor:start].strip():
                raise ValueError('native-source-alignment')
            end = start + len(word)
            tokens.append(dict(text=word, pos=tag,
                               start=len(input_text[:start].encode('utf-16-le')) // 2,
                               end=len(input_text[:end].encode('utf-16-le')) // 2))
            cursor = end
        if input_text[cursor:].strip():
            raise ValueError('native-source-alignment')
        return tokens

    def predict(self, input_text, registered_names, policy, request_id):
        # Protect only literal names from the current directory. Other source
        # characters use the original public Jieba tokenizer with HMM disabled.
        names = sorted(set(registered_names), key=lambda name: (-len(name), name))
        pieces = re.split('(' + '|'.join(re.escape(name) for name in names) + ')', input_text) if names else [input_text]
        words = [word for piece in pieces if piece for word in
                 ([piece] if piece in names else self.tokenizer.cut(piece, HMM=False))]
        # The upstream pretrained tokenizer omits whitespace-only words. Match
        # that native input contract; retain the original source for offsets.
        words = [word for word in words if word.strip()]
        with torch.inference_mode():
            output = self.model.pipeline([words], tasks=['pos', 'dep'])
            # Independent upstream CWS/NER sees the untouched original source,
            # without forcing a registered prefix into its own token. It may
            # veto a conflicting prefix; it never supplies a private identity.
            raw = self.model.pipeline([input_text], tasks=['cws', 'pos', 'ner'])
        pos, dep = output.pos[0], output.dep[0]
        if not (len(words) == len(pos) == len(dep['head']) == len(dep['label'])):
            raise ValueError('native-token-alignment')
        tokens = self.source_tokens(input_text, words, pos)
        raw_tokens = self.source_tokens(input_text, raw.cws[0], raw.pos[0])
        entities = []
        for kind, text, first, last in raw.ner[0]:
            if not (0 <= first <= last < len(raw_tokens)):
                raise ValueError('native-entity-alignment')
            # Use original source offsets, including upstream whitespace;
            # trimming is limited to the entity's outer whitespace below.
            begin = raw_tokens[first]['start']; end = raw_tokens[last]['end']
            original = input_text.encode('utf-16-le')[begin*2:end*2].decode('utf-16-le')
            if ''.join(raw.cws[0][first:last+1]) != text or original != text:
                raise ValueError('native-entity-alignment')
            leading = len(text) - len(text.lstrip())
            trailing = len(text) - len(text.rstrip())
            begin += len(text[:leading].encode('utf-16-le')) // 2
            end -= len(text[len(text)-trailing:].encode('utf-16-le')) // 2 if trailing else 0
            entities.append(dict(type=kind, text=text.strip(), start=begin, end=end,
                                 firstToken=first, lastToken=last))
        if self.model.training:
            raise ValueError('native-source-alignment')
        self.calls += 1
        self.raw_calls += 1
        return dict(inputText=input_text, registeredNames=sorted(set(registered_names)),
                    policy=policy, requestId=request_id, modelId='LTP/small',
                    modelRevision=self.revision, offsetUnit='utf16', tokens=tokens, dep=dep,
                    rawAnalysis=dict(tokens=raw_tokens, entities=entities))
