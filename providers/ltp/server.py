"""Adapted from HIT-SCIR/ltp python/interface/examples/server.py.

Uses the original FastAPI/Pydantic service architecture and native pipeline.
Load one local pretrained model; each POST performs fresh inference. Bind only
to loopback for this local product integration. No input/result logging/cache.
"""
import asyncio
import os
import uuid
from contextlib import asynccontextmanager
from typing import Literal

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, ConfigDict, Field, field_validator

from native_context import NativeContextPredictor


class ContextRequest(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    inputText: str = Field(min_length=1, max_length=2000)
    registeredNames: list[str] = Field(max_length=512)
    requestId: str = Field(min_length=1, max_length=128)
    policy: Literal['pos', 'dep'] = 'pos'

    @field_validator('inputText')
    @classmethod
    def nonempty_source(cls, value):
        if not value.strip():
            raise ValueError('empty-source')
        return value

    @field_validator('registeredNames')
    @classmethod
    def valid_names(cls, values):
        if any(not name or name != name.strip() or len(name) > 64 for name in values):
            raise ValueError('invalid-name')
        return values


@asynccontextmanager
async def lifespan(app):
    app.state.predictor = NativeContextPredictor()
    app.state.gate = asyncio.Semaphore(1)
    app.state.instance_id = str(uuid.uuid4())
    app.state.failures = 0
    yield
    del app.state.predictor


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None)
app.add_middleware(CORSMiddleware,
                   allow_origins=os.environ.get('TUYUJIA_LTP_ORIGINS', '').split(','),
                   # Existing Application Insights instrumentation adds these
                   # correlation headers in real browsers. Keep an explicit
                   # list and exact origins; do not enable credentials/wildcards.
                   allow_methods=['POST', 'GET'],
                   allow_headers=['Content-Type', 'Request-Context', 'Request-Id', 'Traceparent'])


@app.get('/health')
async def health():
    model = app.state.predictor
    return dict(status='ready', modelId='LTP/small', modelRevision=model.revision,
                weightSha256=model.weight_sha256, training=model.model.training,
                inferenceCount=model.calls, rawInferenceCount=model.raw_calls, failures=app.state.failures,
                responseCache=False, instanceId=app.state.instance_id)


@app.post('/api/context')
async def predict(body: ContextRequest, request: Request):
    async with app.state.gate:
        if await request.is_disconnected():
            raise HTTPException(499, 'request-cancelled')
        try:
            result = await asyncio.to_thread(app.state.predictor.predict, body.inputText,
                                            body.registeredNames, body.policy, body.requestId)
        except Exception:
            app.state.failures += 1
            raise HTTPException(503, 'context-inference-unavailable') from None
        result['inferenceId'] = str(uuid.uuid4())
        result['serviceInstanceId'] = app.state.instance_id
        return result
